-- Velkomstguiden vises ikke igen, når brugeren har gennemført eller sprunget den over. (Allerede kørt i produktion.)
ALTER TABLE users ADD COLUMN IF NOT EXISTS onboarding_completed BOOLEAN NOT NULL DEFAULT false;
