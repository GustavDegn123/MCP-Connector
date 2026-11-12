// Projektmapperne efter dansk byggestandard (00–13), som projektets dokumenter sorteres i på detaljesidens Dokumenter-fane.
// Der gemmes ingen mappe på dokumentet; den udledes af filnavnet (og filtypen for billeder), så den altid følger reglerne her.

export const DOCUMENT_FOLDERS = [
  { id: "00", name: "Stamdata" },
  { id: "01", name: "Kunde og kontrakt" },
  { id: "02", name: "Tilbud og kalkulation" },
  { id: "03", name: "Projektmateriale" },
  { id: "04", name: "Myndighedsgodkendelser" },
  { id: "05", name: "Økonomi" },
  { id: "06", name: "Tidsplaner" },
  { id: "07", name: "Underentreprenører" },
  { id: "08", name: "Indkøb og materialer" },
  { id: "09", name: "Kvalitetssikring" },
  { id: "10", name: "Sikkerhed og miljø" },
  { id: "11", name: "Mødereferater" },
  { id: "12", name: "Foto og dokumentation" },
  { id: "13", name: "Drift og vedligehold" },
] as const;
export type DocumentFolderId = (typeof DOCUMENT_FOLDERS)[number]["id"];

// Første regel, der matcher filnavnet, vinder; rækkefølgen tager de mest specifikke ord først.
const RULES: [DocumentFolderId, RegExp][] = [
  ["13", /drift|vedligehold|\bd\s?&\s?v\b|\bdv[-_ ]/i],
  ["04", /byggetilladelse|tilladelse|myndighed|kommune|ibrugtagning|\bbbr\b|dispensation/i],
  ["11", /referat|m[øo]de|byggem[øo]de/i],
  ["10", /sikkerhed|\bapv\b|\bpss\b|milj[øo]|arbejdsmilj|asbest|\bpcb\b|risikovurdering/i],
  ["09", /kvalitet|\bks[-_ ]|tjekliste|checkliste|kontrolplan|mangelliste|afleveringsprotokol|1[-_ ]?[åa]rs/i],
  ["07", /underentrepren|\bue[-_ ]/i],
  ["06", /tidsplan|gantt|hovedtidsplan|arbejdsplan/i],
  ["05", /faktura|kreditnota|betaling|[øo]konomi|budget|regnskab|acconto|aconto|rykker/i],
  ["08", /f[øo]lgeseddel|ordrebekr[æa]ftelse|indk[øo]b|materiale|bestilling|leverand[øo]r|vareliste/i],
  ["02", /tilbud|kalkulation|overslag|prisoverslag|beregning/i],
  ["01", /kontrakt|aftale|entreprisekontrakt|accept|ordre|fuldmagt|cvr/i],
  ["00", /stamdata|stamkort|kontaktliste|projektinfo/i],
  ["12", /foto|billede|\bimg[-_ ]|\bdsc|\bpxl|skade|dokumentation/i],
  ["03", /tegning|plantegning|snit|facade|beskrivelse|projektmateriale|\bdwg\b|\bifc\b|statik|beregning/i],
];

// Billeder uden et mere sigende navn lander i Foto og dokumentation; alt andet uden match i Projektmateriale.
export function folderFor(fileName: string, kind?: string | null): DocumentFolderId {
  const name = fileName.replace(/\.[a-z0-9]+$/i, "");
  for (const [folder, pattern] of RULES) if (pattern.test(name)) return folder;
  return kind === "image" ? "12" : "03";
}
