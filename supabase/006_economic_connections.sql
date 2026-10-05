-- e-conomic-forbindelser (personlig connector). user_id er brugerens email, som i de andre token-tabeller.
-- e-conomic bruger ikke OAuth: hvert request sender X-AppSecretToken og X-AgreementGrantToken.
-- Begge tokens er krypteret med encryptSecret (som SQL-passwords); company_name vises i forbindelsesstatus.
CREATE TABLE IF NOT EXISTS economic_connections (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id TEXT NOT NULL UNIQUE,
  app_secret_token TEXT NOT NULL,
  agreement_grant_token TEXT NOT NULL,
  company_name TEXT,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);

ALTER TABLE economic_connections ENABLE ROW LEVEL SECURITY;

DROP TRIGGER IF EXISTS economic_connections_updated_at ON economic_connections;
CREATE TRIGGER economic_connections_updated_at BEFORE UPDATE ON economic_connections
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();
