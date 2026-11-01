import * as z from "zod/v4";
import type { ConnectorTool } from "../../tools/types.js";
import { WORK_ACCOUNTS, createGraphClient } from "./auth.js";
import { cleanDrivePath, drivePathInput, driveUrl, parentFolder, readDriveFile, toFileSummary } from "./onedrive.js";
import { defineTool, workAccountRequired } from "./define.js";
import { formatGraphTime } from "../../lib/format.js";
import { logWarning, warnOnFailure } from "../../lib/log.js";

const siteId = z.string().min(1).max(500).describe("Site-id fra list_sharepoint_sites");

export const listSharepointSitesSchema = z.object({
  search: z.string().min(1).max(200).optional().describe("Søg efter site-navn. Udelad for alle sites"),
});

export const listSiteFilesSchema = z.object({
  siteId,
  path: drivePathInput.default("/").describe('Mappesti i sitets dokumentbibliotek, fx "/" (roden) eller "Projekter/2026"'),
  top: z.number().int().min(1).max(50).default(20).describe("Antal filer (max 50)"),
});

export const readSharepointFileSchema = z.object({
  siteId,
  path: drivePathInput.min(1).describe('Filsti i sitets dokumentbibliotek, fx "Projekter/plan.md"'),
});

export const searchSharepointSchema = z.object({
  query: z.string().min(1).max(500).describe("Søgetekst (filnavn eller indhold)"),
  siteId: siteId.optional().describe("Begræns til ét site (id fra list_sharepoint_sites). Udelad for alle sites"),
  top: z.number().int().min(1).max(25).default(10).describe("Antal resultater (max 25)"),
});

export const listSharepointListsSchema = z.object({ siteId });

export const readSharepointListSchema = z.object({
  siteId,
  listId: z.string().min(1).max(500).describe("Liste-id fra list_sharepoint_lists"),
  top: z.number().int().min(1).max(100).default(20).describe("Antal rækker (max 100)"),
});

// --- SharePoint ---

const SHAREPOINT_UNAVAILABLE = workAccountRequired("SharePoint");
const MAX_CELL_CHARS = 200;
// Interne felter som SharePoint altid returnerer på list items; de siger intet om data.
const SYSTEM_LIST_FIELDS = new Set([
  "ContentType", "Edit", "LinkTitle", "LinkTitleNoMenu", "ItemChildCount", "FolderChildCount", "Attachments",
  "AppAuthorLookupId", "AppEditorLookupId", "AuthorLookupId", "EditorLookupId", "DocIcon",
]);

// Site-id'er har formen "host,guid,guid"; kommaerne skal stå ukodet i Graph-URL'en.
const siteUrl = (id: string) => `/sites/${encodeURIComponent(id).replace(/%2C/gi, ",")}`;

export async function listSharepointSites(accessToken: string, { search }: z.output<typeof listSharepointSitesSchema>): Promise<string> {
  if (!WORK_ACCOUNTS) return SHAREPOINT_UNAVAILABLE;
  const res = await createGraphClient(accessToken)
    .api("/sites")
    .query({ search: search ?? "*" })
    .select("id,displayName,webUrl,description")
    .get();
  return JSON.stringify(
    (res.value ?? []).map((s: any) => ({ id: s.id, name: s.displayName, webUrl: s.webUrl, description: s.description || undefined })),
    null,
    2,
  );
}

export async function listSiteFiles(accessToken: string, { siteId, path, top }: z.output<typeof listSiteFilesSchema>): Promise<string> {
  if (!WORK_ACCOUNTS) return SHAREPOINT_UNAVAILABLE;
  const res = await createGraphClient(accessToken)
    .api(driveUrl(path, "children", `${siteUrl(siteId)}/drive`))
    .top(top)
    .select("name,size,lastModifiedDateTime,folder,file,webUrl,createdBy,lastModifiedBy")
    .get();
  return JSON.stringify(
    {
      path: `/${cleanDrivePath(path)}`,
      items: (res.value ?? []).map((f: any) => ({
        ...toFileSummary(f),
        modifiedBy: f.lastModifiedBy?.user?.displayName ?? f.createdBy?.user?.displayName,
      })),
    },
    null,
    2,
  );
}

export async function readSharepointFile(accessToken: string, { siteId, path }: z.output<typeof readSharepointFileSchema>): Promise<string> {
  if (!WORK_ACCOUNTS) return SHAREPOINT_UNAVAILABLE;
  return readDriveFile(accessToken, `${siteUrl(siteId)}/drive`, path, "list_site_files");
}

