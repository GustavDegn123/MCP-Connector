-- 030: Filtre på platform admins AI Usage-side (GET /api/admin/ai-usage, src/db/ai-usage.ts).
-- Måneder med data til månedsvælgeren (PostgREST kan ikke lave DISTINCT) og indeks til filtrering på bruger og model.
-- Funktionen kan kun kaldes med service-nøglen, som tabellen selv (029_ai_usage_logs.sql).

-- "YYYY-MM" (UTC) for hver måned med mindst ét AI-kald, nyeste først.
create or replace function public.ai_usage_months()
returns setof text
language sql
stable
security definer
set search_path = public
as $$
  select distinct to_char(created_at at time zone 'UTC', 'YYYY-MM') as month
  from public.ai_usage_logs
  order by month desc;
$$;

revoke all on function public.ai_usage_months() from public, anon, authenticated;
grant execute on function public.ai_usage_months() to service_role;

create index if not exists ai_usage_logs_user_created on public.ai_usage_logs (user_id, created_at) where user_id is not null;
create index if not exists ai_usage_logs_model_created on public.ai_usage_logs (model, created_at);
