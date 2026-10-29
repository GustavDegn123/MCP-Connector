-- Adgang for serveren (service_role) til construction- og sync-schemaet.
-- Tabellerne blev flyttet fra public uden grants til service_role, så Data API'et afviser dem.
--
-- Kræver desuden, at schemaerne er eksponeret i Data API'et:
-- Supabase Dashboard → Project Settings → Data API → Exposed schemas: tilføj "construction" og "sync".
--
-- Klienten (anon/authenticated) skal ikke tilgå tabellerne direkte; serveren er eneste adgangsvej.
-- RLS er slået til uden policies, så selv med grants ville de blive afvist, men grants fjernes for en sikkerheds skyld.

grant usage on schema construction to service_role;
grant usage on schema sync to service_role;

grant select, insert, update, delete on all tables in schema construction to service_role;
grant select, insert, update, delete on all tables in schema sync to service_role;

alter default privileges in schema construction grant select, insert, update, delete on tables to service_role;
alter default privileges in schema sync grant select, insert, update, delete on tables to service_role;

revoke all on all tables in schema construction from anon, authenticated;
revoke all on all tables in schema sync from anon, authenticated;
