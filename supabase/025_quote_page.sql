-- 025: tilbudssiden (/quotes/:id). quote_key er henvendelsens id (inbox_items.id), eller tilbuddets id (construction.quotes.id)
-- for tilbud uden henvendelse, så siden har samme nøgle, før og efter henvendelsen er blevet til et tilbud.
-- Serveren bruger service-nøglen og filtrerer altid på org_id (src/db/quote-page.ts); RLS er slået til uden policies, så
-- tabellerne ikke kan læses med anon-nøglen.

-- Det, brugeren har rettet på tilbudssiden: tilbudstype, kontraktform og betalingsplan, poster med antal og enhedspris,
-- risikotillæg og avance, bekræftede mængder, valgte spørgsmål og forbehold, underentreprenører og tilbudsbrevet.
create table if not exists public.quote_workspaces (
  org_id uuid not null,
  quote_key uuid not null,
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  updated_by text,
  primary key (org_id, quote_key)
);
alter table public.quote_workspaces enable row level security;

create table if not exists public.quote_comments (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  quote_id uuid not null,
  user_name text not null,
  context_label text,
  text text not null,
  created_at timestamptz not null default now()
);
create index if not exists quote_comments_quote_idx on public.quote_comments (org_id, quote_id, created_at);
alter table public.quote_comments enable row level security;
