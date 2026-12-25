import { Resend } from "resend";
import { db, schema } from "@/lib/db";

const { admins } = schema;

let client: Resend | null = null;

function getResendClient(): Resend | null {
  if (client) return client;
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) return null;
  client = new Resend(apiKey);
  return client;
}

/**
 * Emails every registered admin about a security-relevant event (a rate
 * limit actually tripping — see checkRateLimit's alertLabel option).
 *
 * Deliberately separate from lib/resend/index.ts's sendEmail(): that
 * function's EmailTemplateKey union is scoped to the 4 branded
 * customer-facing templates by design (see CLAUDE.md's "customer
 * communication split"). This is an internal ops notification, not a
 * customer touchpoint, so it uses its own plain-text-style email rather
 * than stretching the branded template system to cover a different kind
 * of message.
 *
 * Best-effort: swallows its own errors (logged, not thrown) so a failed
 * alert email can never break the request that triggered it.
 */
export async function alertAdminSuspiciousActivity(context: {
  event: string;
  detail: string;
}): Promise<void> {
  try {
    const resend = getResendClient();
    if (!resend) {
      console.warn("[alert-admin] RESEND_API_KEY not set — alert not sent:", context.event);
      return;
    }

    const recipients = await db.select({ email: admins.email }).from(admins);
    if (recipients.length === 0) {
      console.error("[alert-admin] no admins to email — alert not sent:", context.event);
      return;
    }

    // Resend reports a refused send in `error`; it doesn't throw.
    const { error } = await resend.emails.send({
      from: process.env.RESEND_FROM_ADDRESS ?? "Aarna <hello@shopaarna.in>",
      to: recipients.map((r) => r.email),
      subject: `[Aarna security] ${context.event}`,
      html: `
        <p><strong>${escapeHtml(context.event)}</strong></p>
        <p>${escapeHtml(context.detail)}</p>
        <p style="color:#888;font-size:12px;">Automated security alert from shopaarna.in.</p>
      `,
    });
    if (error) console.error("[alert-admin] alert not sent:", context.event, error);
  } catch (err) {
    console.error("[alert-admin] failed to send alert:", err);
  }
}

/**
 * Emails every registered admin an ordinary business notification (not a
 * security alert — see alertAdminSuspiciousActivity above for those), e.g.
 * "a customer just reached their 4th order". Same plain internal-ops style
 * and same best-effort contract: errors are logged, never thrown, and a
 * missing RESEND_API_KEY just skips the email.
 *
 * `lines` are escaped plain text, one paragraph each; `link` is an optional
 * absolute URL shown as a button-style link under them. `to`, when given,
 * sends to exactly those addresses INSTEAD of every admin (e.g. a message
 * meant for the shop owner only) — the admin list is not read at all then.
 *
 * Returns whether the email was accepted for sending.
 */
export async function emailAdmins(message: {
  subject: string;
  headline: string;
  lines: string[];
  link?: { href: string; label: string };
  to?: string[];
}): Promise<boolean> {
  try {
    const resend = getResendClient();
    if (!resend) {
      console.warn("[alert-admin] RESEND_API_KEY not set — admin email not sent:", message.subject);
      return false;
    }

    const recipientEmails =
      message.to && message.to.length > 0
        ? message.to
        : (await db.select({ email: admins.email }).from(admins)).map((r) => r.email);
    if (recipientEmails.length === 0) {
      console.error("[alert-admin] no admins to email — admin email not sent:", message.subject);
      return false;
    }

    const paragraphs = message.lines.map((l) => `<p>${escapeHtml(l)}</p>`).join("");
    const link = message.link
      ? `<p><a href="${escapeHtml(message.link.href)}">${escapeHtml(message.link.label)}</a></p>`
      : "";

    const { error } = await resend.emails.send({
      from: process.env.RESEND_FROM_ADDRESS ?? "Aarna <hello@shopaarna.in>",
      to: recipientEmails,
      subject: message.subject,
      html: `
        <p><strong>${escapeHtml(message.headline)}</strong></p>
        ${paragraphs}
        ${link}
        <p style="color:#888;font-size:12px;">Automated message from shopaarna.in.</p>
      `,
    });
    if (error) console.error("[alert-admin] admin email not sent:", message.subject, error);
    return !error;
  } catch (err) {
    console.error("[alert-admin] failed to send admin email:", err);
    return false;
  }
}

function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
