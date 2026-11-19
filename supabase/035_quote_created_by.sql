-- 035: Hvem et tilbud er oprettet af (brugerens email, som user_id i usage_log og token-tabellerne). Starter-planens grænse
-- på 20 tilbud om måneden er pr. bruger (src/services/tier-gating.ts: countUserQuotesThisMonth). Salgsagentens tilbud tæller
-- hos postkassens ejer. Ældre tilbud har ingen bruger og tæller ikke.

alter table construction.quotes add column if not exists created_by text;

create index if not exists quotes_org_created_by_created on construction.quotes (org_id, created_by, created_at)
  where created_by is not null;
