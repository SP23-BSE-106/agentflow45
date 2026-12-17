import { NextRequest, NextResponse } from "next/server";
import { readJsonObject } from '@/lib/api/body'
import { getClientIp, rateLimit } from "@/lib/rateLimit";
import { sendEmail } from "@/utils/mailer";
import { logError } from "@/lib/api/errors";
import { MAX_MESSAGE_CHARS, MAX_NAME_CHARS, MAX_SUBJECT_CHARS, isTooLong, lengthError } from "@/lib/inputLimits";

function escapeHtml(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function isValidEmail(email: string) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

export async function POST(request: NextRequest) {
  try {
    const forwardedIp = getClientIp(request);

    const parsedBody = await readJsonObject(request, 65536)
    if (!parsedBody.ok) return parsedBody.response
    const body = parsedBody.body as {
      name?: string;
      email?: string;
      subject?: string;
      message?: string;
    };

    // Non-string fields are a plain 400, not a .trim() crash dressed
    // up as a server failure.
    for (const field of ["name", "email", "subject", "message"] as const) {
      if (body[field] !== undefined && typeof body[field] !== "string") {
        return NextResponse.json({ error: `Invalid ${field}` }, { status: 400 });
      }
    }
    const name = (body.name || "").trim();
    const email = (body.email || "").trim().toLowerCase();
    const subject = (body.subject || "").trim();
    const message = (body.message || "").trim();

    if (!name || name.length < 2) {
      return NextResponse.json({ error: "Missing name" }, { status: 400 });
    }

    // Lane D: CRLF in name/subject is header injection into the mail;
    // email had no length cap.
    if (/[\r\n]/.test(name) || /[\r\n]/.test(subject) || email.length > 254) {
      return NextResponse.json({ error: "Invalid name, email or subject" }, { status: 400 });
    }
    if (!email || !isValidEmail(email)) {
      return NextResponse.json({ error: "Invalid email" }, { status: 400 });
    }

    if (!subject || subject.length < 3) {
      return NextResponse.json({ error: "Missing subject" }, { status: 400 });
    }

    if (!message || message.length < 10) {
      return NextResponse.json({ error: "Message is too short" }, { status: 400 });
    }

    for (const [field, value, max] of [["name", name, MAX_NAME_CHARS], ["subject", subject, MAX_SUBJECT_CHARS], ["message", message, MAX_MESSAGE_CHARS]] as const) {
      if (isTooLong(value, max)) {
        const err = lengthError(field, max);
        return NextResponse.json({ error: err.error }, { status: err.status });
      }
    }

    const rl = await rateLimit(`contact:${forwardedIp}`, { windowMs: 60_000, max: 5 });
    if (!rl.ok) {
      return NextResponse.json(
        { error: "Too many requests", retryAfterMs: rl.retryAfterMs },
        { status: 429 },
      );
    }

    // Where we send inbound contact messages: explicit operator
    // config only. No hardcoded fallback recipient (merge round) —
    // with neither variable set the form fails closed with a plain
    // 503 instead of mailing a stranger's inbox.
    const to = (process.env.CONTACT_TO_EMAIL || process.env.ADMIN_EMAIL || "").trim();

    if (!to || !isValidEmail(to)) {
      console.error("[contact] no recipient configured (CONTACT_TO_EMAIL/ADMIN_EMAIL unset or invalid)");
      return NextResponse.json(
        { error: "The contact form is not set up on this server yet. Please try again later." },
        { status: 503 },
      );
    }

    const text = [
      "You received a new contact form submission.",
      "",
      `From: ${name} <${email}>`,
      `Subject: ${subject}`,
      "",
      message,
    ].join("\n");

    const html = `
      <div style="font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, Helvetica, Arial;">
        <h2 style="margin:0 0 12px 0;">New contact form submission</h2>
        <p style="margin:0 0 8px 0;">From: <b>${escapeHtml(name)}</b> &lt;${escapeHtml(email)}&gt;</p>
        <p style="margin:0 0 16px 0;">Subject: <b>${escapeHtml(subject)}</b></p>
        <pre style="white-space: pre-wrap; font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, 'Liberation Mono', 'Courier New', monospace; background:#f3f4f6; padding:12px; border-radius:8px;">${escapeHtml(message)}</pre>
      </div>
    `;

    // No PII in logs (merge round): recipient/sender/subject are not
    // logged — the mail itself carries them to the operator.
    await sendEmail({
      to,
      subject: `Contact: ${subject}`,
      text,
      html,
    });

    return NextResponse.json({ success: true });
  } catch (e) {
    // The caller only learns the send failed — never why in server terms.
    // The old code echoed the mailer's message, which named the missing
    // SMTP/Mailtrap environment variables.
    logError('contact send', e)
    return NextResponse.json({ error: "Could not send your message right now. Please try again later." }, { status: 500 });
  }
}

