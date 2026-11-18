import { Resend } from "resend";

export type MagicLinkType = "login" | "invite";

// Al mail sendes via Resend. Afsendelsen er slået fra, indtil domænet er verificeret i Resend: sæt EMAIL_SENDING_ENABLED=true
// (sammen med RESEND_API_KEY og RESEND_FROM_EMAIL) for at slå den til. Indtil da returneres sent: false; login-flowet logger
// linket lokalt (aldrig i produktion), og admin-flowet returnerer invite-linket, så det kan deles manuelt.

export const escapeHtml =(text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function content(link: string, type: MagicLinkType, orgName?: string): { subject: string; html: string; text: string } {
  const org = orgName?.trim();
  if (type === "invite") {
    const intro = org ? `Du er inviteret til ${org} på ABSALO.` : "Du er inviteret til ABSALO.";
    return {
      subject: org ? `Invitation til ${org} på ABSALO` : "Invitation til ABSALO",
      text: `${intro}\n\nKlik på linket for at komme ind (gyldigt i 24 timer):\n${link}`,
      html: `<p>${escapeHtml(intro)}</p><p><a href="${escapeHtml(link)}">Kom ind i ABSALO</a></p><p>Linket er gyldigt i 24 timer.</p>`,
    };
  }
  return {
    subject: "Dit login-link til ABSALO",
    text: `Klik på linket for at logge ind (gyldigt i 15 minutter):\n${link}\n\nHar du ikke bedt om at logge ind, kan du se bort fra denne mail.`,
    html: `<p><a href="${escapeHtml(link)}">Log ind i ABSALO</a></p><p>Linket er gyldigt i 15 minutter og kan kun bruges én gang.</p><p>Har du ikke bedt om at logge ind, kan du se bort fra denne mail.</p>`,
  };
}

export interface EmailMessage {
  to: string;
  subject: string;
  html: string;
  text: string;
}

// Generel afsendelse via Resend. label bruges kun i loglinjerne (fx "login", "invite", "alert").
export async function sendEmail(message: EmailMessage, label = "email"): Promise<{ sent: boolean; error?: string }> {
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.RESEND_FROM_EMAIL;
  if (process.env.EMAIL_SENDING_ENABLED !== "true" || !apiKey || !from) {
    console.warn(`Email-afsendelse er midlertidigt slået fra (${label}) for ${message.to}.`);
    return { sent: false, error: "Email-afsendelse er midlertidigt slået fra." };
  }

  const { error } = await new Resend(apiKey).emails.send({ from, ...message });
  if (error) {
    console.error(`Resend kunne ikke sende ${label}-mail til ${message.to}: ${error.message}`);
    return { sent: false, error: "Mailen kunne ikke sendes." };
  }
  return { sent: true };
}

export async function sendMagicLinkEmail(
  to: string,
  link: string,
  type: MagicLinkType,
  orgName?: string,
): Promise<{ sent: boolean; error?: string }> {
  return sendEmail({ to, ...content(link, type, orgName) }, type);
}
