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

// Den offentlige base-URL, som links (PDF'er, præsentationer, OAuth, forbindelser) bygges ud fra: APP_URL, ellers SERVER_URL.
// Uden nogen af dem: appens fly.dev-adresse i produktion (Fly sætter FLY_APP_NAME), ellers localhost.
function baseUrl(): string {
  const configured = process.env.APP_URL || process.env.SERVER_URL;
  if (configured) return configured;
  if (process.env.FLY_APP_NAME) return `https://${process.env.FLY_APP_NAME}.fly.dev`;
  if (process.env.NODE_ENV === "production") return "https://gustav-consulting-mcp.fly.dev";
  return "http://localhost:3000";
}

export const SERVER_URL = baseUrl().replace(/\/+$/, "");
