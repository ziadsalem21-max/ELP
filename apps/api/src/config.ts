import { z } from "zod";

const configuration = z.object({
  DATABASE_URL: z.url(),
  BETTER_AUTH_URL: z.url(),
  BETTER_AUTH_SECRET: z.string().min(32),
  TRUSTED_ORIGINS: z.string().optional(),
  ADMIN_ORIGIN: z.url().optional(),
  ADMIN_EMAIL: z.email().optional(),
  ADMIN_PASSWORD: z.string().min(12).max(128).optional(),
  DEMO_MODE: z.enum(["true", "false"]).default("false"),
  EMAIL_PROVIDER: z.enum(["mailpit", "gmail", "smtp"]).default("mailpit"),
  // "startup": migrate and serve in one process (legacy). "only": run migrations and role setup, then exit
  // (the one-shot migrate service holds the owner credentials). "off": serve only, never run DDL.
  DB_MIGRATE: z.enum(["startup", "only", "off"]).default("startup"),
  DB_APP_PASSWORD: z.string().min(24).optional(),
  DB_WORKER_PASSWORD: z.string().min(24).optional(),
  ZIAD_PRODUCTION: z.enum(["true", "false"]).default("false"),
  SMTP_SECURE: z.enum(["true", "false"]).default("false"),
  SMTP_HOST: z.string().default("mailpit"),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(1025),
  SMTP_FROM: z.email(),
  SMTP_USER: z.string().min(1).optional(),
  SMTP_PASSWORD: z.string().optional(),
  SMTP_DAILY_LIMIT: z.coerce.number().int().positive().max(500).default(300),
  S3_ENDPOINT: z.url(),
  S3_REGION: z.string().default("us-east-1"),
  S3_ACCESS_KEY_ID: z.string().min(1),
  S3_SECRET_ACCESS_KEY: z.string().min(1),
  S3_PRIVATE_BUCKET: z.string().min(3),
  DEMO_MEDIA_PREFIX: z.string().regex(/^[\w-]+(?:\/[\w-]+)*$/).default("demo-hls"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3001),
});

const parsed = configuration.safeParse(
  Object.fromEntries(Object.entries(process.env).filter(([, value]) => value)),
);
if (!parsed.success) {
  throw new Error(`Invalid environment settings: ${parsed.error.issues.map(({ path }) => path.join(".")).join(", ")}`);
}

export const config = parsed.data;
export const trustedOrigins = new Set([
  new URL(config.BETTER_AUTH_URL).origin,
  ...(config.TRUSTED_ORIGINS?.split(",").map((origin) => new URL(origin.trim()).origin) ?? []),
  ...(config.ADMIN_ORIGIN ? [new URL(config.ADMIN_ORIGIN).origin] : []),
]);
export const approvedAdminHost = new URL(config.ADMIN_ORIGIN ?? config.BETTER_AUTH_URL).host;

// Demo provisioning, or the one-time first-teacher bootstrap run by the migrate step only (never the serving API).
if (config.ADMIN_PASSWORD && ((config.DEMO_MODE !== "true" && config.DB_MIGRATE !== "only") || !config.ADMIN_EMAIL)) {
  throw new Error("ADMIN_PASSWORD is only supported for demo provisioning or the one-time migrate-step bootstrap, with ADMIN_EMAIL");
}
if (config.EMAIL_PROVIDER === "gmail" && (!config.SMTP_USER || !config.SMTP_PASSWORD)) {
  throw new Error("Gmail requires SMTP_USER and SMTP_PASSWORD");
}
if (config.DEMO_MODE === "true" && config.EMAIL_PROVIDER !== "mailpit") {
  throw new Error("Demo mode requires Mailpit");
}
if (config.EMAIL_PROVIDER === "smtp" && (!config.SMTP_HOST || config.SMTP_HOST === "mailpit")) {
  throw new Error("SMTP provider requires SMTP_HOST of the mail service");
}
if (config.DB_MIGRATE === "only" && (!config.DB_APP_PASSWORD || !config.DB_WORKER_PASSWORD)) {
  throw new Error("Migration mode requires DB_APP_PASSWORD and DB_WORKER_PASSWORD to create the runtime roles");
}
if (config.ZIAD_PRODUCTION === "true") {
  const problems: string[] = [];
  const https = (value: string | undefined) => !!value && new URL(value).protocol === "https:";
  if (!https(config.BETTER_AUTH_URL)) problems.push("BETTER_AUTH_URL must be https");
  if (!config.ADMIN_ORIGIN || !https(config.ADMIN_ORIGIN)) problems.push("ADMIN_ORIGIN must be an https origin");
  else if (new URL(config.ADMIN_ORIGIN).host === new URL(config.BETTER_AUTH_URL).host) problems.push("ADMIN_ORIGIN must be a different hostname from BETTER_AUTH_URL");
  if (![...trustedOrigins].every((origin) => origin.startsWith("https://"))) problems.push("every trusted origin must be https");
  if (config.DEMO_MODE === "true") problems.push("DEMO_MODE must be false");
  if (config.EMAIL_PROVIDER === "mailpit") problems.push("a real EMAIL_PROVIDER (gmail or smtp) is required");
  if (config.DB_MIGRATE === "startup") problems.push("DB_MIGRATE must be off (migrations run in the migrate service)");
  if (problems.length) throw new Error(`Production mode refused: ${problems.join("; ")}`);
}
