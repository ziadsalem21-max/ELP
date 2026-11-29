import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import nodemailer from "nodemailer";
import type { PoolClient } from "pg";
import { config } from "./config.js";
import { db, transaction } from "./database.js";

const smtp = nodemailer.createTransport({
  host: config.EMAIL_PROVIDER === "gmail" ? "smtp.gmail.com" : config.SMTP_HOST,
  port: config.EMAIL_PROVIDER === "gmail" ? 465 : config.SMTP_PORT,
  // "smtp" is any provider (SES, Brevo, Mailgun ...): implicit TLS when SMTP_SECURE=true (port 465), otherwise
  // STARTTLS is required before credentials are sent.
  secure: config.EMAIL_PROVIDER === "gmail" || (config.EMAIL_PROVIDER === "smtp" && config.SMTP_SECURE === "true"),
  requireTLS: config.EMAIL_PROVIDER === "smtp" && config.SMTP_SECURE !== "true",
  auth: config.EMAIL_PROVIDER !== "mailpit" && config.SMTP_USER && config.SMTP_PASSWORD
    ? { user: config.SMTP_USER, pass: config.SMTP_PASSWORD }
    : undefined,
  connectionTimeout: 8000,
  greetingTimeout: 8000,
  socketTimeout: 12000,
  disableFileAccess: true,
  disableUrlAccess: true,
});

const otpKey = createHash("sha256").update("ziad-otp-outbox\0").update(config.BETTER_AUTH_SECRET).digest();

function encrypt(text: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", otpKey, iv, { authTagLength: 16 });
  const ciphertext = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64");
}

function decrypt(text: string) {
  const payload = Buffer.from(text, "base64");
  const decipher = createDecipheriv("aes-256-gcm", otpKey, payload.subarray(0, 12), { authTagLength: 16 });
  decipher.setAuthTag(payload.subarray(12, 28));
  return Buffer.concat([decipher.update(payload.subarray(28)), decipher.final()]).toString("utf8");
}

export async function enqueueOtp(data: { email: string; otp: string; type: string }) {
  const reset = data.type === "forget-password";
  const subject = reset ? "Reset your password | استعادة كلمة المرور" : "Verify your email | أكّد بريدك الإلكتروني";
  const body = encrypt(`Verification code: ${data.otp}\nرمز التحقق: ${data.otp}\n\nThis code expires in five minutes.\nتنتهي صلاحية هذا الرمز بعد خمس دقائق.`);
  await transaction(async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 145212))", [data.email]);
    await tx.query(
      `UPDATE notification_outbox SET state='expired', body=''
       WHERE recipient=$1 AND subject=$2 AND protected_body AND state='pending'`,
      [data.email, subject],
    );
    await tx.query(
      `INSERT INTO notification_outbox (id, recipient, subject, body, protected_body, priority, expires_at)
       VALUES ($1, $2, $3, $4, true, 0, clock_timestamp() + interval '4 minutes 55 seconds')`,
      [randomUUID(), data.email, subject, body],
    );
  });
}

export async function enqueueMessage(
  tx: PoolClient,
  message: { key: string; recipient: string; subject: string; body: string },
) {
  await tx.query(
    `INSERT INTO notification_outbox (id, dedupe_key, recipient, subject, body, priority)
     VALUES ($1, $2, $3, $4, $5, 1) ON CONFLICT (dedupe_key) DO NOTHING`,
    [randomUUID(), message.key, message.recipient, message.subject, message.body],
  );
}

type MailJob = {
  id: string;
  recipient: string;
  subject: string;
  body: string;
  protected_body: boolean;
  attempts: number;
  lease_id: string;
};

async function nextJob() {
  return transaction(async (tx) => {
    await tx.query(
      `UPDATE notification_outbox SET state='expired', body='', lease_id=NULL, lease_until=NULL
       WHERE expires_at <= clock_timestamp()
         AND (state='pending' OR (state='sending' AND lease_until <= clock_timestamp()))`,
    );
    await tx.query(
      `UPDATE notification_outbox SET state='failed', body='', last_error='delivery_unknown'
       WHERE state='sending' AND attempts >= 5 AND lease_until <= clock_timestamp()`,
    );
    const chosen = await tx.query<{ id: string }>(
      `SELECT id FROM notification_outbox
       WHERE attempts < 5 AND (expires_at IS NULL OR expires_at > clock_timestamp() + interval '15 seconds')
         AND ((state='pending' AND run_after <= clock_timestamp())
           OR (state='sending' AND lease_until <= clock_timestamp()))
       ORDER BY priority, run_after LIMIT 1 FOR UPDATE SKIP LOCKED`,
    );
    if (!chosen.rowCount) return null;
    if (config.EMAIL_PROVIDER === "gmail") {
      await tx.query("SELECT pg_advisory_xact_lock(145211)");
      await tx.query("DELETE FROM smtp_attempt WHERE started_at < clock_timestamp() - interval '24 hours'");
      const { rows } = await tx.query<{ total: number }>("SELECT count(*)::integer AS total FROM smtp_attempt");
      if (rows[0].total >= config.SMTP_DAILY_LIMIT) return null;
      await tx.query("INSERT INTO smtp_attempt (id) VALUES ($1)", [randomUUID()]);
    }
    const { rows } = await tx.query<MailJob>(
      `UPDATE notification_outbox
       SET state='sending', attempts=attempts+1, lease_id=$1, lease_until=clock_timestamp()+interval '60 seconds'
       WHERE id=$2 RETURNING id, recipient, subject, body, protected_body, attempts, lease_id`,
      [randomUUID(), chosen.rows[0].id],
    );
    return rows[0];
  });
}

async function dispatch() {
  const job = await nextJob();
  if (!job) return;
  try {
    await smtp.sendMail({
      from: config.SMTP_FROM,
      to: job.recipient,
      subject: job.subject,
      text: job.protected_body ? decrypt(job.body) : job.body,
      messageId: `<${job.id}@${config.SMTP_FROM.split("@")[1]}>`,
    });
    await db.query(
      `UPDATE notification_outbox SET state='sent', body='', lease_id=NULL, lease_until=NULL
       WHERE id=$1 AND lease_id=$2`,
      [job.id, job.lease_id],
    );
  } catch (error) {
    const code = (error as { responseCode?: number }).responseCode;
    const terminal = job.attempts >= 5 || (typeof code === "number" && code >= 500);
    await db.query(
      `UPDATE notification_outbox
       SET state=$3, run_after=clock_timestamp()+make_interval(secs => $4),
           lease_id=NULL, lease_until=NULL, last_error=$5, body=CASE WHEN $3='failed' THEN '' ELSE body END
       WHERE id=$1 AND lease_id=$2`,
      [job.id, job.lease_id, terminal ? "failed" : "pending", 2 ** job.attempts * 3, code ? `smtp_${code}` : "delivery_unknown"],
    );
  }
}

export function startMailWorker() {
  let running = false;
  return setInterval(() => {
    if (running) return;
    running = true;
    dispatch().catch(() => console.error("mail_outbox_iteration_failed")).finally(() => { running = false; });
  }, 1200);
}
