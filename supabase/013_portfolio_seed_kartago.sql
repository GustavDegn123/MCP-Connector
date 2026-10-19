-- Demo-portefølje for Kartago Capital (7 ejendomme i DK, SE og DE). Køres efter 013_portfolio.sql.
-- Kan køres igen: sletter først orgens ejendomme (lejemål, regnskab og gæld følger med via ON DELETE CASCADE).
-- Beløb i ejendommens valuta. Med kurserne i db/portfolio.ts (SEK 0,68 / EUR 7,46) og opgørelse pr. 21.10.2026 giver data:
--   NOI 28.00 mio. DKK (Q1–Q3 2026 annualiseret) · udlejningsgrad 92.0 % · WAULT 4.2 år · LTV 62.2 % · ICR 2.8x
-- WAULT tæller kun tidsbegrænsede lejemål (boligerne er løbende) og falder, efterhånden som tiden går.

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM organizations WHERE slug = 'kartago-capital') THEN
    RAISE EXCEPTION 'Organisationen kartago-capital findes ikke';
  END IF;
END $$;

DELETE FROM properties WHERE org_id = (SELECT id FROM organizations WHERE slug = 'kartago-capital');

INSERT INTO properties (org_id, name, address, city, country, currency, property_type, area_sqm, market_value, acquisition_date) VALUES
  ((SELECT id FROM organizations WHERE slug = 'kartago-capital'), 'Østerbrogade 62', 'Østerbrogade 62, 2100 København Ø', 'København', 'DK', 'DKK', 'kontor', 4200, 87000000, '2019-03-15'),
  ((SELECT id FROM organizations WHERE slug = 'kartago-capital'), 'Strandvejen 104', 'Strandvejen 104, 2900 Hellerup', 'Hellerup', 'DK', 'DKK', 'bolig', 2800, 63000000, '2018-11-01'),
  ((SELECT id FROM organizations WHERE slug = 'kartago-capital'), 'Amaliegade 33', 'Amaliegade 33, 1256 København K', 'København', 'DK', 'DKK', 'kontor', 3500, 112000000, '2021-05-20'),
  ((SELECT id FROM organizations WHERE slug = 'kartago-capital'), 'Sveavägen 44', 'Sveavägen 44, 111 34 Stockholm', 'Stockholm', 'SE', 'SEK', 'kontor', 5100, 145000000, '2022-02-10'),
  ((SELECT id FROM organizations WHERE slug = 'kartago-capital'), 'Kurfürstendamm 188', 'Kurfürstendamm 188, 10707 Berlin', 'Berlin', 'DE', 'EUR', 'retail', 1900, 4200000, '2020-09-01'),
  ((SELECT id FROM organizations WHERE slug = 'kartago-capital'), 'Havnegade 21', 'Havnegade 21, 8000 Aarhus C', 'Aarhus', 'DK', 'DKK', 'logistik', 8400, 52000000, '2020-01-15'),
  ((SELECT id FROM organizations WHERE slug = 'kartago-capital'), 'Nørrebrogade 15', 'Nørrebrogade 15, 2200 København N', 'København', 'DK', 'DKK', 'bolig', 1600, 38000000, '2016-06-30');

