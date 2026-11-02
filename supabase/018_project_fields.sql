-- Felter på sager til tilbuds-agenten (sager oprettet fra kundehenvendelser i indbakken).
-- Køres manuelt i Supabase SQL Editor (kørt 2026-11-02).
-- Bemærk: address fandtes allerede, og projects har i forvejen type og square_meters, som platformen bruger til projekttype
-- og areal (db/projects.ts, statistik, PDF). Koden skriver derfor kun source her; project_type og area_m2 bruges ikke.

ALTER TABLE construction.projects
  ADD COLUMN IF NOT EXISTS project_type text,
  ADD COLUMN IF NOT EXISTS area_m2 numeric,
  ADD COLUMN IF NOT EXISTS address text,
  ADD COLUMN IF NOT EXISTS source text DEFAULT 'manual' CHECK (source IN ('manual','inbox','import'));
