-- 031: Magic link-login og device-registrering for web-appen (src/auth/login-link.ts og src/auth/device.ts).
-- Begge tabeller gemmer kun en SHA-256-hash af tokenet, så et læk af tabellerne ikke giver brugbare login-links eller enheder.
-- Rækkerne skrives kun af serveren med service-nøglen; RLS er slået til uden policies, og anon/authenticated har ingen rettigheder.
-- magic_links (invitationer via /auth/magic) og MCP-loginet (Supabase OTP) er uændrede.

-- Engangslinks til login: 15 minutters levetid, markeres som brugt ved første verificering.
create table if not exists public.magic_link_tokens (
  id uuid primary key default gen_random_uuid(),
  token_hash text not null unique,
  email text not null,
  used boolean not null default false,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

-- Til oprydning af udløbne links.
create index if not exists magic_link_tokens_expires_at on public.magic_link_tokens (expires_at);

alter table public.magic_link_tokens enable row level security;
revoke all on table public.magic_link_tokens from anon, authenticated;

-- Registrerede enheder: én række pr. browser, der har logget ind med et magic link. Slettes ved logout eller når brugeren slettes.
create table if not exists public.device_tokens (
  id uuid primary key default gen_random_uuid(),
  token_hash text not null unique,
  user_id uuid not null references public.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  last_used_at timestamptz not null default now()
);

create index if not exists device_tokens_user_id on public.device_tokens (user_id);

alter table public.device_tokens enable row level security;
revoke all on table public.device_tokens from anon, authenticated;
