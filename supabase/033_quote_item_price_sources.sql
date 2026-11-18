-- 033: Prisgrundlag pr. tilbudslinje (src/db/price-sources.ts). Hvorfra linjens pris kommer, så brugeren kan se og efterprøve
-- den på tilbudssiden. Kun internt: kunden ser aldrig kolonnerne (PDF og tilbudsmail bygges af beskrivelse og pris).
-- Alle kolonner er nullable: eksisterende linjer har intet registreret grundlag.

alter table construction.quote_items
  add column if not exists source_type text
    check (source_type is null or source_type in ('pricelist', 'historical', 'ai_estimate', 'manual')),
  -- {"kind": "pricing_rule" | "intelligence_item" | "project", "id": "<uuid>", "label": "<visningsnavn>"}
  add column if not exists source_reference jsonb
    check (source_reference is null or jsonb_typeof(source_reference) = 'object'),
  add column if not exists reasoning text
    check (reasoning is null or char_length(reasoning) <= 1000),
  add column if not exists confidence text
    check (confidence is null or confidence in ('high', 'medium', 'low'));

comment on column construction.quote_items.source_type is
  'Prisens kilde: pricelist (prisregel eller prisliste i Intelligens), historical (tidligere sager), ai_estimate (AI''ens skøn) eller manual (sat af en bruger).';
comment on column construction.quote_items.source_reference is
  'Reference til kilden: {"kind": "pricing_rule" | "intelligence_item" | "project", "id", "label"}. NULL når kilden ikke er ét bestemt element.';
comment on column construction.quote_items.reasoning is
  'Kort forklaring af prisen, fx "Prisregel malerarbejde: 180 kr/m² × 85 m²". Kun intern.';
comment on column construction.quote_items.confidence is
  'Hvor sikker prisen er: high, medium eller low. NULL for manuelle priser.';
