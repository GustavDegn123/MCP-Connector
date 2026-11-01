import { requireEnv } from "../lib/env.js";
import { supabase } from "./supabase.js";

// Org-logoer ligger i den offentlige Supabase Storage-bucket "logos" som {orgId}/logo.{ext};
// profilbilleder i samme bucket som avatars/{userId}/avatar.{ext}.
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

async function listFolder(folder: string): Promise<string[]> {
  const { data, error } = await supabase().storage.from(BUCKET).list(folder);
  if (error) throw new Error(`Kunne ikke hente eksisterende billede: ${error.message}`);
  return (data ?? []).map((file) => `${folder}/${file.name}`);
}

async function removeExisting(folder: string): Promise<void> {
  const paths = await listFolder(folder);
  if (!paths.length) return;
  const removed = await supabase().storage.from(BUCKET).remove(paths);
  if (removed.error) throw new Error(`Kunne ikke slette billede: ${removed.error.message}`);
}

// Erstatter billedet i mappen (også et med anden filtype) og returnerer den offentlige URL.
async function replaceImage(folder: string, name: string, type: LogoMimeType, data: Buffer): Promise<string> {
  await removeExisting(folder);
  const path = `${folder}/${name}.${LOGO_TYPES[type]}`;
  const { error } = await supabase().storage.from(BUCKET).upload(path, data, { contentType: type, upsert: true, cacheControl: "3600" });
  if (error) throw new Error(`Kunne ikke uploade billede: ${error.message}`);
  const { publicUrl } = supabase().storage.from(BUCKET).getPublicUrl(path).data;
  // Samme sti genbruges ved nyt billede; versionen sikrer, at browsere og CDN henter det nye.
  return `${publicUrl}?v=${Date.now()}`;
}

export async function uploadOrgLogo(orgId: string, type: LogoMimeType, data: Buffer): Promise<string> {
  return replaceImage(orgId, "logo", type, data);
}

export async function deleteOrgLogo(orgId: string): Promise<void> {
  await removeExisting(orgId);
}

// Favicon (ikon i browserfanen) i sin egen mappe, så upload af logo ikke sletter det og omvendt.
const faviconFolder = (orgId: string) => `favicons/${orgId}`;

export async function uploadOrgFavicon(orgId: string, type: LogoMimeType, data: Buffer): Promise<string> {
  return replaceImage(faviconFolder(orgId), "favicon", type, data);
}

export async function deleteOrgFavicon(orgId: string): Promise<void> {
  await removeExisting(faviconFolder(orgId));
}

const avatarFolder = (userId: string) => `avatars/${userId}`;

export async function uploadAvatar(userId: string, type: LogoMimeType, data: Buffer): Promise<string> {
  return replaceImage(avatarFolder(userId), "avatar", type, data);
}

export async function deleteAvatar(userId: string): Promise<void> {
  await removeExisting(avatarFolder(userId));
}

// Profilbilledet findes kun i Storage (ingen kolonne i users); null hvis brugeren ikke har et.
export async function getAvatarUrl(userId: string): Promise<string | null> {
  const { data, error } = await supabase().storage.from(BUCKET).list(avatarFolder(userId));
  if (error) throw new Error(`Kunne ikke hente profilbillede: ${error.message}`);
  const file = data?.[0];
  if (!file) return null;
  const { publicUrl } = supabase().storage.from(BUCKET).getPublicUrl(`${avatarFolder(userId)}/${file.name}`).data;
  const version = file.updated_at ? Date.parse(file.updated_at) : 0;
  return version ? `${publicUrl}?v=${version}` : publicUrl;
}

// Organisationens eget logo som PNG eller JPEG (til tilbuds-PDF'en), eller null. Hentes via Storage-API'et ud fra stien
// i logoUrl og kun fra orgens egen mappe i logos-bucketen, så en URL i temaet aldrig får serveren til at hente andre adresser.
// SVG og WebP giver null, da PDF'en kun kan indlejre PNG og JPEG.
export async function downloadOrgLogo(orgId: string, logoUrl: string | undefined): Promise<{ data: Buffer; type: "image/png" | "image/jpeg" } | null> {
  if (!logoUrl) return null;
  let path: string;
  try {
    const url = new URL(logoUrl);
    const prefix = `/storage/v1/object/public/${BUCKET}/`;
    if (url.host !== new URL(requireEnv("SUPABASE_URL")).host || !url.pathname.startsWith(prefix)) return null;
    path = decodeURIComponent(url.pathname.slice(prefix.length));
  } catch {
    // Ikke en gyldig URL: ikke vores logo, så det hentes ikke (validering af en gemt værdi, ikke en fejl).
    return null;
  }
  if (!path.startsWith(`${orgId}/`) || path.includes("..")) return null;
  const { data, error } = await supabase().storage.from(BUCKET).download(path);
  if (error || !data || data.size > MAX_LOGO_BYTES) return null;
  const buffer = Buffer.from(await data.arrayBuffer());
  if (logoContentMatches("image/png", buffer)) return { data: buffer, type: "image/png" };
  if (logoContentMatches("image/jpeg", buffer)) return { data: buffer, type: "image/jpeg" };
  return null;
}
