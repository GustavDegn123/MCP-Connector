-- 034: Tre prisplaner: starter (349 kr.), pro (599 kr.) og enterprise (kontakt os); src/db/organizations.ts: PLANS og
-- PLAN_FEATURES. De udgåede planer (trial, professional) bliver til starter. Platformens egen organisation (slug 'absalo')
-- er enterprise og undtaget fra alle grænser i koden (UNLIMITED_ORG_SLUG).
-- Alle tre planer har et månedligt AI-budget i DKK pr. bruger (87/150/500 kr.; src/services/user-budget.ts) i stedet for
-- organisationens token-kvote, som ikke længere bruges. Starter har desuden en tilbudsgrænse pr. bruger (src/services/tier-gating.ts).

alter table public.organizations drop constraint if exists organizations_plan_check;

update public.organizations set plan = 'starter' where plan not in ('starter', 'pro', 'enterprise');
update public.organizations set plan = 'enterprise', monthly_token_limit = null where slug = 'absalo';

alter table public.organizations alter column plan set default 'starter';
alter table public.organizations add constraint organizations_plan_check
  check (plan in ('starter', 'pro', 'enterprise'));
