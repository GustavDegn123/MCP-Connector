import { Resend } from "resend";
import "./env.js"; // indlæser .env, så modulet også virker uden resten af serveren
import type { MagicLinkType } from "./magic-link.js";

const BRAND = "Gustav Consulting";
const ACCENT = "#14b8a6";
// Mørkere teal til knappen: hvid tekst på #14b8a6 har for lav kontrast (ca. 2,5:1).
const BUTTON = "#0f766e";

let client: Resend | undefined;

// Oprettes først ved brug, så serveren kan starte uden RESEND_API_KEY (så logges linket kun).
function resend(): Resend | null {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) return null;
  client ??= new Resend(apiKey);
  return client;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// Tabel-layout og inline CSS, så mailen ser ens ud i Outlook, Gmail og Apple Mail. Lys baggrund med vilje.
function renderEmail(link: string, type: MagicLinkType, orgName?: string): { subject: string; html: string; text: string } {
  const isInvite = type === "invite";
  const subject = isInvite ? `Du er inviteret til ${BRAND}` : `Log ind på ${BRAND}`;
  const intro = isInvite
    ? `Du er blevet inviteret til ${orgName ? `${orgName} på ` : ""}${BRAND}. Klik herunder for at komme i gang:`
    : "Klik herunder for at logge ind:";
  const cta = isInvite ? "Accepter invitation" : "Log ind";
  const expiry = isInvite ? "24 timer" : "15 minutter";
  const note = `Linket udløber om ${expiry}. Hvis du ikke har bedt om dette link, kan du ignorere denne email.`;
  const href = escapeHtml(link);

  const html = `<!doctype html>
<html lang="da">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<title>${escapeHtml(subject)}</title>
</head>
<body style="margin:0;padding:0;background-color:#f4f4f5;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#f4f4f5;">
  <tr>
    <td align="center" style="padding:32px 16px;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:480px;background-color:#ffffff;border:1px solid #e4e4e7;border-radius:12px;">
        <tr>
          <td style="padding:32px 32px 8px;font-family:-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
            <div style="font-size:18px;font-weight:700;letter-spacing:-0.02em;color:${ACCENT};">${BRAND}</div>
          </td>
        </tr>
        <tr>
          <td style="padding:16px 32px 8px;font-family:-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:16px;line-height:1.55;color:#18181b;">
            ${escapeHtml(intro)}
          </td>
        </tr>
        <tr>
          <td style="padding:16px 32px 24px;">
            <table role="presentation" cellpadding="0" cellspacing="0" border="0">
              <tr>
                <td style="border-radius:8px;background-color:${BUTTON};">
                  <a href="${href}" target="_blank" style="display:inline-block;padding:12px 28px;font-family:-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:16px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:8px;">${cta}</a>
                </td>
              </tr>
            </table>
          </td>
        </tr>
        <tr>
          <td style="padding:0 32px 24px;font-family:-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:13px;line-height:1.5;color:#71717a;">
            ${escapeHtml(note)}
            <br><br>
            Virker knappen ikke? Kopiér dette link ind i din browser:<br>
            <a href="${href}" style="color:${ACCENT};word-break:break-all;">${href}</a>
          </td>
        </tr>
        <tr>
          <td style="padding:16px 32px;border-top:1px solid #e4e4e7;font-family:-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:12px;color:#a1a1aa;">
            ${BRAND}
          </td>
        </tr>
      </table>
    </td>
  </tr>
</table>
</body>
</html>`;

  // Tekstversion til klienter uden HTML (og færre spam-point).
  const text = `${BRAND}\n\n${intro}\n\n${cta}: ${link}\n\n${note}`;
  return { subject, html, text };
}

export async function sendMagicLinkEmail(
  to: string,
  link: string,
  type: MagicLinkType,
  orgName?: string,
): Promise<{ sent: boolean; error?: string }> {
  const client = resend();
  if (!client) {
    console.warn("RESEND_API_KEY mangler – magic link sendes ikke på email.");
    return { sent: false, error: "Email-afsendelse er ikke konfigureret" };
  }

  const { subject, html, text } = renderEmail(link, type, orgName);
  try {
    const { data, error } = await client.emails.send({
      from: process.env.RESEND_FROM_EMAIL || "onboarding@resend.dev",
      to,
      subject,
      html,
      text,
    });
    if (error) {
      console.error(`Resend fejlede for ${to}:`, error);
      return { sent: false, error: error.message };
    }
    console.log(`Magic link-email (${type}) sendt til ${to}: ${data?.id}`);
    return { sent: true };
  } catch (err) {
    // Linket er stadig oprettet; kalderen viser/logger det som fallback.
    const message = err instanceof Error ? err.message : String(err);
    console.error(`Resend fejlede for ${to}:`, message);
    return { sent: false, error: message };
  }
}
