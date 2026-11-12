import Anthropic from "@anthropic-ai/sdk";

let client: Anthropic | undefined;

// Platformens client (ANTHROPIC_INTERNAL_API_KEY). Oprettes først ved brug, så serveren kan starte uden keyen.
// Nøglen gives eksplicit: uden apiKey læser SDK'et ANTHROPIC_API_KEY.
export function anthropic(): Anthropic {
  const apiKey = process.env.ANTHROPIC_INTERNAL_API_KEY;
  if (!apiKey) throw new Error("ANTHROPIC_INTERNAL_API_KEY env var mangler");
  client ??= new Anthropic({ apiKey });
  return client;
}

// En organisations egen nøgle (organizations.ai_config.apiKey). Ny klient pr. opslag; services/ai.ts cacher den et minut.
export function anthropicForKey(apiKey: string): Anthropic {
  return new Anthropic({ apiKey });
}
