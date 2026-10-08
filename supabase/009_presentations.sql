-- Præsentationer fra generate_presentation. Selve filen ligger i den private Storage-bucket "presentations"
-- som {org_id}/{user_id}/{file_name}; tabellen holder metadata og ejer, så download-ruten kan tjekke adgang.
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'presentations',
  'presentations',
  false,
  52428800,
  ARRAY['application/vnd.openxmlformats-officedocument.presentationml.presentation']
)
ON CONFLICT (id) DO UPDATE SET public = false;

CREATE TABLE IF NOT EXISTS presentations (
  file_name TEXT PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_email TEXT NOT NULL,
  org_id UUID REFERENCES organizations(id) ON DELETE SET NULL,
  storage_path TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  slide_count INTEGER NOT NULL,
  size_bytes INTEGER NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS presentations_user_created_idx ON presentations (user_id, created_at);

-- Brugerne logger ind via vores egen session (ikke Supabase Auth), så auth.uid() kender dem ikke.
-- RLS uden policies betyder: ingen adgang med anon/authenticated-nøglen – kun serveren (service role),
-- som tjekker ejerskabet i api/presentations.ts. Det samme gælder storage.objects i den private bucket.
ALTER TABLE presentations ENABLE ROW LEVEL SECURITY;
