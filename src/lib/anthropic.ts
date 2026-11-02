import Anthropic from "@anthropic-ai/sdk";

let client: Anthropic | undefined;

// Platformens client (ANTHROPIC_API_KEY). Oprettes først ved brug, så serveren kan starte uden keyen.
export function anthropic(): Anthropic {
  if (!process.env.ANTHROPIC_API_KEY) throw new Error("ANTHROPIC_API_KEY env var mangler");
  client ??= new Anthropic();
  return client;
}
