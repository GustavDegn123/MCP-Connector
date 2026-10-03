-- GitHub user tokens (personlig connector). user_id er brugerens email, som i de andre token-tabeller.
-- OAuth-app tokens fra GitHub udløber ikke, så der er intet refresh token.
CREATE TABLE IF NOT EXISTS github_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id TEXT NOT NULL UNIQUE,
  access_token TEXT NOT NULL,
  username TEXT,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);

ALTER TABLE github_tokens ENABLE ROW LEVEL SECURITY;

DROP TRIGGER IF EXISTS github_tokens_updated_at ON github_tokens;
CREATE TRIGGER github_tokens_updated_at BEFORE UPDATE ON github_tokens
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();
