-- 032: Månedlig AI-kvote pr. organisation (src/services/token-budget.ts). Chatten afvises, når organisationens tokens i
-- indeværende kalendermåned (usage_log, samme tal som Forbrug-siden) har nået monthly_token_limit. NULL = ubegrænset.
-- Nye organisationer og planskift får grænsen fra planen (PLAN_TOKEN_LIMITS i token-budget.ts, samme tal som her).

alter table public.organizations add column if not exists monthly_token_limit bigint
  check (monthly_token_limit is null or monthly_token_limit >= 0);

comment on column public.organizations.monthly_token_limit is
  'Månedlig AI-kvote i tokens (input + output, inkl. cache) for chatten. NULL = ubegrænset.';

-- Eksisterende organisationer: grænsen fra planen.
update public.organizations
set monthly_token_limit = case plan
  when 'trial' then 500000
  when 'starter' then 2000000
  when 'professional' then 5000000
  when 'enterprise' then 10000000
  else 500000
end
where monthly_token_limit is null;

-- Platformens egen organisation er ubegrænset.
update public.organizations set monthly_token_limit = null where slug = 'absalo';
