CREATE TABLE IF NOT EXISTS organizations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  plan TEXT NOT NULL DEFAULT 'trial' CHECK (plan IN ('trial', 'starter', 'professional', 'enterprise')),
  active BOOLEAN NOT NULL DEFAULT true,
  created_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS org_connectors (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  connector_type TEXT NOT NULL CHECK (connector_type IN ('sql_server', 'outlook_shared', 'slack_shared', 'custom_api')),
  display_name TEXT,
  config JSONB NOT NULL DEFAULT '{}',
  active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, connector_type, display_name)
);

DROP TRIGGER IF EXISTS org_connectors_updated_at ON org_connectors;
CREATE TRIGGER org_connectors_updated_at BEFORE UPDATE ON org_connectors
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

ALTER TABLE users ADD COLUMN IF NOT EXISTS org_id UUID REFERENCES organizations(id);
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
UPDATE users SET role = CASE WHEN email = 'gustavdegn@hotmail.dk' THEN 'platform_admin' WHEN role = 'admin' THEN 'org_admin' ELSE role END;
ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('platform_admin', 'org_admin', 'user'));

ALTER TABLE organizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE org_connectors ENABLE ROW LEVEL SECURITY;
CREATE INDEX IF NOT EXISTS idx_org_connectors_org ON org_connectors(org_id);
CREATE INDEX IF NOT EXISTS idx_users_org ON users(org_id);
