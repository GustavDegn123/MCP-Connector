-- 029: Præcis token-tracking pr. Anthropic API-kald (src/services/usage-tracking.ts), til platform admins "AI Usage"-side
-- (GET /api/admin/ai-usage). Én række pr. kald: chat (hver runde i tool-loopet), samtaletitler og agentens baggrundsjobs.
-- Rækkerne skrives kun af serveren med service-nøglen, ligesom audit_log; RLS er slået til uden policies, og anon/authenticated
-- har ingen rettigheder, så tabellen hverken kan læses eller skrives med klient-nøglerne.
--
-- usage_log (ældre) bliver ved med at eksistere: den tæller også tool-kald og bruges af organisationernes egen Forbrug-side.

create table if not exists public.ai_usage_logs (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete cascade,
  -- public.users.id; null for baggrundsjobs (salgsagenten), der ikke kører på vegne af en bruger i en session.
  user_id uuid references public.users(id) on delete set null,
  -- Opgavetypen fra src/services/model-config.ts (chat, title_generation, classification, inbox_scan, ...).
  task_type text not null,
  -- Model-ID'et fra Anthropics svar (response.model).
  model text not null,
  -- usage.input_tokens: input, der ikke er læst fra eller skrevet til prompt-cachen.
  input_tokens integer not null check (input_tokens >= 0),
  output_tokens integer not null check (output_tokens >= 0),
  cache_read_tokens integer not null default 0 check (cache_read_tokens >= 0),
  cache_creation_tokens integer not null default 0 check (cache_creation_tokens >= 0),
  -- Estimeret ud fra listepriserne i src/services/model-config.ts; null for en ukendt model.
  cost_usd numeric(10, 6),
  duration_ms integer check (duration_ms >= 0),
  -- 'org': organisationens egen Anthropic-nøgle (de betaler). 'platform': platformens nøgle (vi betaler).
  key_source text not null check (key_source in ('platform', 'org')),
  created_at timestamptz not null default now()
);

create index if not exists ai_usage_logs_org_created on public.ai_usage_logs (org_id, created_at);
create index if not exists ai_usage_logs_task_created on public.ai_usage_logs (task_type, created_at);
-- Platformens samlede kurve og månedstal på tværs af organisationer.
create index if not exists ai_usage_logs_created on public.ai_usage_logs (created_at);

alter table public.ai_usage_logs enable row level security;
revoke all on table public.ai_usage_logs from anon, authenticated;
