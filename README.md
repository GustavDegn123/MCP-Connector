# G&A

AI-platform for håndværkere og byggefirmaer — fra tilbud til faktura.

G&A er en multi-tenant webplatform og MCP-server. Brugerne forbinder deres egne systemer (mail, kalender, filer, regnskab), og en AI-assistent hjælper med tilbudsgivning, sagsstyring, tidsregistrering, materialebestilling og fakturering. Den samme værktøjskatalog bruges både af den indbyggede chat og af MCP-klienter som Claude.ai og Claude Desktop.

## Funktioner

- **Chat** med streaming, tool use, samtalehistorik, bekræftelse af skrivende handlinger og artefakt-panel (præsentationer)
- **MCP-server** på `/mcp` (stateless Streamable HTTP) med OAuth 2.1-login, så Claude.ai/Desktop kan bruge de samme tools
- **Multi-tenant**: organisationer, roller (`platform_admin`, `org_admin`, `user`), org-specifik systemprompt, AI-konfiguration (model, max tokens, egen API-nøgle) og tema
- **Moduler** i web-appen: Chat, Sager (oversigt og detaljer med tilbud, faktiske tal og fakturaer), Handlinger, Rapporter (nøgletal for sager), Præsentationer, Dokumenter (søgning på tværs), Indstillinger/Admin (inkl. sync-status)
- **Audit-log** over skrivende handlinger
- **Indbakke-agent** (tilbuds-agentens første trin): scanner Outlook-indbakker, klassificerer mails (lead, svar på tilbud, faktura, andet) og udtrækker detaljer fra kundehenvendelser; vises i chatten med `list_inbox_leads`; agent-oversigten på chattens startskærm (`GET /api/agents/overview`, `get_agent_overview`) samler ventende henvendelser, tilbud, opfølgninger, kundesvar og økonomi

## Connectors

| Connector | Indhold | Forbindelse |
|---|---|---|
| `microsoft/` | Outlook-mail, kalender, OneDrive, SharePoint, Teams, kontakter, To Do | OAuth (Entra ID) |
| `google/` | Gmail, Calendar, Drive, Contacts, Tasks | OAuth |
| `economic/` | Kunder, fakturaer, varer, rykkere, kundeprofil | OAuth (e-conomic app) |
| `dinero/` | Fakturaer, kontakter, produkter, saldobalance | API-nøgle fra brugerens Dinero |
| `slack/` | Kanaler, søgning, beskeder | OAuth |
| `sql/` | Kundens egen SQL Server (personlig eller delt i org) | Krypteret forbindelsesstreng |
| `web/` | Læs websider og links | – |
| `files/` | Analyse af uploadede filer (CSV, Excel, JSON, tekst) | – |
| `cross-system/` | `search_everywhere`, søgning på tværs af systemerne | – |
| `presentations/` | Genererer .pptx (`generate_presentation`) | – |
| `connections/` | Forbindelsesstatus og forbindelseslinks fra MCP | – |
| `audit/` | Opslag i audit-loggen | – |

Hver connector følger mønstret `auth.ts` (forbindelse/tokens) + `tools.ts` (tool-definitioner med zod-schema). Alle tools samles i [src/tools/registry.ts](src/tools/registry.ts), som filtrerer dem pr. organisation (`enabled_personal_connectors`).

## Struktur

```
src/
├── index.ts        Express-app: middleware, static, /health og routere
├── api/            HTTP-routere (chat, mcp, projects, quotes, import, sync, settings, admin, org, account, artifacts, presentations, audit, search, connections, pages)
├── auth/           OAuth-server til MCP, sessions, magic link, e-mail-OTP, forbindelseslinks
├── tools/          Tool-registry, audit, artefakter, hurtighandlinger, forslag
├── connectors/     Integrationer (se tabellen ovenfor)
├── db/             Supabase-adgang pr. domæne
└── lib/            env, kryptering, e-mail, formatering
public/             Login, onboarding, chat og indstillinger (HTML + vanilla JS/CSS; chat-*.js og settings-*.js er ES-moduler)
supabase/           SQL-migrationer
scripts/            Vedligeholdelsesscripts (fx re-encrypt-config.ts)
```

## Kom i gang lokalt

```bash
npm install
cp .env.example .env   # udfyld værdierne
npm run dev            # tsx watch src/index.ts (genstarter ved ændringer) på http://localhost:3000
```

`npm run build` kompilerer til `dist/` (uden tests), og `npm start` kører den kompilerede kode. `npx tsc --noEmit` typechecker, og `npm test` kører testene i `src/__tests__/` (vitest, mod en in-memory Supabase, så de kræver ingen database eller secrets). CI kører typecheck og tests før hvert deploy.

Miljøvariablerne er beskrevet i [.env.example](.env.example): Supabase, Anthropic, sessionshemmelighed, krypteringsnøgle og OAuth-klienter til Microsoft, Google, Slack, e-conomic og Dinero samt Resend til e-mail.

## Database

Supabase (Postgres). Migrationerne i `supabase/` køres manuelt i Supabase SQL-editoren. Bemærk: migrationerne 001–010 er ikke længere i repoet, så en ny database kan ikke bygges alene herfra.

## Indbakke-agent

`POST /api/agents/scan-inbox` (headeren `X-Sync-Key: <SYNC_SECRET>`) scanner indbakken hos alle aktive brugere med en Outlook-forbindelse i organisationer, der har Outlook slået til. Nye mails klassificeres med Claude og gemmes i `public.inbox_items`, og leads får deres detaljer udtrukket i `parsed_data`. Hver scanning logges i `sync.sync_jobs` (connector `outlook`, entity `inbox-scan`), og den næste scanning henter mails modtaget efter den seneste gennemførte. Logikken ligger i [src/jobs/inbox-scan.ts](src/jobs/inbox-scan.ts). `GET /api/agents/inbox-items?classification=lead&processed=false` returnerer den indloggede brugers organisations elementer.

Endpointet trigges udefra med et cron-job, som skal sættes op på cron-job.org (TODO):

| | |
|---|---|
| URL | `https://gustav-consulting-mcp.fly.dev/api/agents/scan-inbox` |
| Metode | `POST` |
| Header | `X-Sync-Key: <SYNC_SECRET>` |
| Interval | Hvert 15. minut |

## Deploy

Hvert push til `main` deployer til Fly.io (app `gustav-consulting-mcp`, region `ams`) via [.github/workflows/fly-deploy.yml](.github/workflows/fly-deploy.yml). Dockerfilen bygger TypeScript i et build-step og kører `node dist/index.js` på port 3000. Health check: `GET /health`.
