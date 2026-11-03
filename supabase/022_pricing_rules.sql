-- Kalkulationsmotor og BBR-berigelse (sprint 4): prisregler pr. projekttype (src/db/pricing-rules.ts, calculate_estimate,
-- manage_pricing_rules) og BBR-data på sager oprettet fra kundehenvendelser (create_quote_from_lead).
-- Køres manuelt i Supabase SQL Editor, FØR koden deployes. Alt sker i én transaktion.
-- org_id er NOT NULL (afvigelse fra skitsen): en regel uden organisation ville ikke tilhøre nogen, og UNIQUE(org_id, project_type)
-- forhindrer ikke dubletter, når org_id er NULL. project_type gemmes med små bogstaver (normalizeProjectType).

begin;

CREATE TABLE construction.pricing_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  project_type text NOT NULL,
  unit text DEFAULT 'm2',
  min_price_per_unit numeric CHECK (min_price_per_unit >= 0),
  max_price_per_unit numeric CHECK (max_price_per_unit >= 0),
  default_price_per_unit numeric CHECK (default_price_per_unit >= 0),
  material_pct numeric DEFAULT 0.40 CHECK (material_pct BETWEEN 0 AND 1),
  labor_pct numeric DEFAULT 0.50 CHECK (labor_pct BETWEEN 0 AND 1),
  margin_pct numeric DEFAULT 0.10 CHECK (margin_pct BETWEEN 0 AND 1),
  notes text,
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now(),
  UNIQUE(org_id, project_type)
);

ALTER TABLE construction.pricing_rules ENABLE ROW LEVEL SECURITY;

-- Serveren (service_role) er eneste adgangsvej, som for resten af schemaet (se 016_project_invoice_links.sql).
grant select, insert, update, delete on construction.pricing_rules to service_role;
revoke all on construction.pricing_rules from anon, authenticated;

-- BBR-data for sagens adresse (opførelsesår, materialer, areal, etager, opvarmning), som lookup_bbr returnerer dem.
ALTER TABLE construction.projects
  ADD COLUMN IF NOT EXISTS bbr_data jsonb;

commit;