INSERT INTO leases (property_id, tenant_name, leased_sqm, annual_rent, lease_start, lease_end) VALUES
  ((SELECT id FROM properties WHERE org_id = (SELECT id FROM organizations WHERE slug = 'kartago-capital') AND name = 'Østerbrogade 62'), 'Holm & Partners Advokatfirma', 1600, 3200000, '2023-04-01', '2031-03-31'),
  ((SELECT id FROM properties WHERE org_id = (SELECT id FROM organizations WHERE slug = 'kartago-capital') AND name = 'Østerbrogade 62'), 'Clearpoint ApS', 1100, 2150000, '2022-01-01', '2027-03-31'),
  ((SELECT id FROM properties WHERE org_id = (SELECT id FROM organizations WHERE slug = 'kartago-capital') AND name = 'Østerbrogade 62'), 'Fjord Rådgivning A/S', 700, 1400000, '2024-07-01', '2029-06-30'),
  ((SELECT id FROM properties WHERE org_id = (SELECT id FROM organizations WHERE slug = 'kartago-capital') AND name = 'Strandvejen 104'), 'Boliglejemål (22 lejligheder)', 2800, 4170000, '2019-06-01', NULL),
  ((SELECT id FROM properties WHERE org_id = (SELECT id FROM organizations WHERE slug = 'kartago-capital') AND name = 'Amaliegade 33'), 'Kronborg Kapitalforvaltning A/S', 2000, 4400000, '2024-01-01', '2033-12-31'),
  ((SELECT id FROM properties WHERE org_id = (SELECT id FROM organizations WHERE slug = 'kartago-capital') AND name = 'Amaliegade 33'), 'Lindqvist Arkitekter', 900, 1900000, '2021-03-01', '2028-04-30'),
  ((SELECT id FROM properties WHERE org_id = (SELECT id FROM organizations WHERE slug = 'kartago-capital') AND name = 'Amaliegade 33'), 'Meridian Family Office', 600, 1260000, '2023-09-01', '2030-08-31'),
  ((SELECT id FROM properties WHERE org_id = (SELECT id FROM organizations WHERE slug = 'kartago-capital') AND name = 'Sveavägen 44'), 'Bergström & Co Revisionsbyrå AB', 2200, 6200000, '2022-10-01', '2029-09-30'),
  ((SELECT id FROM properties WHERE org_id = (SELECT id FROM organizations WHERE slug = 'kartago-capital') AND name = 'Sveavägen 44'), 'Nordvik Tech AB', 1500, 4170000, '2025-02-01', '2030-01-31'),
  ((SELECT id FROM properties WHERE org_id = (SELECT id FROM organizations WHERE slug = 'kartago-capital') AND name = 'Kurfürstendamm 188'), 'Haus Lindner Mode GmbH', 1200, 190000, '2020-05-01', '2030-04-30'),
  ((SELECT id FROM properties WHERE org_id = (SELECT id FROM organizations WHERE slug = 'kartago-capital') AND name = 'Kurfürstendamm 188'), 'Café Rosenthal GmbH', 700, 110000, '2022-03-01', '2032-02-29'),
  ((SELECT id FROM properties WHERE org_id = (SELECT id FROM organizations WHERE slug = 'kartago-capital') AND name = 'Havnegade 21'), 'Kattegat Logistik A/S', 8400, 4450000, '2021-01-01', '2033-06-30'),
  ((SELECT id FROM properties WHERE org_id = (SELECT id FROM organizations WHERE slug = 'kartago-capital') AND name = 'Nørrebrogade 15'), 'Boliglejemål (14 lejligheder)', 1600, 2780000, '2018-09-01', NULL);

