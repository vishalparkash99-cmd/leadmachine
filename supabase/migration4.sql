-- Production hardening migration (run after migration3.sql)

-- Tenant-safe source identity.
alter table leads drop constraint if exists leads_source_external_id_key;
drop index if exists leads_source_external_id_key;
create unique index if not exists leads_tenant_source_external_key
  on leads (tenant_id, source, external_id);

-- Composite identity required for tenant-consistent foreign keys.
create unique index if not exists leads_tenant_id_key on leads (tenant_id, id);
create unique index if not exists companies_tenant_id_key on companies (tenant_id, id);
create unique index if not exists users_tenant_id_key on users (tenant_id, id);

-- Account disablement for revocable workspace users.
alter table users add column if not exists disabled_at timestamptz;

-- Queue publication and reconciliation state.
alter table jobs add column if not exists publish_status text not null default 'queued'
  check (publish_status in ('queued','queue_failed','queue_sent','cancelled')); 
alter table jobs add column if not exists publish_error text;
alter table jobs add column if not exists published_at timestamptz;

create index if not exists jobs_due_retry_idx
  on jobs (tenant_id, status, next_run_at)
  where status in ('pending','retry_scheduled','queue_failed');

-- Idempotent analysis runs and enrichment runs.
alter table lead_scores add column if not exists run_id text;
alter table enrichment_logs add column if not exists run_id text;
create unique index if not exists lead_scores_tenant_lead_run_key
  on lead_scores (tenant_id, lead_id, run_id) where run_id is not null;
create unique index if not exists enrichment_logs_tenant_kind_run_key
  on enrichment_logs (tenant_id, kind, lead_id, run_id) where run_id is not null;

-- A domain or email suppression never becomes an allowed lead/contact again.
alter table suppression_list add column if not exists status text not null default 'active'
  check (status in ('active','removed'));
create index if not exists suppression_tenant_email_idx on suppression_list (tenant_id, lower(email)) where status = 'active';
create index if not exists suppression_tenant_domain_idx on suppression_list (tenant_id, lower(domain)) where status = 'active';

-- User-specific feedback can be matched without exposing feedback across tenants.
create index if not exists feedback_tenant_lead_idx on feedback (tenant_id, lead_id, feedback_type);

-- Merge a duplicate company atomically and reassign all tenant-owned child rows.
create or replace function merge_company(p_tenant uuid, p_source uuid, p_target uuid, p_method text, p_confidence numeric)
returns json language plpgsql security definer set search_path = public as $$
declare
  v_source companies%rowtype;
  v_target companies%rowtype;
begin
  if p_source = p_target then
    return json_build_object('company_id', p_target, 'merged', false);
  end if;

  select * into v_source from companies where id = p_source and tenant_id = p_tenant and merged_into is null;
  select * into v_target from companies where id = p_target and tenant_id = p_tenant and merged_into is null;
  if v_source.id is null or v_target.id is null then
    return json_build_object('company_id', p_target, 'merged', false);
  end if;

  update leads set company_id = p_target where tenant_id = p_tenant and company_id = p_source;
  update lead_signals set company_id = p_target where tenant_id = p_tenant and company_id = p_source;
  update lead_scores set company_id = p_target where tenant_id = p_tenant and company_id = p_source;
  update company_facts set company_id = p_target where tenant_id = p_tenant and company_id = p_source;
  delete from contacts s
   where s.tenant_id = p_tenant
     and s.company_id = p_source
     and s.email is not null
     and exists (select 1 from contacts t where t.tenant_id = p_tenant and t.company_id = p_target and lower(t.email) = lower(s.email));
  update contacts set company_id = p_target where tenant_id = p_tenant and company_id = p_source;
  update enrichment_logs set company_id = p_target where tenant_id = p_tenant and company_id = p_source;
  update activities set company_id = p_target where tenant_id = p_tenant and company_id = p_source;
  update feedback set company_id = p_target where tenant_id = p_tenant and company_id = p_source;

  insert into company_merges (tenant_id, source_company_id, target_company_id, match_method, confidence, rationale)
  values (p_tenant, p_source, p_target, p_method, p_confidence,
          jsonb_build_object('merged_at', now(), 'source_name', v_source.name, 'target_name', v_target.name));

  update companies
     set merged_into = p_target,
         updated_at = now()
   where id = p_source and tenant_id = p_tenant;

  return json_build_object('company_id', p_target, 'merged', true);
