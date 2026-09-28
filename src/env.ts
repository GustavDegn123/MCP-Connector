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

export const SERVER_URL = (process.env.SERVER_URL || "http://localhost:3000").replace(/\/+$/, "");
