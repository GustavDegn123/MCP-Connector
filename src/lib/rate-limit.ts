import type { Express, Request } from "express";
import { rateLimit } from "express-rate-limit";

// Rate limits pr. IP med express-rate-limit's in-memory store (nok med én Fly-maskine; tællerne nulstilles ved genstart).
// Svaret har både error (API-routerne) og message (login-siderne), så begge slags klienter viser den danske besked.

const WINDOW_MS = 60 * 1000;
const MESSAGE = "For mange forespørgsler. Prøv igen om lidt.";

const CHAT_PATHS = ["/api/chat", "/api/chat/confirm"];
const IMPORT_PREFIX = "/api/import";

function limiter(limit: number, skip?: (req: Request) => boolean) {
  return rateLimit({
    windowMs: WINDOW_MS,
    limit,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    statusCode: 429,
    message: { error: MESSAGE, message: MESSAGE },
    skip,
  });
}

// Stien uden query, uanset hvor middlewaren er monteret.
const fullPath = (req: Request) => req.originalUrl.split("?")[0]!;

// Skal monteres før routerne. /api/chat og /api/chat/confirm deler én kvote.
export function applyRateLimits(app: Express): void {
  app.use("/auth", limiter(10));
  app.all(CHAT_PATHS, limiter(30));
  app.use(IMPORT_PREFIX, limiter(5));
  // Alt andet under /api/; chat og import har deres egne grænser ovenfor.
  app.use(
    "/api",
    limiter(60, (req) => {
      const path = fullPath(req);
      return CHAT_PATHS.includes(path) || path === IMPORT_PREFIX || path.startsWith(`${IMPORT_PREFIX}/`);
    }),
  );
}
