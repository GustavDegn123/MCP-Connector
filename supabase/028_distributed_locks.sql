-- 028: Distribuerede locks og rate limits, så flere Fly-maskiner ikke kører de samme jobs samtidig
-- (src/db/locks.ts, src/jobs/sync-all.ts, src/jobs/inbox-scan.ts) og deler e-conomics og Dineros grænser (src/services/rate-limit.ts).
-- Serveren kalder kun funktionerne nedenfor via RPC med service-nøglen; RLS er slået til uden policies, og funktionerne kan
-- ikke kaldes med anon-/authenticated-nøglen.

-- --- Locks med TTL ---
-- En lock er holdt, så længe expires_at er i fremtiden. Holderen fornyer den (renew_lock), mens jobbet kører; dør maskinen,
-- udløber den af sig selv. scope er valgfri information til visning (fx hvilken organisation en manuel sync kører for).
create table if not exists public.distributed_locks (
  key text primary key,
  holder text not null,
  scope text,
  acquired_at timestamptz not null default now(),
  expires_at timestamptz not null
);
alter table public.distributed_locks enable row level security;

-- Atomisk: INSERT ... ON CONFLICT tager en ledig eller udløbet lock; en holdt lock rammer WHERE og returnerer ingen række.
create or replace function public.try_acquire_lock(p_key text, p_holder text, p_ttl_seconds integer, p_scope text default null)
returns boolean
language sql
security definer
set search_path = public
as $$
  insert into public.distributed_locks as l (key, holder, scope, acquired_at, expires_at)
  values (p_key, p_holder, p_scope, now(), now() + make_interval(secs => p_ttl_seconds))
  on conflict (key) do update
    set holder = excluded.holder, scope = excluded.scope, acquired_at = excluded.acquired_at, expires_at = excluded.expires_at
    where l.expires_at <= now()
  returning true;
$$;

-- Forlænger kun holderens egen, endnu ikke udløbne lock. false: locken er tabt (udløbet og evt. taget af en anden).
create or replace function public.renew_lock(p_key text, p_holder text, p_ttl_seconds integer)
returns boolean
language sql
security definer
set search_path = public
as $$
  with renewed as (
    update public.distributed_locks
      set expires_at = now() + make_interval(secs => p_ttl_seconds)
      where key = p_key and holder = p_holder and expires_at > now()
      returning 1
  )
  select exists (select 1 from renewed);
$$;

create or replace function public.release_lock(p_key text, p_holder text)
returns void
language sql
security definer
set search_path = public
as $$
  delete from public.distributed_locks where key = p_key and holder = p_holder;
$$;

-- Holdte locks, hvis nøgle begynder med p_prefix (fx 'sales-agent:org:').
create or replace function public.active_locks(p_prefix text)
returns table (key text, scope text)
language sql
stable
security definer
set search_path = public
as $$
  select l.key, l.scope from public.distributed_locks l
  where l.expires_at > now() and left(l.key, length(p_prefix)) = p_prefix;
$$;

-- --- Rate limits (glidende vindue) ---
-- Ét kald = én række. take_rate_limit_slot serialiserer pr. nøgle med en advisory lock (SELECT ... FOR UPDATE kræver en
-- eksisterende række at låse), rydder kald uden for vinduet og tager en plads, hvis der er en.
create table if not exists public.rate_limit_calls (
  id bigint generated always as identity primary key,
  key text not null,
  called_at timestamptz not null default clock_timestamp()
);
create index if not exists rate_limit_calls_key_called_at on public.rate_limit_calls (key, called_at);
alter table public.rate_limit_calls enable row level security;

-- Returnerer 0, hvis pladsen er taget, ellers antal millisekunder til næste ledige plads (kalderen venter og prøver igen).
create or replace function public.take_rate_limit_slot(p_key text, p_limit integer, p_window_ms integer)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_now timestamptz := clock_timestamp();
  v_window interval := make_interval(secs => p_window_ms / 1000.0);
  v_count integer;
  v_oldest timestamptz;
begin
  perform pg_advisory_xact_lock(hashtextextended('rate_limit:' || p_key, 0));
  delete from public.rate_limit_calls where key = p_key and called_at <= v_now - v_window;
  select count(*), min(called_at) into v_count, v_oldest from public.rate_limit_calls where key = p_key;
  if v_count < p_limit then
    insert into public.rate_limit_calls (key, called_at) values (p_key, v_now);
    return 0;
  end if;
  return greatest(1, ceil(extract(epoch from (v_oldest + v_window - v_now)) * 1000))::integer;
end;
$$;

revoke all on function public.try_acquire_lock(text, text, integer, text) from public, anon, authenticated;
revoke all on function public.renew_lock(text, text, integer) from public, anon, authenticated;
revoke all on function public.release_lock(text, text) from public, anon, authenticated;
revoke all on function public.active_locks(text) from public, anon, authenticated;
revoke all on function public.take_rate_limit_slot(text, integer, integer) from public, anon, authenticated;
grant execute on function public.try_acquire_lock(text, text, integer, text) to service_role;
grant execute on function public.renew_lock(text, text, integer) to service_role;
grant execute on function public.release_lock(text, text) to service_role;
grant execute on function public.active_locks(text) to service_role;
grant execute on function public.take_rate_limit_slot(text, integer, integer) to service_role;
