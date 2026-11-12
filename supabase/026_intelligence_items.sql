-- 026: Intelligens (vidensbasen): skabeloner, erfaringstal, regler og standarder, som agenterne skal kende.
-- Serveren bruger service-nøglen og filtrerer altid på org_id (src/db/intelligence.ts); RLS er slået til uden policies, så
-- tabellen ikke kan læses med anon-nøglen. construction-skemaet har ingen standardrettigheder, så service_role får dem her.

create table if not exists construction.intelligence_items (
  id uuid default gen_random_uuid() primary key,
  org_id uuid not null,
  category text not null check (category in ('skabelon', 'erfaringstal', 'regel', 'standard')),
  name text not null,
  description text,
  -- 'tilbud', 'fakturering', 'mail', 'projekt', 'timer', 'materialer', 'priser', 'underentreprenoerer', 'daekningsbidrag',
  -- 'jura', 'byggeteknik'
  area text,
  -- Selve indholdet: skabelonens tekst, reglen, tallet eller standardens hovedpunkter.
  content text,
  -- Hvem der oprettede det (navn eller email).
  owner_name text,
  -- Antal gange agenterne har brugt det.
  usage_count integer default 0,
  -- Ekstra data: links til andre poster (links: [id, …]) og en vedhæftet fil (document_id i construction.documents).
  metadata jsonb default '{}',
  created_at timestamptz default now(),
  updated_at timestamptz default now()
);

create index if not exists idx_intelligence_org on construction.intelligence_items (org_id);
create index if not exists idx_intelligence_category on construction.intelligence_items (category);

alter table construction.intelligence_items enable row level security;
grant select, insert, update, delete on construction.intelligence_items to service_role;
