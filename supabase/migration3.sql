create extension if not exists pgcrypto;

create table if not exists tenants (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  created_at timestamptz not null default now()
);

create table if not exists users (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  email text,
  display_name text,
  token_hash text,
  role text not null default 'member' check (role in ('admin', 'member')),
  created_at timestamptz not null default now(),
  last_login_at timestamptz
);

create unique index if not exists users_token_hash_key on users (token_hash) where token_hash is not null;

insert into tenants (id, name)
values ('00000000-0000-0000-0000-000000000001', 'Default workspace')
on conflict (id) do nothing;

insert into users (id, tenant_id, email, display_name, role)
values ('00000000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-000000000001', 'admin@local.invalid', 'Bootstrap admin', 'admin')
on conflict (id) do nothing;

create table if not exists sources (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  code text not null,
  name text not null,
  kind text not null default 'other',
  homepage text,
  terms_url text,
  enabled boolean not null default true,
  created_at timestamptz not null default now(),
  unique (tenant_id, code)
);

create table if not exists companies (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  name text not null,
  normalized_name text not null,
  canonical_domain text,
  official_website text,
  industry text,
  description text,
  headquarters text,
  company_size text,
  technology_focus jsonb not null default '[]'::jsonb,
  business_model text,
  last_enriched_at timestamptz,
  merged_into uuid references companies(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz
);

create unique index if not exists companies_tenant_domain_key
  on companies (tenant_id, lower(canonical_domain)) where canonical_domain is not null;
create index if not exists companies_tenant_name_idx on companies (tenant_id, normalized_name);
create index if not exists companies_tenant_merged_idx on companies (tenant_id, merged_into);
create index if not exists companies_tenant_industry_idx on companies (tenant_id, industry);

alter table leads add column if not exists tenant_id uuid references tenants(id) on delete cascade;
alter table leads add column if not exists company_id uuid references companies(id) on delete set null;
alter table leads add column if not exists intent_level text;
alter table leads add column if not exists intent_category text;
alter table leads add column if not exists confidence text;
alter table leads add column if not exists score_breakdown jsonb not null default '[]'::jsonb;
alter table leads add column if not exists last_scored_at timestamptz;
alter table leads add column if not exists compensation_usd numeric;
alter table leads add column if not exists updated_at timestamptz;

update leads set tenant_id = '00000000-0000-0000-0000-000000000001' where tenant_id is null;
alter table leads alter column tenant_id set not null;
create index if not exists leads_tenant_score_idx on leads (tenant_id, score desc, created_at desc);
create index if not exists leads_tenant_intent_idx on leads (tenant_id, intent_level);
create index if not exists leads_tenant_company_idx on leads (tenant_id, company_id);
create index if not exists leads_tenant_created_idx on leads (tenant_id, created_at desc);

create table if not exists lead_signals (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  lead_id uuid not null references leads(id) on delete cascade,
  company_id uuid references companies(id) on delete set null,
  source_code text not null,
  source_name text not null,
  source_url text,
  source_external_id text not null,
  signal_category text not null,
  intent_level text not null check (intent_level in ('high', 'medium', 'low', 'unknown')),
  title text,
  summary text not null default '',
  evidence_text text not null default '',
  published_at timestamptz,
  discovered_at timestamptz not null default now(),
  confidence numeric not null default 0,
  raw jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  unique (tenant_id, source_code, source_external_id)
);

create index if not exists lead_signals_tenant_lead_idx on lead_signals (tenant_id, lead_id, discovered_at desc);
create index if not exists lead_signals_tenant_company_idx on lead_signals (tenant_id, company_id);

create table if not exists lead_scores (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  lead_id uuid not null references leads(id) on delete cascade,
  company_id uuid references companies(id) on delete set null,
  score integer not null check (score between 0 and 100),
  label text not null check (label in ('unscored', 'hot', 'warm', 'cold')),
  breakdown jsonb not null default '[]'::jsonb,
  intent_level text not null,
  confidence text not null,
  conflicts jsonb not null default '[]'::jsonb,
  model_version text not null,
  run_id text,
  created_at timestamptz not null default now()
);

create index if not exists lead_scores_tenant_lead_idx on lead_scores (tenant_id, lead_id, created_at desc);
create index if not exists lead_scores_tenant_company_idx on lead_scores (tenant_id, company_id);

create table if not exists company_facts (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  company_id uuid not null references companies(id) on delete cascade,
  field text not null,
  value text not null,
  source_name text not null,
  source_url text,
  verification_status text not null check (verification_status in ('verified', 'publicly_listed', 'ai_generated', 'inferred', 'unknown')),
  observed_at timestamptz not null default now(),
  verified_at timestamptz
);

create index if not exists company_facts_tenant_company_idx on company_facts (tenant_id, company_id, field);
create index if not exists company_facts_tenant_observed_idx on company_facts (tenant_id, observed_at desc);

create table if not exists contacts (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  company_id uuid not null references companies(id) on delete cascade,
  name text,
  designation text,
  contact_type text not null check (contact_type in ('founder', 'ceo', 'cto', 'vp_engineering', 'head_of_technology', 'product_director', 'sales_contact', 'general_contact', 'careers_contact')),
  email text,
  email_status text not null default 'unknown' check (email_status in ('verified', 'publicly_listed', 'inferred', 'unverified', 'invalid', 'unknown')),
  profile_url text,
  source_url text,
  confidence numeric not null default 0,
  last_verified_at timestamptz,
  created_at timestamptz not null default now()
);

create unique index if not exists contacts_tenant_company_email_key
  on contacts (tenant_id, company_id, lower(email)) where email is not null;
create index if not exists contacts_tenant_company_idx on contacts (tenant_id, company_id);
create index if not exists contacts_tenant_email_status_idx on contacts (tenant_id, email_status);

create table if not exists company_merges (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  source_company_id uuid not null references companies(id) on delete cascade,
  target_company_id uuid not null references companies(id) on delete cascade,
  match_method text not null,
  confidence numeric not null default 0,
  rationale jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create table if not exists jobs (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  kind text not null check (kind in ('score_lead', 'enrich_company', 'collect')),
  subject_id uuid not null,
  status text not null default 'pending' check (status in ('pending', 'processing', 'completed', 'failed', 'retry_scheduled', 'dead_letter')),
  attempts integer not null default 0,
  max_attempts integer not null default 3,
  idempotency_key text not null,
  next_run_at timestamptz,
  locked_until timestamptz,
  last_error text,
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz,
  completed_at timestamptz,
  unique (tenant_id, idempotency_key)
);

create index if not exists jobs_tenant_status_idx on jobs (tenant_id, status, created_at desc);
create index if not exists jobs_tenant_next_run_idx on jobs (tenant_id, next_run_at) where next_run_at is not null;

create table if not exists enrichment_logs (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  lead_id uuid references leads(id) on delete cascade,
  company_id uuid references companies(id) on delete cascade,
  kind text not null,
  status text not null,
  provider text not null default 'deterministic',
  attempts integer not null default 0,
  error_code text,
  run_id text,
  started_at timestamptz not null default now(),
  finished_at timestamptz not null default now()
);

create index if not exists enrichment_logs_tenant_idx on enrichment_logs (tenant_id, started_at desc);

create table if not exists activities (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  lead_id uuid references leads(id) on delete cascade,
  company_id uuid references companies(id) on delete cascade,
  user_id uuid references users(id) on delete set null,
  type text not null,
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists activities_tenant_lead_idx on activities (tenant_id, lead_id, created_at desc);
create index if not exists activities_tenant_type_idx on activities (tenant_id, type);

create table if not exists feedback (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  lead_id uuid not null references leads(id) on delete cascade,
  company_id uuid references companies(id) on delete set null,
  user_id uuid not null references users(id) on delete cascade,
  feedback_type text not null check (feedback_type in ('relevant', 'irrelevant', 'contacted', 'responded', 'meeting', 'converted', 'not_interested', 'incorrect_information')),
  note text,
  created_at timestamptz not null default now(),
  unique (tenant_id, lead_id, user_id, feedback_type)
);

create index if not exists feedback_tenant_type_idx on feedback (tenant_id, feedback_type);
create index if not exists feedback_tenant_created_idx on feedback (tenant_id, created_at desc);

create table if not exists campaigns (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  name text not null,
  description text,
  status text not null default 'draft' check (status in ('draft', 'active', 'paused', 'archived')),
  created_by uuid references users(id) on delete set null,
  created_at timestamptz not null default now()
);

create table if not exists suppression_list (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  email text,
  domain text,
  reason text not null default 'do_not_contact',
  created_at timestamptz not null default now(),
  unique (tenant_id, email),
  unique (tenant_id, domain)
);

create table if not exists privacy_requests (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  email text,
  domain text,
  reason text not null,
  user_id uuid not null references users(id) on delete cascade,
  status text not null default 'open' check (status in ('open', 'in_review', 'completed', 'rejected')),
  created_at timestamptz not null default now()
);

create table if not exists ai_usage (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  provider text not null,
  model text not null,
  prompt_tokens integer not null default 0,
  completion_tokens integer not null default 0,
  estimated_cost_usd numeric not null default 0,
  cache_hit boolean not null default false,
  created_at timestamptz not null default now()
);

create index if not exists ai_usage_tenant_created_idx on ai_usage (tenant_id, created_at desc);

alter table tenants enable row level security;
alter table users enable row level security;
alter table sources enable row level security;
alter table companies enable row level security;
alter table lead_signals enable row level security;
alter table lead_scores enable row level security;
alter table company_facts enable row level security;
alter table contacts enable row level security;
alter table company_merges enable row level security;
alter table jobs enable row level security;
alter table enrichment_logs enable row level security;
alter table activities enable row level security;
alter table feedback enable row level security;
alter table campaigns enable row level security;
alter table suppression_list enable row level security;
alter table privacy_requests enable row level security;
alter table ai_usage enable row level security;

create or replace function claim_job(p_tenant uuid, p_job_id uuid, p_now timestamptz, p_lock_until timestamptz)
returns setof jobs language plpgsql security definer set search_path = public as $$
begin
  return query
  update jobs
     set status = 'processing', locked_until = p_lock_until, updated_at = p_now
   where tenant_id = p_tenant
     and id = p_job_id
     and status in ('pending', 'retry_scheduled', 'queue_failed')
     and (locked_until is null or locked_until < p_now)
  returning *;
end;
$$;

create or replace function apply_lead_analysis(p_tenant uuid, p_payload jsonb)
returns setof json language plpgsql security definer set search_path = public as $$
declare
  v_company_id uuid;
  v_signal_id uuid;
  v_signal jsonb := coalesce(p_payload->'signal', '{}'::jsonb);
  v_score jsonb := coalesce(p_payload->'score', '{}'::jsonb);
  v_company jsonb := coalesce(p_payload->'company', '{}'::jsonb);
  v_log jsonb := coalesce(p_payload->'log', '{}'::jsonb);
begin
  v_company_id := nullif(p_payload->>'company_id', '')::uuid;

  if v_company_id is null then
    select id into v_company_id
      from companies
     where tenant_id = p_tenant
       and canonical_domain = nullif(v_company->>'canonical_domain', '')
     order by created_at
     limit 1;
  end if;

  insert into companies (id, tenant_id, name, normalized_name, canonical_domain, official_website, technology_focus)
  values (
    coalesce(v_company_id, gen_random_uuid()),
    p_tenant,
    coalesce(nullif(v_company->>'name', ''), 'Unknown'),
    coalesce(nullif(v_company->>'normalized_name', ''), lower(coalesce(v_company->>'name', 'unknown'))),
    nullif(v_company->>'canonical_domain', ''),
    nullif(v_company->>'official_website', ''),
    '[]'::jsonb
  )
  on conflict (id) do update set
    name = excluded.name,
    normalized_name = excluded.normalized_name,
    canonical_domain = coalesce(excluded.canonical_domain, companies.canonical_domain),
    official_website = coalesce(excluded.official_website, companies.official_website),
    updated_at = now()
  where companies.tenant_id = p_tenant
  returning id into v_company_id;

  if v_company_id is null then
    insert into companies (tenant_id, name, normalized_name, canonical_domain, official_website, technology_focus)
    values (
      p_tenant,
      coalesce(nullif(v_company->>'name', ''), 'Unknown'),
      coalesce(nullif(v_company->>'normalized_name', ''), lower(coalesce(v_company->>'name', 'unknown'))),
      nullif(v_company->>'canonical_domain', ''),
      nullif(v_company->>'official_website', ''),
      '[]'::jsonb
    )
    returning id into v_company_id;
  end if;

  insert into sources (tenant_id, code, name, kind)
  values (p_tenant, v_signal->>'source_code', coalesce(nullif(v_signal->>'source_name', ''), v_signal->>'source_code'), 'other')
  on conflict (tenant_id, code) do nothing;

  insert into lead_signals (
    tenant_id, lead_id, company_id, source_code, source_name, source_url, source_external_id,
    signal_category, intent_level, title, summary, evidence_text, published_at, discovered_at, confidence, raw
  )
  values (
    p_tenant,
    (p_payload->>'lead_id')::uuid,
    v_company_id,
    v_signal->>'source_code',
    coalesce(nullif(v_signal->>'source_name', ''), v_signal->>'source_code'),
    nullif(v_signal->>'source_url', ''),
    coalesce(nullif(v_signal->>'source_external_id', ''), (p_payload->>'lead_id')),
    coalesce(nullif(v_signal->>'signal_category', ''), 'general_industry_relevance'),
    coalesce(nullif(v_signal->>'intent_level', ''), 'unknown'),
    nullif(v_signal->>'title', ''),
    coalesce(v_signal->>'summary', ''),
    coalesce(v_signal->>'evidence_text', ''),
    nullif(v_signal->>'published_at', '')::timestamptz,
    coalesce(nullif(v_signal->>'discovered_at', '')::timestamptz, now()),
    coalesce((v_signal->>'confidence')::numeric, 0),
    coalesce(v_signal->'raw', '{}'::jsonb)
  )
  on conflict (tenant_id, source_code, source_external_id) do update set
    company_id = excluded.company_id,
    signal_category = excluded.signal_category,
    intent_level = excluded.intent_level,
    summary = excluded.summary,
    evidence_text = excluded.evidence_text,
    confidence = excluded.confidence,
    raw = excluded.raw
  returning id into v_signal_id;

  update leads
     set company_id = v_company_id,
         email = coalesce(nullif(p_payload->>'email', ''), email),
         budget_text = nullif(p_payload->>'budget_text', ''),
         budget_usd = nullif(p_payload->>'budget_usd', '')::numeric,
         intent_level = nullif(p_payload->>'intent_level', ''),
         intent_category = nullif(p_payload->>'intent_category', ''),
         confidence = nullif(p_payload->>'confidence', ''),
         score_breakdown = coalesce(p_payload->'score_breakdown', '[]'::jsonb),
         score = coalesce((v_score->>'score')::integer, 0),
         label = coalesce(nullif(v_score->>'label', ''), 'unscored'),
         last_scored_at = now(),
         updated_at = now()
   where id = (p_payload->>'lead_id')::uuid
     and tenant_id = p_tenant;

  insert into lead_scores (
    tenant_id, lead_id, company_id, score, label, breakdown, intent_level, confidence, conflicts, model_version, run_id
  )
  values (
    p_tenant,
    (p_payload->>'lead_id')::uuid,
    v_company_id,
    coalesce((v_score->>'score')::integer, 0),
    coalesce(nullif(v_score->>'label', ''), 'unscored'),
    coalesce(v_score->'breakdown', '[]'::jsonb),
    coalesce(nullif(v_score->>'intent_level', ''), 'unknown'),
    coalesce(nullif(v_score->>'confidence', ''), 'unknown'),
    coalesce(v_score->'conflicts', '[]'::jsonb),
    coalesce(nullif(v_score->>'model_version', ''), 'deterministic-v2'),
    nullif(v_score->>'run_id', '')
  );

  insert into contacts (
    tenant_id, company_id, name, designation, contact_type, email, email_status,
    profile_url, source_url, confidence, last_verified_at
  )
  select
    p_tenant,
    v_company_id,
    nullif(c->>'name', ''),
    nullif(c->>'designation', ''),
    coalesce(nullif(c->>'contact_type', ''), 'general_contact'),
    nullif(c->>'email', ''),
    coalesce(nullif(c->>'email_status', ''), 'unknown'),
    nullif(c->>'profile_url', ''),
    nullif(c->>'source_url', ''),
    coalesce((c->>'confidence')::numeric, 0),
    nullif(c->>'last_verified_at', '')::timestamptz
  from jsonb_array_elements(coalesce(p_payload->'contacts', '[]'::jsonb)) as c
  where nullif(c->>'email', '') is not null
  on conflict (tenant_id, company_id, lower(email)) where email is not null do update set
    email_status = excluded.email_status,
    source_url = excluded.source_url,
    last_verified_at = excluded.last_verified_at;

  insert into company_facts (
    tenant_id, company_id, field, value, source_name, source_url, verification_status, observed_at, verified_at
  )
  select
    p_tenant,
    v_company_id,
    f->>'field',
    f->>'value',
    coalesce(nullif(f->>'source_name', ''), 'unknown'),
    nullif(f->>'source_url', ''),
    coalesce(nullif(f->>'verification_status', ''), 'unknown'),
    coalesce(nullif(f->>'observed_at', '')::timestamptz, now()),
    nullif(f->>'verified_at', '')::timestamptz
  from jsonb_array_elements(coalesce(p_payload->'facts', '[]'::jsonb)) as f
  where nullif(f->>'value', '') is not null;

  insert into enrichment_logs (
    tenant_id, lead_id, company_id, kind, status, provider, attempts, error_code, run_id, started_at, finished_at
  )
  values (
    p_tenant,
    (p_payload->>'lead_id')::uuid,
    v_company_id,
    coalesce(nullif(v_log->>'kind', ''), 'score_lead'),
    coalesce(nullif(v_log->>'status', ''), 'completed'),
    coalesce(nullif(v_log->>'provider', ''), 'deterministic'),
    coalesce((v_log->>'attempts')::integer, 0),
    nullif(v_log->>'error_code', ''),
    nullif(v_log->>'run_id', ''),
    now(),
    now()
  );

  return next json_build_object('company_id', v_company_id, 'signal_id', v_signal_id);
end;
$$;

create or replace function apply_company_enrichment(p_tenant uuid, p_payload jsonb)
returns setof json language plpgsql security definer set search_path = public as $$
declare
  v_company_id uuid := (p_payload->>'company_id')::uuid;
  v_log jsonb := coalesce(p_payload->'log', '{}'::jsonb);
begin
  update companies
     set last_enriched_at = coalesce(nullif(p_payload->>'last_enriched_at', '')::timestamptz, now()),
         updated_at = now()
   where id = v_company_id and tenant_id = p_tenant;

  insert into company_facts (
    tenant_id, company_id, field, value, source_name, source_url, verification_status, observed_at, verified_at
  )
  select p_tenant, v_company_id, f->>'field', f->>'value',
         coalesce(nullif(f->>'source_name', ''), 'public website'),
         nullif(f->>'source_url', ''),
         coalesce(nullif(f->>'verification_status', ''), 'publicly_listed'),
         coalesce(nullif(f->>'observed_at', '')::timestamptz, now()),
         nullif(f->>'verified_at', '')::timestamptz
  from jsonb_array_elements(coalesce(p_payload->'facts', '[]'::jsonb)) as f
  where nullif(f->>'value', '') is not null;

  insert into contacts (
    tenant_id, company_id, name, designation, contact_type, email, email_status,
    profile_url, source_url, confidence, last_verified_at
  )
  select p_tenant, v_company_id, nullif(c->>'name', ''), nullif(c->>'designation', ''),
         coalesce(nullif(c->>'contact_type', ''), 'general_contact'),
         nullif(c->>'email', ''), coalesce(nullif(c->>'email_status', ''), 'unknown'),
         nullif(c->>'profile_url', ''), nullif(c->>'source_url', ''),
         coalesce((c->>'confidence')::numeric, 0),
         nullif(c->>'last_verified_at', '')::timestamptz
  from jsonb_array_elements(coalesce(p_payload->'contacts', '[]'::jsonb)) as c
  where nullif(c->>'email', '') is not null
  on conflict (tenant_id, company_id, lower(email)) where email is not null do update set
    email_status = excluded.email_status,
    last_verified_at = excluded.last_verified_at;

  insert into enrichment_logs (
    tenant_id, company_id, kind, status, provider, attempts, error_code, run_id, started_at, finished_at
  )
  values (
    p_tenant, v_company_id, 'enrich_company',
    coalesce(nullif(v_log->>'status', ''), 'completed'),
    coalesce(nullif(v_log->>'provider', ''), 'public_website'),
    coalesce((v_log->>'attempts')::integer, 0),
    nullif(v_log->>'error_code', ''), nullif(v_log->>'run_id', ''), now(), now()
  );

  return next json_build_object('company_id', v_company_id);
end;
$$;

create or replace function opportunity_stats(p_tenant uuid)
returns setof json language sql stable security definer set search_path = public as $$
  select json_build_object(
    'total', (select count(*) from leads where tenant_id = p_tenant),
    'labels', (select coalesce(json_object_agg(label, c), '{}'::json) from (select label, count(*) c from leads where tenant_id = p_tenant group by label) a),
    'statuses', (select coalesce(json_object_agg(status, c), '{}'::json) from (select status, count(*) c from leads where tenant_id = p_tenant group by status) b),
    'by_source', (select coalesce(json_object_agg(source, c), '{}'::json) from (select source, count(*) c from leads where tenant_id = p_tenant group by source) s),
    'by_day', (select json_agg(json_build_object('d', d, 'c', c) order by d)
               from (select g::date d, (select count(*) from leads where tenant_id = p_tenant and created_at::date = g::date) c
                     from generate_series(current_date - 13, current_date, interval '1 day') g) t),
    'with_email', (select count(*) from leads where tenant_id = p_tenant and email is not null),
    'with_budget', (select count(*) from leads where tenant_id = p_tenant and budget_usd is not null),
    'intent', (select coalesce(json_object_agg(intent_level, c), '{}'::json) from (select coalesce(intent_level, 'unknown') intent_level, count(*) c from leads where tenant_id = p_tenant group by 1) i),
    'companies', (select count(*) from companies where tenant_id = p_tenant and merged_into is null),
    'budget_open', (select coalesce(sum(budget_usd), 0) from leads
                     where tenant_id = p_tenant and label in ('hot','warm') and status not in ('won','lost')),
    'jobs', (select coalesce(json_object_agg(status, c), '{}'::json) from (select status, count(*) c from jobs where tenant_id = p_tenant group by status) j)
  );
$$;

create or replace function feedback_metrics(p_tenant uuid)
returns setof json language sql stable security definer set search_path = public as $$
  select json_build_object(
    'feedback', (select coalesce(json_object_agg(feedback_type, c), '{}'::json) from (select feedback_type, count(*) c from feedback where tenant_id = p_tenant group by feedback_type) f),
    'relevant_rate', (select round((count(*) filter (where feedback_type = 'relevant'))::numeric / nullif(count(*) filter (where feedback_type in ('relevant','irrelevant')), 0), 3) from feedback where tenant_id = p_tenant),
    'false_positive_rate', (select round((count(*) filter (where feedback_type = 'irrelevant'))::numeric / nullif(count(*) filter (where feedback_type in ('relevant','irrelevant')), 0), 3) from feedback where tenant_id = p_tenant),
    'contact_verification_rate', (select round((count(*) filter (where email_status in ('verified','publicly_listed')))::numeric / nullif(count(*), 0), 3) from contacts where tenant_id = p_tenant),
    'response_rate', (select round((count(*) filter (where feedback_type = 'responded'))::numeric / nullif(count(*) filter (where feedback_type = 'contacted'), 0), 3) from feedback where tenant_id = p_tenant),
    'meeting_rate', (select round((count(*) filter (where feedback_type = 'meeting'))::numeric / nullif(count(*) filter (where feedback_type = 'responded'), 0), 3) from feedback where tenant_id = p_tenant),
    'opportunity_conversion_rate', (select round((count(*) filter (where feedback_type = 'converted'))::numeric / nullif(count(*) filter (where feedback_type = 'meeting'), 0), 3) from feedback where tenant_id = p_tenant)
  );
$$;

create or replace function apply_retention(p_tenant uuid, p_days integer default 365)
returns setof json language plpgsql security definer set search_path = public as $$
begin
  delete from jobs where tenant_id = p_tenant and created_at < now() - make_interval(days => p_days);
  delete from enrichment_logs where tenant_id = p_tenant and started_at < now() - make_interval(days => p_days);
  delete from activities where tenant_id = p_tenant and created_at < now() - make_interval(days => p_days);
  return next json_build_object('tenant_id', p_tenant, 'retention_days', p_days);
end;
$$;

revoke all on function claim_job(uuid, uuid, timestamptz, timestamptz) from public, anon, authenticated;
revoke all on function apply_lead_analysis(uuid, jsonb) from public, anon, authenticated;
revoke all on function apply_company_enrichment(uuid, jsonb) from public, anon, authenticated;
revoke all on function opportunity_stats(uuid) from public, anon, authenticated;
revoke all on function feedback_metrics(uuid) from public, anon, authenticated;
revoke all on function apply_retention(uuid, integer) from public, anon, authenticated;

grant execute on function claim_job(uuid, uuid, timestamptz, timestamptz) to service_role;
grant execute on function apply_lead_analysis(uuid, jsonb) to service_role;
grant execute on function apply_company_enrichment(uuid, jsonb) to service_role;
grant execute on function opportunity_stats(uuid) to service_role;
grant execute on function feedback_metrics(uuid) to service_role;
grant execute on function apply_retention(uuid, integer) to service_role;
