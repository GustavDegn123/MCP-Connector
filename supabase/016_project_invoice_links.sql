-- Kobling mellem sager og synkroniserede fakturaer (ufaktureret-arbejde-detektion, src/db/project-invoices.ts)
-- og constraints på status og tilbudsversion i construction-schemaet.
-- Køres manuelt i Supabase SQL Editor. Alt sker i én transaktion: fejler et trin (fx eksisterende rækker, der bryder en constraint), ændres intet.

begin;

CREATE TABLE construction.project_invoice_links (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    project_id UUID NOT NULL REFERENCES construction.projects(id) ON DELETE CASCADE,
    invoice_id UUID NOT NULL REFERENCES sync.invoices(id),
    org_id UUID NOT NULL REFERENCES public.organizations(id),
    linked_by TEXT DEFAULT 'manual',
    created_at TIMESTAMPTZ DEFAULT now(),
    UNIQUE(project_id, invoice_id)
);
CREATE INDEX idx_project_invoice_links_project ON construction.project_invoice_links(project_id);
CREATE INDEX idx_project_invoice_links_org ON construction.project_invoice_links(org_id);
ALTER TABLE construction.project_invoice_links ENABLE ROW LEVEL SECURITY;

-- Serveren (service_role) er eneste adgangsvej, som for resten af schemaet (014_construction_sync_grants.sql).
-- Default privileges fra 014 gælder kun tabeller oprettet af samme rolle, så grant gives eksplicit.
grant select, insert, update, delete on construction.project_invoice_links to service_role;
revoke all on construction.project_invoice_links from anon, authenticated;

-- Statusværdierne, platformen bruger (src/db/projects.ts og src/db/quotes.ts).
ALTER TABLE construction.projects ADD CONSTRAINT chk_project_status
    CHECK (status IN ('ny', 'tilbud_sendt', 'accepteret', 'i_gang', 'afsluttet', 'annulleret'));

ALTER TABLE construction.quotes ADD CONSTRAINT chk_quote_status
    CHECK (status IN ('udkast', 'sendt', 'accepteret', 'afvist'));

-- Hvert nyt tilbud på en sag får version + 1 (createQuote); to samtidige oprettelser kan ikke længere få samme version.
ALTER TABLE construction.quotes ADD CONSTRAINT uq_quote_version
    UNIQUE (project_id, version);

commit;