export async function searchSharepoint(accessToken: string, { query, siteId, top }: z.output<typeof searchSharepointSchema>): Promise<string> {
  if (!WORK_ACCOUNTS) return SHAREPOINT_UNAVAILABLE;
  const client = createGraphClient(accessToken);

  let items: any[];
  if (siteId) {
    const q = encodeURIComponent(query.replace(/'/g, "''"));
    const res = await client
      .api(`${siteUrl(siteId)}/drive/root/search(q='${q}')`)
      .top(top)
      .select("name,size,lastModifiedDateTime,webUrl,parentReference,folder")
      .get();
    items = res.value ?? [];
  } else {
    const res = await client.api("/search/query").post({
      requests: [{ entityTypes: ["driveItem"], query: { queryString: query }, from: 0, size: top }],
    });
    items = (res.value?.[0]?.hitsContainers ?? []).flatMap((c: any) => c.hits ?? []).map((h: any) => h.resource);
  }
  if (items.length === 0) return `Ingen filer matcher "${query}"${siteId ? " i dette site" : ""}.`;

  // Søgeresultater har kun siteId; navnene slås op én gang pr. site.
  const siteIds = [...new Set(items.map((f) => f.parentReference?.siteId).filter(Boolean))] as string[];
  const siteNames = new Map<string, string>();
  await Promise.all(
    siteIds.map(async (id) => {
      try {
        const site = await client.api(siteUrl(id)).select("displayName").get();
        if (site.displayName) siteNames.set(id, site.displayName);
      } catch (err) {
        // Site-navnet er kun pynt; resultatet vises uden.
        logWarning("SharePoint: site-navn kunne ikke hentes", err);
      }
    }),
  );

  return JSON.stringify(
    items.map((f) => ({ ...toFileSummary(f), folder: parentFolder(f), site: siteNames.get(f.parentReference?.siteId) })),
    null,
    2,
  );
}

export async function listSharepointLists(accessToken: string, { siteId }: z.output<typeof listSharepointListsSchema>): Promise<string> {
  if (!WORK_ACCOUNTS) return SHAREPOINT_UNAVAILABLE;
  const res = await createGraphClient(accessToken)
    .api(`${siteUrl(siteId)}/lists`)
    .select("id,displayName,description,lastModifiedDateTime,list")
    .get();
  // Skjulte lister er SharePoints egne systemlister (fx stilbiblioteker og formularskabeloner).
  const lists = (res.value ?? []).filter((l: any) => !l.list?.hidden);
  return JSON.stringify(
    lists.map((l: any) => ({
      id: l.id,
      name: l.displayName,
      description: l.description || undefined,
      type: l.list?.template,
      modified: formatGraphTime(l.lastModifiedDateTime),
    })),
    null,
    2,
  );
}

function formatListValue(value: unknown): string {
  if (value === null || value === undefined) return "";
  let text: string;
  if (Array.isArray(value)) {
    text = value.map((v) => (v && typeof v === "object" ? (v.LookupValue ?? JSON.stringify(v)) : String(v))).join(", ");
  } else if (typeof value === "object") {
    text = (value as any).LookupValue ?? (value as any).Email ?? JSON.stringify(value);
  } else if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value)) {
    text = formatGraphTime(value) ?? value;
  } else {
    text = String(value);
  }
  // Linjeskift og | ville ødelægge markdown-tabellen.
  text = text.replace(/\s*\n\s*/g, " ").replace(/\|/g, "\\|");
  return text.length > MAX_CELL_CHARS ? `${text.slice(0, MAX_CELL_CHARS)}…` : text;
}

export async function readSharepointList(
  accessToken: string,
  { siteId, listId, top }: z.output<typeof readSharepointListSchema>,
): Promise<string> {
  if (!WORK_ACCOUNTS) return SHAREPOINT_UNAVAILABLE;
  const client = createGraphClient(accessToken);
  const list = `${siteUrl(siteId)}/lists/${encodeURIComponent(listId)}`;
  const [itemsRes, columnsRes] = await Promise.all([
    client.api(`${list}/items`).expand("fields").top(top).get(),
    // Kolonnernes visningsnavne; felterne hedder internt fx "field_1" eller "Kunde_x0020_navn".
    warnOnFailure(client.api(`${list}/columns`).select("name,displayName").get(), "SharePoint: kolonnenavne kunne ikke hentes; interne navne vises", { value: [] }),
  ]);
  const displayNames = new Map<string, string>((columnsRes.value ?? []).map((c: any) => [c.name, c.displayName]));

  const rows: Record<string, unknown>[] = (itemsRes.value ?? []).map((i: any) => i.fields ?? {});
  if (rows.length === 0) return "Listen er tom.";

  const keys: string[] = [];
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      if (key.startsWith("@") || key.startsWith("_") || SYSTEM_LIST_FIELDS.has(key) || keys.includes(key)) continue;
      keys.push(key);
    }
  }
  const lines = [
    `| ${keys.map((k) => formatListValue(displayNames.get(k) ?? k)).join(" | ")} |`,
    `| ${keys.map(() => "---").join(" | ")} |`,
    ...rows.map((row) => `| ${keys.map((k) => formatListValue(row[k])).join(" | ")} |`),
  ];
  const more = itemsRes["@odata.nextLink"] ? `\n\n[Viser de første ${rows.length} rækker. Listen har flere.]` : "";
  return `${rows.length} ${rows.length === 1 ? "række" : "rækker"}:\n\n${lines.join("\n")}${more}`;
}

export const sharepointTools: ConnectorTool[] = [
  defineTool({
    name: "list_sharepoint_sites",
    description: "Viser SharePoint-sites brugeren har adgang til",
    schema: listSharepointSitesSchema,
    annotations: { readOnlyHint: true },
    run: listSharepointSites,
  }),
  defineTool({
    name: "list_site_files",
    description: "Viser filer og mapper i et SharePoint-dokumentbibliotek",
    schema: listSiteFilesSchema,
    annotations: { readOnlyHint: true },
    run: listSiteFiles,
  }),
  defineTool({
    name: "read_sharepoint_file",
    description: "Læser indholdet af en tekstfil fra SharePoint",
    schema: readSharepointFileSchema,
    annotations: { readOnlyHint: true },
    run: readSharepointFile,
  }),
  defineTool({
    name: "search_sharepoint",
    description: "Søger i filer på tværs af SharePoint",
    schema: searchSharepointSchema,
    annotations: { readOnlyHint: true },
    run: searchSharepoint,
  }),
  defineTool({
    name: "list_sharepoint_lists",
    description: "Viser lister i et SharePoint-site",
    schema: listSharepointListsSchema,
    annotations: { readOnlyHint: true },
    run: listSharepointLists,
  }),
  defineTool({
    name: "read_sharepoint_list",
    description: "Læser data fra en SharePoint-liste",
    schema: readSharepointListSchema,
    annotations: { readOnlyHint: true },
    run: readSharepointList,
  }),
];
