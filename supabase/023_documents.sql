-- Dokumenter (Dokumenter-modulet og projektdetaljen): uploadede billeder, PDF'er, Word- og Excel-filer pr. organisation
-- (src/db/documents.ts, src/api/documents.ts). Filerne ligger i den private storage-bucket "documents" under
-- <org_id>/<document_id>/<filnavn>; serveren udleverer dem kun som kortlivede signerede links efter et org-tjek.
-- Køres manuelt i Supabase SQL Editor, FØR koden deployes. Alt sker i én transaktion.
-- Bucketten oprettes også af serveren ved første upload, hvis den mangler; INSERT'en herunder gør det samme på forhånd.

begin;

CREATE TABLE construction.documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id),
  -- Et slettet projekt fjerner kun koblingen; dokumentet bliver i organisationens bibliotek.
  project_id uuid REFERENCES construction.projects(id) ON DELETE SET NULL,
  uploaded_by uuid REFERENCES public.users(id) ON DELETE SET NULL,
  file_name text NOT NULL,
  -- MIME-typen, som serveren udleder af filendelsen (ikke browserens påstand).
  file_type text NOT NULL,
  file_size bigint NOT NULL CHECK (file_size >= 0),
  storage_path text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX documents_org_created_idx ON construction.documents (org_id, created_at DESC);
CREATE INDEX documents_project_idx ON construction.documents (project_id) WHERE project_id IS NOT NULL;

ALTER TABLE construction.documents ENABLE ROW LEVEL SECURITY;

-- Serveren (service_role) er eneste adgangsvej, som for resten af schemaet (se 016_project_invoice_links.sql).
grant select, insert, update, delete on construction.documents to service_role;
revoke all on construction.documents from anon, authenticated;

-- Privat bucket: ingen offentlige links, max 25 MB pr. fil og kun de tilladte typer.
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'documents',
  'documents',
  false,
  26214400,
  ARRAY[
    'image/jpeg', 'image/png', 'image/heic', 'image/heif',
    'application/pdf',
    'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.ms-excel', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  ]
)
ON CONFLICT (id) DO NOTHING;

commit;
