-- Dinero-forbindelser (personlig connector). user_id er brugerens email, som i de andre token-tabeller.
-- Brugeren indsætter en API-nøgle fra Dinero (Integrationer → Se og opret API-nøgler); den gemmes krypteret med encryptSecret.
CREATE TABLE IF NOT EXISTS dinero_connections (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id TEXT NOT NULL UNIQUE,
  api_key TEXT NOT NULL,
  organization_id TEXT NOT NULL,
  organization_name TEXT,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);

ALTER TABLE dinero_connections ENABLE ROW LEVEL SECURITY;

DROP TRIGGER IF EXISTS dinero_connections_updated_at ON dinero_connections;
CREATE TRIGGER dinero_connections_updated_at BEFORE UPDATE ON dinero_connections
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();
