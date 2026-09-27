import { PublicClientApplication, LogLevel } from "@azure/msal-node";
import { Client } from "@microsoft/microsoft-graph-client";
import "isomorphic-fetch";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
const CLIENT_ID = process.env.OUTLOOK_MCP_CLIENT_ID;
const TENANT_ID = process.env.OUTLOOK_MCP_TENANT_ID ?? "consumers";
if (!CLIENT_ID) {
    throw new Error("OUTLOOK_MCP_CLIENT_ID env var mangler");
}
const CACHE_FILE = join(homedir(), ".outlook-mcp", "token-cache.json");
const SCOPES = ["Mail.Read", "Mail.Send", "offline_access"];
async function readCache() {
    try {
        return await readFile(CACHE_FILE, "utf-8");
    }
    catch {
        return "";
    }
}
async function writeCache(data) {
    await mkdir(dirname(CACHE_FILE), { recursive: true });
    await writeFile(CACHE_FILE, data, { mode: 0o600 });
}
const pca = new PublicClientApplication({
    auth: {
        clientId: CLIENT_ID,
        authority: `https://login.microsoftonline.com/${TENANT_ID}`,
    },
    cache: {
        cachePlugin: {
            beforeCacheAccess: async (ctx) => {
                const data = await readCache();
                if (data)
                    ctx.tokenCache.deserialize(data);
            },
            afterCacheAccess: async (ctx) => {
                if (ctx.cacheHasChanged) {
                    await writeCache(ctx.tokenCache.serialize());
                }
            },
        },
    },
    system: {
        loggerOptions: {
            loggerCallback: () => { },
            logLevel: LogLevel.Warning,
        },
    },
});
async function acquireToken(interactive) {
    const accounts = await pca.getTokenCache().getAllAccounts();
    if (accounts.length > 0) {
        try {
            const result = await pca.acquireTokenSilent({
                account: accounts[0],
                scopes: SCOPES,
            });
            if (result?.accessToken)
                return result.accessToken;
        }
        catch {
            // Falder igennem til interactive hvis muligt
        }
    }
    if (!interactive) {
        throw new Error("Ingen gyldig token i cache. Kør `node dist/login.js` en gang for at logge ind.");
    }
    const result = await pca.acquireTokenByDeviceCode({
        scopes: SCOPES,
        deviceCodeCallback: (info) => {
            process.stderr.write(`\n${info.message}\n`);
        },
    });
    if (!result?.accessToken)
        throw new Error("Fik ingen access token");
    return result.accessToken;
}
export function getGraphClient(interactive = false) {
    return Client.init({
        authProvider: async (done) => {
            try {
                const token = await acquireToken(interactive);
                done(null, token);
            }
            catch (err) {
                done(err, null);
            }
        },
    });
}
