-- Indbakke-agentens klassificerede mails (src/db/inbox.ts, src/jobs/inbox-scan.ts).
-- Køres manuelt i Supabase SQL Editor (kørt 2026-11-02). RLS er slået til uden policies: kun serverens service-nøgle har adgang.

CREATE TABLE public.inbox_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid REFERENCES organizations(id),
  outlook_message_id text UNIQUE NOT NULL,
  classification text NOT NULL CHECK (classification IN ('lead','quote_response','invoice','other')),
  from_email text,
  from_name text,
  subject text,
  body_preview text,
  parsed_data jsonb,
  received_at timestamptz,
  processed boolean DEFAULT false,
  project_id uuid REFERENCES construction.projects(id),
  quote_id uuid REFERENCES construction.quotes(id),
  created_at timestamptz DEFAULT now()
);

CREATE INDEX idx_inbox_items_org ON public.inbox_items(org_id);
CREATE INDEX idx_inbox_items_classification ON public.inbox_items(classification);
CREATE INDEX idx_inbox_items_processed ON public.inbox_items(processed) WHERE NOT processed;

ALTER TABLE public.inbox_items ENABLE ROW LEVEL SECURITY;
