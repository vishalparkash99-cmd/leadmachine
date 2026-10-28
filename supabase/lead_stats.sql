-- Run once in Supabase SQL Editor (counts for the dashboard, accurate at any size)
create or replace function lead_stats() returns json language sql stable as $$
  select json_build_object(
    'total', (select count(*) from leads),
    'labels', (select coalesce(json_object_agg(label, c), '{}'::json) from (select label, count(*) c from leads group by label) a),
    'statuses', (select coalesce(json_object_agg(status, c), '{}'::json) from (select status, count(*) c from leads group by status) b)
  );
$$;
revoke execute on function lead_stats() from public, anon, authenticated;
grant execute on function lead_stats() to service_role;
