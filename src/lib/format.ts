import * as cheerio from "cheerio";
import * as z from "zod/v4";

// Kalendertider læses og skrives i denne tidszone, medmindre andet angives.
export const DEFAULT_TIME_ZONE = "Europe/Copenhagen";

// Uden offset tolkes tiden i timeZone; med offset (Z/+02:00) er den entydig.
export const eventDateTime = z.iso.datetime({ local: true, offset: true });

export function formatGraphTime(iso: string | undefined): string | undefined {
  if (!iso) return undefined;
  return new Intl.DateTimeFormat("da-DK", { dateStyle: "short", timeStyle: "short", timeZone: DEFAULT_TIME_ZONE })
    .format(new Date(iso));
}

export const nonEmpty = (values: (string | null | undefined)[] | undefined) => {
  const filtered = (values ?? []).filter((v): v is string => !!v);
  return filtered.length > 0 ? filtered : undefined;
};

export const MAX_READ_BYTES = 1024 * 1024;
export const TEXT_EXTENSIONS = [".txt", ".md", ".csv", ".json", ".xml", ".html", ".log"];

export function formatSize(bytes: number | undefined): string | undefined {
  if (bytes === undefined || bytes === null) return undefined;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export const isTextFile = (name: string) => TEXT_EXTENSIONS.some((ext) => name.toLowerCase().endsWith(ext));

export function htmlToText(html: string): string {
  const $ = cheerio.load(html.replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|li|h[1-6])>/gi, "\n"));
  return $.root().text().replace(/\n{3,}/g, "\n\n").trim();
}

// Danske beløb: punktum som tusindtalsseparator, komma som decimaltegn, fx "14.000,00 kr.".
const dkkFormat = new Intl.NumberFormat("da-DK", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export function formatDKK(amount: number): string {
  return `${dkkFormat.format(amount)} kr.`;
}
