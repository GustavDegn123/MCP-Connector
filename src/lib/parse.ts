// numeric-kolonner kan komme som streng fra PostgREST; null og undefined bliver null.
export const toNumber = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));

// Kundenavne sammenlignes uden selskabsform, tegnsætning og forskel på store og små bogstaver: "Fjord Rådgivning A/S",
// " fjord rådgivning" og "Fjord Rådgivning ApS" er samme kunde. Bruges til dedup ved import og til auto-kobling af fakturaer.
export function normalizeCustomerName(name: string): string {
  return name
    .toLowerCase()
    .replace(/(^|[\s,.])(a\/s|aps|i\/s)(?=$|[\s,.])/g, "$1")
    .replace(/[\s,.]+/g, " ")
    .trim();
}
