-- 024: kobling fra en NAVAI-sag til sagen i et eksternt sagssystem (Ordrestyring.dk eller Minuba).
-- Sættes af src/jobs/sync-external.ts, når et tilbud accepteres: { system, case_id, case_number, debtor_id, synced_at }.
-- Uden kolonnen virker platformen som før; koblingen skrives så kun i sagens noter.
alter table construction.projects add column if not exists external_ref jsonb;
