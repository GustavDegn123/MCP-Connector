import { getGraphClient } from "./auth.js";
async function main() {
    console.log("Starter login. Følg instruktionerne herunder...\n");
    const graph = getGraphClient(true); // interactive = true
    const res = await graph
        .api("/me/mailFolders/Inbox/messages")
        .top(1)
        .select("subject,from")
        .get();
    const first = res.value?.[0];
    if (first) {
        console.log(`\nSeneste besked: "${first.subject}" fra ${first.from?.emailAddress?.address}`);
    }
    else {
        console.log("\nIngen beskeder i Inbox, men auth virker.");
    }
    console.log("Token gemt i ~/.outlook-mcp/token-cache.json");
}
main().catch((err) => {
    console.error("Login fejlede:", err);
    process.exit(1);
});
