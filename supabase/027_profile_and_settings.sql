-- 027: Profil (/profile) og virksomhedsindstillinger (/settings).
-- Appens brugere ligger i public.users (ikke user_profiles/auth.users), så profilfelterne lægges dér; stedfortræderen peger på
-- en anden bruger i public.users. Virksomhedsindstillinger, der ikke allerede har en plads (navn, CVR, adresse og logo ligger i
-- organizations.theme; agentindstillinger i organizations.agent_settings), gemmes i organization_settings.data.
-- Serveren bruger service-nøglen og filtrerer altid på org_id/bruger (src/db/profile.ts, src/db/org-settings.ts); RLS er slået
-- til uden policies, så tabellen ikke kan læses med anon-nøglen.

alter table public.users
  add column if not exists title text,
  add column if not exists signature text,
  add column if not exists language text not null default 'da' check (language in ('da', 'en')),
  add column if not exists notification_in_app boolean not null default true,
  add column if not exists notification_email boolean not null default true,
  add column if not exists notification_push boolean not null default false,
  add column if not exists notification_teams boolean not null default false,
  add column if not exists agent_status_frequency text not null default 'daily' check (agent_status_frequency in ('realtime', 'daily', 'approvals_only')),
  -- Hvilke agenter der giver brugeren statusopdateringer i chatten: { "<agent-slug>": false } slår en fra; manglende er til.
  add column if not exists agent_updates jsonb not null default '{}'::jsonb,
  add column if not exists away_mode boolean not null default false,
  add column if not exists away_delegate_user_id uuid references public.users(id) on delete set null;

create table if not exists public.organization_settings (
  org_id uuid primary key references public.organizations(id) on delete cascade,
  -- departments, language, agents (approvalLimit, autonomy, defaultApproverId), security (mfa, sso, retention10y).
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  updated_by text
);
alter table public.organization_settings enable row level security;
