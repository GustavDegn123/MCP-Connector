# outlook-mcp

Minimal MCP-server der eksponerer én tool: `list_messages` mod din personlige Outlook mail via Microsoft Graph.

## 1. App registration i Entra ID

1. Gå til https://entra.microsoft.com → Applications → App registrations → New registration
2. Navn: fx `outlook-mcp-local`
3. Supported account types: **Personal Microsoft accounts only** hvis du bruger en @outlook.com/@hotmail konto, ellers **Accounts in this organizational directory only**
4. Redirect URI: spring over (device code flow bruger den ikke)
5. Efter oprettelse: kopier **Application (client) ID** og **Directory (tenant) ID**
6. Under **Authentication** → aktivér **Allow public client flows** (Yes)
7. Under **API permissions** → Add a permission → Microsoft Graph → **Delegated permissions** → tilføj `Mail.Read` og `offline_access` → Grant admin consent hvis det er en work-konto

## 2. Installer og byg

```bash
npm install
npm run build
```

## 3. Konfigurer Claude Desktop

Rediger `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS) eller `%APPDATA%\Claude\claude_desktop_config.json` (Windows):

```json
{
  "mcpServers": {
    "outlook": {
      "command": "node",
      "args": ["/absolut/sti/til/outlook-mcp/dist/index.js"],
      "env": {
        "OUTLOOK_MCP_CLIENT_ID": "din-client-id-her",
        "OUTLOOK_MCP_TENANT_ID": "consumers"
      }
    }
  }
}
```

`OUTLOOK_MCP_TENANT_ID`:
- `consumers` for personlig @outlook.com/@hotmail
- din tenant-id for work/school
- `common` hvis begge dele skal virke

## 4. Første kørsel

Genstart Claude Desktop. Første gang du kalder `list_messages` skriver serveren en device code besked til stderr — den vises i Claude Desktop's MCP log (`View → Developer → Open MCP Log`). Gå til https://microsoft.com/devicelogin, indtast koden, log ind. Token bliver cached lokalt og genbrugt derefter.
