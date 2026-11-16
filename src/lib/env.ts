// Lokalt læses .env; på Fly.io kommer variablerne fra secrets.
try {
  process.loadEnvFile();
} catch {
  // Ingen .env-fil – det er fint i produktion.
}

export function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} env var mangler`);
  return value;
}

// Serverens offentlige base-URL til MCP (issuer, /mcp), OAuth-redirects hos providerne, PDF'er og præsentationer:
// SERVER_URL, ellers APP_URL. Uden nogen af dem: appens fly.dev-adresse i produktion (Fly sætter FLY_APP_NAME), ellers localhost.
// Ændres den, skal redirect-URI'erne hos Microsoft, Google, Slack og e-conomic og MCP-connectoren i Claude ændres med.
function baseUrl(): string {
  const configured = process.env.SERVER_URL || process.env.APP_URL;
  if (configured) return configured;
  if (process.env.FLY_APP_NAME) return `https://${process.env.FLY_APP_NAME}.fly.dev`;
  if (process.env.NODE_ENV === "production") return "https://gustav-consulting-mcp.fly.dev";
  return "http://localhost:3000";
}

export const SERVER_URL = baseUrl().replace(/\/+$/, "");

// Web-appens adresse, som brugerne åbner (fx https://app.absalo.dk): login- og invite-links peger hertil, så session- og
// device-cookien sættes på samme host, som brugeren senere besøger. Cookies er host-specifikke; et link til fly.dev-adressen
// ville sætte dem dér, og brugeren ville være logget ud på app-domænet. Uden APP_URL: SERVER_URL.
export const APP_URL = (process.env.APP_URL || SERVER_URL).replace(/\/+$/, "");
