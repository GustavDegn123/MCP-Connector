-- Opfølgning på sendte tilbud (src/db/quote-followups.ts, src/connectors/inbox/followups.ts).
-- Køres manuelt i Supabase SQL Editor, FØR koden deployes: opfølgningslisten og mark_quote_lost læser og skriver kolonnerne.
-- followup_mode 'auto' er forberedt, men bruges endnu ikke: opfølgninger sendes kun, når brugeren beder om det.

begin;

-- Opfølgningsindstillinger på tilbud
ALTER TABLE construction.quotes
  ADD COLUMN IF NOT EXISTS followup_count int DEFAULT 0,
  ADD COLUMN IF NOT EXISTS followup_mode text DEFAULT 'manual' CHECK (followup_mode IN ('manual','auto')),
  ADD COLUMN IF NOT EXISTS last_followup_at timestamptz,
  ADD COLUMN IF NOT EXISTS lost_reason text;

-- Log over opfølgninger
CREATE TABLE construction.quote_followups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid REFERENCES organizations(id),
  quote_id uuid REFERENCES construction.quotes(id),
  followup_number int NOT NULL,
  sent_at timestamptz DEFAULT now(),
  method text NOT NULL CHECK (method IN ('email','chat')),
  message_preview text,
  outlook_message_id text
);

CREATE INDEX idx_quote_followups_quote ON construction.quote_followups(quote_id);

ALTER TABLE construction.quote_followups ENABLE ROW LEVEL SECURITY;

-- Serveren (service_role) er eneste adgangsvej, som for resten af schemaet (se 016_project_invoice_links.sql).
grant select, insert, update, delete on construction.quote_followups to service_role;

commit;
