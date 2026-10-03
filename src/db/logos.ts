import { supabase } from "./supabase.js";

// Org-logoer ligger i den offentlige Supabase Storage-bucket "logos" som {orgId}/logo.{ext}.
const BUCKET = "logos";

export const LOGO_TYPES = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/svg+xml": "svg",
  "image/webp": "webp",
} as const;
export type LogoMimeType = keyof typeof LOGO_TYPES;
export const MAX_LOGO_BYTES = 2 * 1024 * 1024;

export function isLogoMimeType(value: string): value is LogoMimeType {
  return value in LOGO_TYPES;
}

// Browserens mimetype kan ikke stoles på; indholdet skal også ligne formatet.
// SVG'er med scripts eller event-handlers afvises, da filen er offentligt tilgængelig.
export function logoContentMatches(type: LogoMimeType, data: Buffer): boolean {
  switch (type) {
    case "image/png":
      return data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    case "image/jpeg":
      return data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
    case "image/webp":
      return data.subarray(0, 4).toString("latin1") === "RIFF" && data.subarray(8, 12).toString("latin1") === "WEBP";
    case "image/svg+xml": {
      const text = data.toString("utf8");
      return /<svg[\s>]/i.test(text) && !/<script|<foreignObject|\son[a-z]+\s*=|javascript:/i.test(text);
    }
  }
}

async function removeExisting(orgId: string): Promise<void> {
  const { data, error } = await supabase().storage.from(BUCKET).list(orgId);
  if (error) throw new Error(`Kunne ikke hente eksisterende logo: ${error.message}`);
  const paths = (data ?? []).map((file) => `${orgId}/${file.name}`);
  if (!paths.length) return;
  const removed = await supabase().storage.from(BUCKET).remove(paths);
  if (removed.error) throw new Error(`Kunne ikke slette logo: ${removed.error.message}`);
}

// Erstatter orgens logo (også et med anden filtype) og returnerer den offentlige URL.
export async function uploadOrgLogo(orgId: string, type: LogoMimeType, data: Buffer): Promise<string> {
  await removeExisting(orgId);
  const path = `${orgId}/logo.${LOGO_TYPES[type]}`;
  const { error } = await supabase().storage.from(BUCKET).upload(path, data, { contentType: type, upsert: true, cacheControl: "3600" });
  if (error) throw new Error(`Kunne ikke uploade logo: ${error.message}`);
  const { publicUrl } = supabase().storage.from(BUCKET).getPublicUrl(path).data;
  // Samme sti genbruges ved nyt logo; versionen sikrer, at browsere og CDN henter det nye.
  return `${publicUrl}?v=${Date.now()}`;
}

export async function deleteOrgLogo(orgId: string): Promise<void> {
  await removeExisting(orgId);
}
