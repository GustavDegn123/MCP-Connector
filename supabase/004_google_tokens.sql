-- Google Workspace user tokens (personlig connector). user_id er brugerens email, som i de andre token-tabeller.
CREATE TABLE IF NOT EXISTS google_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id TEXT NOT NULL UNIQUE,
  access_token TEXT NOT NULL,
  refresh_token TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);

ALTER TABLE google_tokens ENABLE ROW LEVEL SECURITY;

DROP TRIGGER IF EXISTS google_tokens_updated_at ON google_tokens;
CREATE TRIGGER google_tokens_updated_at BEFORE UPDATE ON google_tokens
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();
