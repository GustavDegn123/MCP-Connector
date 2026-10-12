// Fælles visning af systemer: navn og ikon som i integrationsoversigten (indstillinger → Forbindelser).
// Nøglerne er de samme som tool-grupperne på serveren (kilde-badges) og de personlige connectors (onboarding).
const CONNECTOR_META = {
  outlook: { name: "Microsoft 365", icon: "M", services: "Outlook-mail, kalender, OneDrive, kontakter og opgaver", connectUrl: "/auth/microsoft/connect" },
  google: { name: "Google Workspace", icon: "G", services: "Gmail, kalender, Drive, kontakter og opgaver", connectUrl: "/auth/google/login" },
  slack: { name: "Slack", icon: "#", services: "Kanaler, søgning og beskeder", connectUrl: "/auth/slack/login" },
  github: { name: "GitHub", icon: "GH", services: "Repositories, issues, pull requests og kodesøgning", connectUrl: "/auth/github/login" },
  economic: { name: "e-conomic", icon: "e", services: "Kunder, fakturaer og varer", connectUrl: "/auth/economic/login" },
  dinero: { name: "Dinero", icon: "D", services: "Fakturaer, kontakter, produkter og saldobalance", connectUrl: "/auth/dinero/login" },
  resights: { name: "Resights", icon: "R", services: "Ejendomme, ejere, handler, tinglysning og CVR", connectUrl: "/auth/resights/login" },
  sql: { name: "SQL Server", icon: "DB" },
  web: { name: "Web", icon: "W" },
  iot: { name: "Sensordata", icon: "S" },
  files: { name: "Uploadet fil", icon: "F" },
  "cross-system": { name: "Søgning på tværs", icon: "+" },
};

// Kun links, der er sikre at åbne fra et svar: https og mailto.
function safeActionUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "mailto:" ? url.href : null;
  } catch {
    return null;
  }
}
