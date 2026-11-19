-- 036: AI-budget pr. bruger (kr./md), der overskriver planens (starter 87, pro 150, enterprise 500; src/db/organizations.ts:
-- PLAN_FEATURES). Sættes af platform admin under Organisation → Stamdata. NULL = planens budget.
-- Den gamle token-kvote (monthly_token_limit, migration 032) bruges ikke længere; kolonnen kan fjernes senere.

alter table public.organizations add column if not exists monthly_budget_dkk numeric(10, 2)
  check (monthly_budget_dkk is null or monthly_budget_dkk >= 0);

comment on column public.organizations.monthly_budget_dkk is
  'AI-budget pr. bruger i kr. pr. kalendermåned, der overskriver planens. NULL = planens budget.';