INSERT INTO property_financials (property_id, quarter, rental_income, operating_expenses) VALUES
  ((SELECT id FROM properties WHERE org_id = (SELECT id FROM organizations WHERE slug = 'kartago-capital') AND name = 'Østerbrogade 62'), '2026-Q1', 1671000, 351000),
  ((SELECT id FROM properties WHERE org_id = (SELECT id FROM organizations WHERE slug = 'kartago-capital') AND name = 'Østerbrogade 62'), '2026-Q2', 1688000, 331000),
  ((SELECT id FROM properties WHERE org_id = (SELECT id FROM organizations WHERE slug = 'kartago-capital') AND name = 'Østerbrogade 62'), '2026-Q3', 1704000, 331000),
  ((SELECT id FROM properties WHERE org_id = (SELECT id FROM organizations WHERE slug = 'kartago-capital') AND name = 'Strandvejen 104'), '2026-Q1', 1032000, 304000),
  ((SELECT id FROM properties WHERE org_id = (SELECT id FROM organizations WHERE slug = 'kartago-capital') AND name = 'Strandvejen 104'), '2026-Q2', 1043000, 287000),
  ((SELECT id FROM properties WHERE org_id = (SELECT id FROM organizations WHERE slug = 'kartago-capital') AND name = 'Strandvejen 104'), '2026-Q3', 1053000, 287000),
  ((SELECT id FROM properties WHERE org_id = (SELECT id FROM organizations WHERE slug = 'kartago-capital') AND name = 'Amaliegade 33'), '2026-Q1', 1871000, 354000),
  ((SELECT id FROM properties WHERE org_id = (SELECT id FROM organizations WHERE slug = 'kartago-capital') AND name = 'Amaliegade 33'), '2026-Q2', 1890000, 333000),
  ((SELECT id FROM properties WHERE org_id = (SELECT id FROM organizations WHERE slug = 'kartago-capital') AND name = 'Amaliegade 33'), '2026-Q3', 1909000, 333000),
  ((SELECT id FROM properties WHERE org_id = (SELECT id FROM organizations WHERE slug = 'kartago-capital') AND name = 'Sveavägen 44'), '2026-Q1', 2567000, 593000),
  ((SELECT id FROM properties WHERE org_id = (SELECT id FROM organizations WHERE slug = 'kartago-capital') AND name = 'Sveavägen 44'), '2026-Q2', 2593000, 559000),
  ((SELECT id FROM properties WHERE org_id = (SELECT id FROM organizations WHERE slug = 'kartago-capital') AND name = 'Sveavägen 44'), '2026-Q3', 2618000, 559000),
  ((SELECT id FROM properties WHERE org_id = (SELECT id FROM organizations WHERE slug = 'kartago-capital') AND name = 'Kurfürstendamm 188'), '2026-Q1', 74000, 12000),
  ((SELECT id FROM properties WHERE org_id = (SELECT id FROM organizations WHERE slug = 'kartago-capital') AND name = 'Kurfürstendamm 188'), '2026-Q2', 75000, 11000),
  ((SELECT id FROM properties WHERE org_id = (SELECT id FROM organizations WHERE slug = 'kartago-capital') AND name = 'Kurfürstendamm 188'), '2026-Q3', 76000, 11000),
  ((SELECT id FROM properties WHERE org_id = (SELECT id FROM organizations WHERE slug = 'kartago-capital') AND name = 'Havnegade 21'), '2026-Q1', 1101000, 117000),
  ((SELECT id FROM properties WHERE org_id = (SELECT id FROM organizations WHERE slug = 'kartago-capital') AND name = 'Havnegade 21'), '2026-Q2', 1113000, 110000),
  ((SELECT id FROM properties WHERE org_id = (SELECT id FROM organizations WHERE slug = 'kartago-capital') AND name = 'Havnegade 21'), '2026-Q3', 1124000, 110000),
  ((SELECT id FROM properties WHERE org_id = (SELECT id FROM organizations WHERE slug = 'kartago-capital') AND name = 'Nørrebrogade 15'), '2026-Q1', 688000, 203000),
  ((SELECT id FROM properties WHERE org_id = (SELECT id FROM organizations WHERE slug = 'kartago-capital') AND name = 'Nørrebrogade 15'), '2026-Q2', 695000, 191000),
  ((SELECT id FROM properties WHERE org_id = (SELECT id FROM organizations WHERE slug = 'kartago-capital') AND name = 'Nørrebrogade 15'), '2026-Q3', 702000, 191000);

INSERT INTO debt (property_id, lender, principal, interest_rate, maturity_date) VALUES
  ((SELECT id FROM properties WHERE org_id = (SELECT id FROM organizations WHERE slug = 'kartago-capital') AND name = 'Østerbrogade 62'), 'Nordea', 54000000, 3.1, '2030-06-30'),
  ((SELECT id FROM properties WHERE org_id = (SELECT id FROM organizations WHERE slug = 'kartago-capital') AND name = 'Strandvejen 104'), 'Realkredit Danmark', 40000000, 3.05, '2034-12-31'),
  ((SELECT id FROM properties WHERE org_id = (SELECT id FROM organizations WHERE slug = 'kartago-capital') AND name = 'Amaliegade 33'), 'Danske Bank', 69000000, 3.4, '2031-03-31'),
  ((SELECT id FROM properties WHERE org_id = (SELECT id FROM organizations WHERE slug = 'kartago-capital') AND name = 'Sveavägen 44'), 'SEB', 92000000, 3.6, '2029-09-30'),
  ((SELECT id FROM properties WHERE org_id = (SELECT id FROM organizations WHERE slug = 'kartago-capital') AND name = 'Kurfürstendamm 188'), 'Deutsche Hypo', 2700000, 3.75, '2028-12-31'),
  ((SELECT id FROM properties WHERE org_id = (SELECT id FROM organizations WHERE slug = 'kartago-capital') AND name = 'Havnegade 21'), 'Jyske Bank', 31000000, 3.5, '2030-12-31'),
  ((SELECT id FROM properties WHERE org_id = (SELECT id FROM organizations WHERE slug = 'kartago-capital') AND name = 'Nørrebrogade 15'), 'Realkredit Danmark', 23000000, 2.95, '2033-06-30');

COMMIT;
