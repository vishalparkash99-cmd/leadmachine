-- Run once in Supabase SQL Editor (safe to re-run)
alter table leads add column if not exists email text;
alter table leads add column if not exists budget_text text;
alter table leads add column if not exists budget_usd numeric;
create index if not exists leads_source_idx on leads (source);

create or replace function lead_stats() returns json language sql stable as $$
  select json_build_object(
    'total', (select count(*) from leads),
    'labels', (select coalesce(json_object_agg(label, c), '{}'::json) from (select label, count(*) c from leads group by label) a),
    'statuses', (select coalesce(json_object_agg(status, c), '{}'::json) from (select status, count(*) c from leads group by status) b),
    'by_source', (select coalesce(json_object_agg(source, c), '{}'::json) from (select source, count(*) c from leads group by source) s),
    'by_day', (select json_agg(json_build_object('d', d, 'c', c) order by d)
               from (select g::date d, (select count(*) from leads where created_at::date = g::date) c
                     from generate_series(current_date - 13, current_date, interval '1 day') g) t),
    'with_email', (select count(*) from leads where email is not null),
    'with_budget', (select count(*) from leads where budget_usd is not null),
    'budget_open', (select coalesce(sum(budget_usd), 0) from leads
                    where label in ('hot','warm') and status not in ('won','lost'))
  );
$$;
revoke execute on function lead_stats() from public, anon, authenticated;
grant execute on function lead_stats() to service_role;
