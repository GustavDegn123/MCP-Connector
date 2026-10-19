-- Porteføljedata: ejendomme, lejemål, kvartalsregnskab og gæld. Én kilde til rapporter, chat-tools og præsentationer.
-- Beløb står i ejendommens valuta (properties.currency); db/portfolio.ts omregner til DKK, når porteføljen lægges sammen.
-- RLS er slået til uden policies som de andre tabeller: kun serveren (service-nøglen) har adgang, og db/portfolio.ts filtrerer på org_id.

CREATE TABLE IF NOT EXISTS properties (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  address TEXT NOT NULL,
  city TEXT NOT NULL,
  country TEXT NOT NULL CHECK (country IN ('DK', 'SE', 'DE')),
  currency TEXT NOT NULL DEFAULT 'DKK' CHECK (currency IN ('DKK', 'SEK', 'EUR')),
  property_type TEXT NOT NULL CHECK (property_type IN ('kontor', 'bolig', 'retail', 'logistik')),
  area_sqm NUMERIC NOT NULL CHECK (area_sqm > 0),
  market_value NUMERIC NOT NULL CHECK (market_value >= 0),
  acquisition_date DATE,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS properties_org_id_idx ON properties (org_id);

-- lease_end NULL = løbende lejemål (typisk boliger); de tæller med i udlejningsgraden, men ikke i WAULT.
CREATE TABLE IF NOT EXISTS leases (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id UUID NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  tenant_name TEXT NOT NULL,
  leased_sqm NUMERIC NOT NULL CHECK (leased_sqm > 0),
  annual_rent NUMERIC NOT NULL CHECK (annual_rent >= 0),
  lease_start DATE NOT NULL,
  lease_end DATE CHECK (lease_end IS NULL OR lease_end > lease_start),
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS leases_property_id_idx ON leases (property_id);

CREATE TABLE IF NOT EXISTS property_financials (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id UUID NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  quarter TEXT NOT NULL CHECK (quarter ~ '^\d{4}-Q[1-4]$'),
  rental_income NUMERIC NOT NULL,
  operating_expenses NUMERIC NOT NULL,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now(),
  UNIQUE (property_id, quarter)
);

-- interest_rate i procent p.a. (3.1 = 3,1 %).
CREATE TABLE IF NOT EXISTS debt (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id UUID NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  lender TEXT NOT NULL,
  principal NUMERIC NOT NULL CHECK (principal >= 0),
  interest_rate NUMERIC NOT NULL CHECK (interest_rate >= 0 AND interest_rate < 100),
  maturity_date DATE,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS debt_property_id_idx ON debt (property_id);

ALTER TABLE properties ENABLE ROW LEVEL SECURITY;
ALTER TABLE leases ENABLE ROW LEVEL SECURITY;
ALTER TABLE property_financials ENABLE ROW LEVEL SECURITY;
ALTER TABLE debt ENABLE ROW LEVEL SECURITY;

DROP TRIGGER IF EXISTS properties_updated_at ON properties;
CREATE TRIGGER properties_updated_at BEFORE UPDATE ON properties FOR EACH ROW EXECUTE FUNCTION update_updated_at();
DROP TRIGGER IF EXISTS leases_updated_at ON leases;
CREATE TRIGGER leases_updated_at BEFORE UPDATE ON leases FOR EACH ROW EXECUTE FUNCTION update_updated_at();
DROP TRIGGER IF EXISTS property_financials_updated_at ON property_financials;
CREATE TRIGGER property_financials_updated_at BEFORE UPDATE ON property_financials FOR EACH ROW EXECUTE FUNCTION update_updated_at();
DROP TRIGGER IF EXISTS debt_updated_at ON debt;
CREATE TRIGGER debt_updated_at BEFORE UPDATE ON debt FOR EACH ROW EXECUTE FUNCTION update_updated_at();
