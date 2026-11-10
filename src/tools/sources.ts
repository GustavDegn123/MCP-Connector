// Visningsnavne for tool-grupperne i registry; bruges til kilde-badges i chatten og "[Kilde: …]" i MCP-svar.
// Grupper uden navn her (connections, audit, presentations) er platformens egne værktøjer og vises ikke som kilde.
export const SOURCE_LABELS: Record<string, string> = {
  outlook: "Microsoft 365",
  google: "Google Workspace",
  sql: "SQL Server",
  slack: "Slack",
  economic: "e-conomic",
  dinero: "Dinero",
  eregnskab: "e-Regnskab",
  ordrestyring: "Ordrestyring.dk",
  minuba: "Minuba",
  construction: "Sager og tilbud",
  inbox: "Indbakke-agent",
  web: "Web",
  bbr: "BBR",
  files: "Uploadet fil",
  "cross-system": "Søgning på tværs",
};

export const sourceLabel = (connector: string | undefined): string | undefined => (connector ? SOURCE_LABELS[connector] : undefined);
