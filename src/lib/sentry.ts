import * as Sentry from "@sentry/node";

// Fejlrapportering til Sentry. Importeres øverst i index.ts (lige efter env.js), så init sker før resten af appen indlæses.
// Uden SENTRY_DSN (fx lokalt) initialiseres Sentry ikke, og alle Sentry-kald bliver no-ops.

export const SENTRY_ENABLED = Boolean(process.env.SENTRY_DSN);

if (SENTRY_ENABLED) {
  Sentry.init({
    dsn: process.env.SENTRY_DSN,
    environment: process.env.NODE_ENV || "development",
    // Kun fejl, ingen performance-tracing.
    tracesSampleRate: 0,
    // Sentry samler som standard alt. Her slås det fra: cookies (session, device_token), query-strenge (login- og
    // pending-tokens), bodies (emails, koder, kundedata), headers (Authorization), lokale variabler og databaseværdier.
    // Tilbage er fejlbesked, stack trace og metode/route.
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: { request: false, response: false },
      httpBodies: [],
      urlQueryParams: false,
      graphQL: { document: false, variables: false },
      genAI: { inputs: false, outputs: false },
      mcp: { inputs: false, outputs: false },
      databaseQueryData: false,
      queues: false,
      stackFrameVariables: false,
    },
  });
}

export { Sentry };
