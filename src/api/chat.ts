import { Router } from "express";
import { chatRoutesRouter } from "./chat-routes.js";
import { conversationsRouter } from "./chat-conversations.js";
import { uploadRouter } from "./chat-upload.js";

// Chatten er delt i chat-routes.ts (beskeder og bekræftelser), chat-tools.ts (CONFIRM_TOOLS og tool-loopet),
// chat-upload.ts (filer) og chat-conversations.ts (samtalehistorik). index.ts bruger chatRouter herfra.
export const chatRouter = Router();
chatRouter.use(uploadRouter, chatRoutesRouter, conversationsRouter);
