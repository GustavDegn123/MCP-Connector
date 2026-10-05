-- e-conomic-overblik hentet ved samtalens første besked; genbruges i systemprompten resten af samtalen.
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS economic_overview TEXT;
