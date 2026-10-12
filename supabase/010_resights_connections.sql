-- Resights-forbindelser (personlig connector). user_id er brugerens email, som i de andre token-tabeller.
-- Resights har ingen OAuth: brugeren logger ind med sin Resights-konto én gang, og vi gemmer kun
-- access token (JWT, ca. et døgn) og refresh token. Adgangskoden gemmes aldrig.
-- Begge tokens er krypteret med encryptSecret; resights_email vises i forbindelsesstatus.
CREATE TABLE IF NOT EXISTS resights_connections (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id TEXT NOT NULL UNIQUE,
  access_token TEXT NOT NULL,
  refresh_token TEXT,
  access_expires_at TIMESTAMPTZ,
  refresh_expires_at TIMESTAMPTZ,
  resights_email TEXT,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);

ALTER TABLE resights_connections ENABLE ROW LEVEL SECURITY;

DROP TRIGGER IF EXISTS resights_connections_updated_at ON resights_connections;
CREATE TRIGGER resights_connections_updated_at BEFORE UPDATE ON resights_connections
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();
