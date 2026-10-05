export type MagicLinkType = "login" | "invite";

// Midlertidigt slået fra: Resend kræver et verificeret domæne, før vi kan sende stabilt.
// Admin-flowet returnerer stadig invite-linket, så det kan deles manuelt fra admin-værktøjet.
export async function sendMagicLinkEmail(
  to: string,
  _link: string,
  type: MagicLinkType,
  _orgName?: string,
): Promise<{ sent: boolean; error?: string }> {
  console.warn(`Email-afsendelse er midlertidigt slået fra (${type}) for ${to}.`);
  return { sent: false, error: "Email-afsendelse er midlertidigt slået fra." };
}
