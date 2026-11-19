import Anthropic from "@anthropic-ai/sdk";

let client: Anthropic | undefined;

// Platformens client (ANTHROPIC_INTERNAL_API_KEY), den eneste: alle AI-kald kører på platformens nøgle (services/ai.ts).
// Oprettes først ved brug, så serveren kan starte uden keyen.
// Nøglen gives eksplicit: uden apiKey læser SDK'et ANTHROPIC_API_KEY.
export function anthropic(): Anthropic {
  const apiKey = process.env.ANTHROPIC_INTERNAL_API_KEY;
  if (!apiKey) throw new Error("ANTHROPIC_INTERNAL_API_KEY env var mangler");
  client ??= new Anthropic({ apiKey });
  return client;
}