end;
$$;

-- Process an erasure/opt-out request immediately and durably.
create or replace function process_privacy_request(p_tenant uuid, p_request_id uuid)
returns json language plpgsql security definer set search_path = public as $$
declare
  v_request privacy_requests%rowtype;
begin
  select * into v_request from privacy_requests where id = p_request_id and tenant_id = p_tenant;
  if v_request.id is null then
    return json_build_object('processed', false);
  end if;

  if v_request.email is not null then
    insert into suppression_list (tenant_id, email, reason, status)
    values (p_tenant, lower(v_request.email), v_request.reason, 'active')
    on conflict (tenant_id, email) do update set status = 'active', reason = excluded.reason;
    delete from contacts where tenant_id = p_tenant and lower(email) = lower(v_request.email);
  end if;

  if v_request.domain is not null then
    insert into suppression_list (tenant_id, domain, reason, status)
    values (p_tenant, lower(v_request.domain), v_request.reason, 'active')
    on conflict (tenant_id, domain) do update set status = 'active', reason = excluded.reason;
    update leads set email = null
      where tenant_id = p_tenant
        and (email is null or split_part(lower(email), '@', 2) = lower(v_request.domain));
  end if;

  update privacy_requests set status = 'completed' where id = p_request_id and tenant_id = p_tenant;
  return json_build_object('processed', true);
end;
$$;

-- Reconciliation is implemented as a database RPC for job recovery tooling.
create or replace function list_due_jobs(p_tenant uuid, p_limit integer default 200)
returns setof jobs language sql stable security definer set search_path = public as $$
  select * from jobs
   where tenant_id = p_tenant
     and (
       status = 'pending'
       or (status = 'retry_scheduled' and (next_run_at is null or next_run_at <= now()) and (locked_until is null or locked_until <= now()))
       or status = 'queue_failed'
     )
   order by created_at asc
   limit greatest(1, least(p_limit, 200));
$$;

create unique index if not exists users_tenant_email_key
  on users (tenant_id, lower(email)) where email is not null;

alter table jobs drop constraint if exists jobs_status_check;
alter table jobs add constraint jobs_status_check
  check (status in ('pending','processing','completed','failed','queue_failed','retry_scheduled','dead_letter'));

revoke all on function merge_company(uuid, uuid, uuid, text, numeric) from public, anon, authenticated;
revoke all on function process_privacy_request(uuid, uuid) from public, anon, authenticated;
revoke all on function list_due_jobs(uuid, integer) from public, anon, authenticated;
grant execute on function merge_company(uuid, uuid, uuid, text, numeric) to service_role;
grant execute on function process_privacy_request(uuid, uuid) to service_role;
grant execute on function list_due_jobs(uuid, integer) to service_role;

create or replace function prevent_duplicate_run_row()
returns trigger language plpgsql as $$
declare
  v_existing_id uuid;
begin
  if NEW.run_id is null then
    return NEW;
  end if;
  select id into v_existing_id
    from lead_scores
   where tenant_id = NEW.tenant_id and lead_id = NEW.lead_id and run_id = NEW.run_id
   limit 1;
  if v_existing_id is not null then
    update lead_scores set company_id = NEW.company_id, score = NEW.score, label = NEW.label,
      breakdown = NEW.breakdown, intent_level = NEW.intent_level, confidence = NEW.confidence,
      conflicts = NEW.conflicts, model_version = NEW.model_version
      where id = v_existing_id;
    return null;
  end if;
  return NEW;
end;
$$;

drop trigger if exists lead_scores_idempotent_run on lead_scores;
create trigger lead_scores_idempotent_run
before insert on lead_scores
for each row execute function prevent_duplicate_run_row();

create or replace function prevent_duplicate_enrichment_run()
returns trigger language plpgsql as $$
begin
  if NEW.run_id is not null and exists (
    select 1 from enrichment_logs
    where tenant_id = NEW.tenant_id and kind = NEW.kind and lead_id is not distinct from NEW.lead_id
      and company_id is not distinct from NEW.company_id and run_id = NEW.run_id
  ) then
    return null;
  end if;
  return NEW;
end;
$$;

drop trigger if exists enrichment_logs_idempotent_run on enrichment_logs;
create trigger enrichment_logs_idempotent_run
before insert on enrichment_logs
for each row execute function prevent_duplicate_enrichment_run();
