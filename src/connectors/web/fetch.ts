import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { BlockList, isIP } from "node:net";
import * as cheerio from "cheerio";
import { Agent, fetch } from "undici";

const USER_AGENT = "Mozilla/5.0 (compatible; GustavConsultingBot/1.0)";
const TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 5;
const MAX_BYTES = 3 * 1024 * 1024;

// --- SSRF-beskyttelse: kun offentlige adresser ---

// Private, lokale og reserverede net – inkl. Fly's interne netværk (fdaa::/16 ligger i fc00::/7)
// og cloud-metadata (169.254.169.254).
const blocked = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) blocked.addSubnet(net, prefix, "ipv4");
for (const [net, prefix] of [
  ["::", 128], ["::1", 128], ["64:ff9b::", 96], ["100::", 64], ["2001:db8::", 32],
  ["fc00::", 7], ["fe80::", 10], ["ff00::", 8],
] as const) blocked.addSubnet(net, prefix, "ipv6");

function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blocked.check(address, "ipv4");
  if (family !== 6) return false;
  // IPv4-mappede adresser (::ffff:127.0.0.1) tjekkes som IPv4.
  const mapped = address.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i)?.[1];
  return mapped ? !blocked.check(mapped, "ipv4") : !blocked.check(address, "ipv6");
}

class WebError extends Error {}

// Adressen tjekkes i selve connect-opslaget, så DNS-rebinding og redirects til interne adresser også stoppes.
const agent = new Agent({
  connect: {
    lookup(hostname, options, callback) {
      dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
        if (err) return callback(err, "", 0);
        const list = addresses as unknown as LookupAddress[];
        const safe = list.filter((a) => isPublicAddress(a.address));
        if (safe.length !== list.length || safe.length === 0) {
          return callback(new WebError(`Adressen ${hostname} er ikke offentlig og kan ikke hentes.`), "", 0);
        }
        if ((options as { all?: boolean }).all) return (callback as any)(null, safe);
        callback(null, safe[0]!.address, safe[0]!.family);
      });
    },
  },
});

function parseUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new WebError("Ugyldig URL. Den skal starte med http:// eller https://.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new WebError("Kun http:// og https:// URLs kan læses.");
  }
  if (url.username || url.password) throw new WebError("URLs med brugernavn eller password understøttes ikke.");
  // IP-literals tjekkes også her, så fejlen bliver tydelig (connect-tjekket fanger resten).
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) && !isPublicAddress(host)) throw new WebError("Adressen er ikke offentlig og kan ikke hentes.");
  return url;
}

async function readLimited(body: AsyncIterable<Uint8Array> | null): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of body ?? []) {
    size += chunk.byteLength;
    if (size > MAX_BYTES) throw new WebError(`Siden er for stor (over ${MAX_BYTES / 1024 / 1024} MB).`);
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

export interface FetchedPage {
  url: URL; // endelig URL efter redirects
  $: cheerio.CheerioAPI;
}

export async function fetchHtml(rawUrl: string): Promise<FetchedPage> {
  let url = parseUrl(rawUrl);
  const signal = AbortSignal.timeout(TIMEOUT_MS);

  try {
    // Redirects følges manuelt, så hver ny URL valideres.
    for (let hop = 0; ; hop++) {
      const res = await fetch(url, {
        headers: { "User-Agent": USER_AGENT, Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1" },
        redirect: "manual",
        signal,
        dispatcher: agent,
      });

      if (res.status >= 300 && res.status < 400 && res.headers.has("location")) {
        await res.body?.cancel();
        if (hop >= MAX_REDIRECTS) throw new WebError("For mange redirects.");
        url = parseUrl(new URL(res.headers.get("location")!, url).href);
        continue;
      }
      if (!res.ok) {
        await res.body?.cancel();
        throw new WebError(`Siden svarede med HTTP ${res.status}${res.statusText ? ` (${res.statusText})` : ""}.`);
      }

      const contentType = res.headers.get("content-type") ?? "";
      if (!/text\/html|application\/xhtml\+xml/i.test(contentType)) {
        await res.body?.cancel();
        throw new WebError(`Indholdet er ikke en HTML-side (${contentType.split(";")[0] || "ukendt type"}).`);
      }

      // loadBuffer finder selv tegnsættet (fx ISO-8859-1 på ældre danske sider).
      return { url, $: cheerio.loadBuffer(await readLimited(res.body)) };
    }
  } catch (err) {
    if (err instanceof WebError) throw err;
    if (signal.aborted) throw new WebError(`Siden svarede ikke inden for ${TIMEOUT_MS / 1000} sekunder.`);
    const cause = (err as { cause?: unknown }).cause;
    if (cause instanceof WebError) throw cause;
    const code = (cause as { code?: string } | undefined)?.code;
    if (code === "ENOTFOUND" || code === "EAI_AGAIN") throw new WebError(`Domænet ${url.hostname} findes ikke.`);
    throw new WebError(`Kunne ikke hente siden: ${cause instanceof Error ? cause.message : (err as Error).message}`);
  }
}

// --- Udtræk af tekst ---

const NOISE =
  "script, style, nav, footer, header, aside, iframe, noscript, svg, template, form, [role=navigation], [aria-hidden=true], [hidden]";
const BLOCKS = "p, div, li, h1, h2, h3, h4, h5, h6, tr, section, article, blockquote, pre, dd, dt, figcaption, table, ul, ol";

export function pageTitle($: cheerio.CheerioAPI): string {
  return ($("title").first().text() || $("h1").first().text() || "").replace(/\s+/g, " ").trim();
}

// .text() alene klistrer afsnit sammen; linjeskift efter blokelementer bevarer strukturen.
export function extractText($: cheerio.CheerioAPI, selector?: string): { text: string; matched: boolean } {
  $(NOISE).remove();
  $("br").replaceWith("\n");
  $(BLOCKS).append("\n");
  $("td, th").append(" "); // ellers bliver tabelceller til "Developed byAnthropic"

  let root: ReturnType<typeof $>;
  try {
    root = selector ? $(selector) : $("body").length ? $("body") : $.root();
  } catch {
    throw new WebError(`Ugyldig CSS-selector: ${selector}`);
  }
  if (selector && root.length === 0) return { text: "", matched: false };

  const text = root
    .map((_, el) => $(el).text())
    .get()
    .join("\n\n")
    .replace(/ /g, " ")
    .replace(/[ \t\f\v]+/g, " ")
    .split("\n")
    .map((line) => line.trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { text, matched: true };
}

export function isWebError(err: unknown): err is Error {
  return err instanceof WebError;
}
