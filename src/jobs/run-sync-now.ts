// MIDLERTIDIGT: kører Dinero-sync én gang for G&A Consulting. Slettes igen; den automatiske sync kører via scheduler.ts.
// Kør med: npx tsx src/jobs/run-sync-now.ts
import "../lib/env.js";
import { syncDinero } from "./sync-dinero.js";

const GA_CONSULTING_ORG_ID = "79bbfd69-8c11-4d41-a7a2-00a71fed02f3";

const result = await syncDinero(GA_CONSULTING_ORG_ID);
console.log(JSON.stringify(result, null, 2));
process.exit(result.failed.length ? 1 : 0);
