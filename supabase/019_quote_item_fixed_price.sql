-- Fast pris på en tilbudslinje (fx en samlet pris fra en kundehenvendelse), i DKK ekskl. moms.
-- Linjens total er timer × timepris + materialer + fast pris (db/quote-items.ts).
-- Køres manuelt i Supabase SQL Editor, FØR koden deployes: alle opslag af linjeposter læser kolonnen.

ALTER TABLE construction.quote_items
  ADD COLUMN IF NOT EXISTS fixed_price numeric CHECK (fixed_price IS NULL OR fixed_price >= 0);
