import { escapeHtml, sendEmail } from "../lib/email.js";
import { errorMessage } from "../lib/log.js";
import { Sentry } from "../lib/sentry.js";

// Mail til driftsansvarlig, når et planlagt job fejler (scheduler.ts). Modtager: ALERT_EMAIL, ellers gd@junu.io.
// Fejler afsendelsen, logges det og sendes til Sentry; funktionen kaster aldrig.

const DEFAULT_ALERT_EMAIL = "gd@junu.io";

// Højst én mail pr. job pr. time: kvarters-syncen ville ellers sende 4 mails i timen, så længe fejlen varer.
// In-memory er nok med én instans; Sentry får stadig hver fejl.
const THROTTLE_MS = 60 * 60 * 1000;
const lastSent = new Map<string, number>();

export async function notifyJobFailure(jobName: string, error: Error): Promise<void> {
  const now = Date.now();
  const previous = lastSent.get(jobName);
  if (previous !== undefined && now - previous < THROTTLE_MS) return;
  lastSent.set(jobName, now);

  const to = process.env.ALERT_EMAIL || DEFAULT_ALERT_EMAIL;
  const time = new Date(now).toISOString();
  const host = process.env.FLY_MACHINE_ID ? ` (maskine ${process.env.FLY_MACHINE_ID})` : "";

  try {
    const { sent, error: sendError } = await sendEmail(
      {
        to,
        subject: `[ABSALO] Job fejlede: ${jobName}`,
        text: `Jobbet "${jobName}" fejlede${host}.\n\nTidspunkt: ${time}\nFejl: ${error.message}`,
        html:
          `<p>Jobbet <strong>${escapeHtml(jobName)}</strong> fejlede${escapeHtml(host)}.</p>` +
          `<p><strong>Tidspunkt:</strong> ${escapeHtml(time)}<br><strong>Fejl:</strong> ${escapeHtml(error.message)}</p>`,
      },
      "alert",
    );
    if (!sent) throw new Error(sendError ?? "Mailen blev ikke sendt.");
  } catch (err) {
    // Ingen mail: næste fejl må forsøge igen i stedet for at vente på throttlen.
    lastSent.delete(jobName);
    console.error(`${new Date().toISOString()} [Alert] Fejlmail for ${jobName} kunne ikke sendes: ${errorMessage(err)}`);
    Sentry.captureException(err, { extra: { job: jobName, context: "notifyJobFailure" } });
  }
}
