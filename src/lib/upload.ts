import { basename } from "node:path";
import type { Request, RequestHandler, Response } from "express";

// Fælles for fil-uploads (chat-upload.ts og import.ts).

// Multer læser filnavne som latin1; browsere sender UTF-8, så æøå skal genoprettes. Kan navnet ikke læses som UTF-8, bruges det, som det kom.
export function originalName(file: Express.Multer.File): string {
  const name = Buffer.from(file.originalname, "latin1").toString("utf8");
  return basename(name.includes("�") ? file.originalname : name);
}

// Kører en multer-middleware som et promise, så fejl (for stor fil, forkert type) kan håndteres i routen.
export function runUpload(middleware: RequestHandler, req: Request, res: Response): Promise<void> {
  return new Promise((resolve, reject) => middleware(req, res, (err: unknown) => (err ? reject(err) : resolve())));
}
