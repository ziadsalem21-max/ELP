import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs, parseEnv } from "node:util";

const root = fileURLToPath(new URL("../", import.meta.url));
const options = parseArgs({ options: {
  engine: { type: "string", default: "docker" },
  "infra-only": { type: "boolean" },
  smoke: { type: "boolean" },
  attack: { type: "boolean" },
  keep: { type: "boolean" },
  "web-port": { type: "string" },
  "mail-port": { type: "string" },
  "external-storage": { type: "boolean" },
  project: { type: "string", default: "ziad" },
} }).values;
const engine = options.engine;
if (!["docker", "podman"].includes(engine)) throw new Error("Use --engine docker or --engine podman.");
if ((options.smoke || options.attack) && options["infra-only"]) throw new Error("Smoke and attack runs require the complete local stack.");
if (options.smoke && options.attack) throw new Error("Run --smoke and --attack separately.");
if (options.keep && !options.attack) throw new Error("--keep only applies to --attack (it leaves the isolated stack running for investigation).");
const isolated = Boolean(options.smoke || options.attack);
if (options["external-storage"] && (options["infra-only"] || isolated)) {
  throw new Error("External storage needs an existing .env and applies to the main application.");
}
const scratch = resolve(root, ".artifacts");
const project = isolated ? `ziad-${options.attack ? "attack" : "smoke"}-${randomBytes(4).toString("hex")}` : options.project;
if (!/^[a-z0-9][a-z0-9_-]{0,47}$/.test(project)) throw new Error("Use a short lowercase Compose project name.");
const envFile = isolated ? resolve(scratch, `${project}.env`) : resolve(root, ".env");
const command = ["compose", "--project-directory", root, "-p", project, "--env-file", envFile];
if (options["external-storage"]) command.push("-f", "compose.yml", "-f", "compose.external-storage.yml");
const compose = options["infra-only"] ? command : [...command, "--profile", "app"];
const nonce = (bytes = 24) => randomBytes(bytes).toString("hex");

function port(value, fallback) {
  const candidate = value ?? fallback;
  if (!/^\d+$/.test(String(candidate)) || Number(candidate) < 1024 || Number(candidate) > 65535) {
    throw new Error("Local ports must be integers between 1024 and 65535.");
  }
  return String(candidate);
}

function run(binary, args, { capture = false, env = process.env } = {}) {
  const result = spawnSync(binary, args, {
    cwd: root, env, encoding: "utf8", stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${binary} ${args[0]} failed with exit code ${result.status}.`);
  return result.stdout?.trim();
}

// Least-privilege database roles (ziad_app, ziad_worker) need their own random passwords. Installs created before
// this existed get them appended once; the one-shot migrate step then creates/refreshes the roles in place.
function ensureRoleSecrets() {
  const present = parseEnv(readFileSync(envFile, "utf8"));
  const missing = ["DB_APP_PASSWORD", "DB_WORKER_PASSWORD"].filter((key) => !present[key]);
  if (!missing.length) return;
  const text = readFileSync(envFile, "utf8");
  const lines = missing.map((key) => `${key}=${nonce(24)}`);
  appendFileSync(envFile, [text.endsWith(String.fromCharCode(10)) ? "" : String.fromCharCode(10), lines.join(String.fromCharCode(10)), String.fromCharCode(10)].join(""));
  console.log(`Added ${missing.join(", ")} to ${envFile} (database least-privilege roles).`);
}

function prepareEnv() {
  if (existsSync(envFile)) {
    if (options["web-port"] || options["mail-port"]) {
      throw new Error("Edit the port settings in the existing .env and rerun without port flags.");
    }
    ensureRoleSecrets();
    return;
  }
  const existing = spawnSync(engine, ["volume", "inspect", `${project}_pgdata`], { cwd: root, stdio: "ignore" });
  if (existing.status === 0) {
    throw new Error(`Project ${project} already owns database storage. Restore its matching .env or select --project and unused ports for a new copy.`);
  }
  const webPort = port(options["web-port"], options.attack ? 18188 : options.smoke ? 18088 : 8088);
  const mailPort = port(options["mail-port"], options.attack ? 18125 : options.smoke ? 18025 : 8025);
  if (webPort === mailPort) throw new Error("The web and Mailpit ports must be different.");
  if (isolated) mkdirSync(scratch, { recursive: true, mode: 0o700 });
  const settings = {
    ZIAD_PORT: webPort, ZIAD_MAIL_PORT: mailPort, POSTGRES_PASSWORD: nonce(),
    BETTER_AUTH_SECRET: nonce(32), ADMIN_EMAIL: "teacher@ziad.test", ADMIN_PASSWORD: nonce(20),
    S3_ACCESS_KEY_ID: nonce(12), S3_SECRET_ACCESS_KEY: nonce(),
    DB_APP_PASSWORD: nonce(24), DB_WORKER_PASSWORD: nonce(24),
  };
  writeFileSync(envFile, Object.entries(settings).map(([key, value]) => `${key}=${value}\n`).join(""), {
    flag: "wx", mode: 0o600,
  });
}

async function healthy(url) {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const response = await fetch(url, { signal: AbortSignal.timeout(3000) }).catch(() => null);
    if (response?.ok) return;
    await delay(500);
  }
  throw new Error(`Local readiness check timed out at ${url}.`);
}

async function provisionStudent(origin, mailOrigin, student) {
  const request = (path, body) => fetch(`${origin}/api/auth/${path}`, {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
  });
  const credentials = { email: student.email, password: student.password };
  const signIn = await request("sign-in/email", credentials);
  if (signIn.ok) return;
  // The account exists, is verified and already has its two browsers: the device limit is doing its job.
  if (signIn.status === 403 && (await signIn.clone().json().catch(() => null))?.error?.code === "device_limit") return;
  const list = async () => {
    const listing = await fetch(`${mailOrigin}/api/v1/messages`, { signal: AbortSignal.timeout(5000) });
    if (!listing.ok) throw new Error("Could not read the local inbox.");
    const { messages } = await listing.json();
    return messages ?? [];
  };
  const seen = new Set((await list()).map(({ ID }) => ID));
  // A prior start may have created the account and stopped before verification.
  const send = signIn.status === 403
    ? await request("email-otp/send-verification-otp", { email: student.email, type: "email-verification" })
    : await request("sign-up/email", { ...credentials, name: "Demo Student" });
  if (!send.ok) throw new Error("Could not prepare the synthetic student's verification.");
  for (let attempt = 0; attempt < 25; attempt += 1) {
    const match = (await list()).find((message) => !seen.has(message.ID) &&
      message.Subject.startsWith("Verify your email") && message.To.some((address) => address.Address === student.email));
    if (match) {
      seen.add(match.ID);
      const response = await fetch(`${mailOrigin}/api/v1/message/${match.ID}`, { signal: AbortSignal.timeout(5000) });
      const message = response.ok ? await response.json() : null;
      const code = message?.Text?.match(/Verification code:\s*(\d{6})\b/)?.[1];
      if (code && (await request("email-otp/verify-email", { email: student.email, otp: code })).ok &&
          (await request("sign-in/email", credentials)).ok) return;
    }
    await delay(800);
  }
  throw new Error("Demo student could not be verified. Check the local Mailpit inbox and auth logs.");
}

async function writeAccess(origin, mailOrigin, settings) {
  const folder = resolve(root, ".local");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const access = resolve(folder, "DEMO-ACCESS.md");
  const studentFile = resolve(folder, "demo-student.json");
  if (!existsSync(studentFile)) {
    writeFileSync(studentFile, JSON.stringify({ email: `demo-${nonce(5)}@ziad.test`, password: nonce(18) }), {
      flag: "wx", mode: 0o600,
    });
  }
  const student = JSON.parse(readFileSync(studentFile, "utf8"));
  await provisionStudent(origin, mailOrigin, student);
  const lines = [
    "# Local ZIAD Demo Access", "",
    "These credentials belong to this local workspace. Your colleague can generate a fresh set by running the launcher in their copy.", "",
    `- English student site: ${origin}/en`,
    `- Arabic student site: ${origin}/ar`,
    `- Teacher console: ${origin}/en/teacher`,
    `- Local inbox: ${mailOrigin}`, "",
    "## Teacher", "",
    `- Email: ${settings.ADMIN_EMAIL || "teacher@ziad.test"}`,
    `- Initial password: ${settings.ADMIN_PASSWORD}`,
    "- At first sign-in, enroll the authenticator and enter its current code. Keep the authenticator entry in your own app.", "",
    "## Student", "",
    `- Email: ${student.email}`,
    `- Password: ${student.password}`,
    "- This synthetic account is verified. To test registration yourself, create a different @ziad.test address and retrieve its code from the local inbox.",
    "- Select First Secondary Year and submit a demonstration payment. Keep the teacher signed in in a separate browser profile.", "",
    "See docs/colleague-test-guide.md for the complete walkthrough.", "",
  ];
  writeFileSync(access, lines.join("\n"), { mode: 0o600 });
  console.log(`Local demo access: ${access}`);
}

async function main() {
  if (options["external-storage"] && !existsSync(envFile)) {
    throw new Error("Prepare .env and an independent S3 bucket before starting external storage.");
  }
  prepareEnv();
  const settings = parseEnv(readFileSync(envFile, "utf8"));
  for (const key of ["POSTGRES_PASSWORD", "BETTER_AUTH_SECRET", "ADMIN_PASSWORD", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY", "DB_APP_PASSWORD", "DB_WORKER_PASSWORD"]) {
    if (!settings[key]) throw new Error(`Missing local setting ${key} in ${envFile}.`);
  }
  if (options["external-storage"] && !settings.S3_ENDPOINT) throw new Error("Set the external S3_ENDPOINT in .env.");
  const origin = `http://localhost:${port(settings.ZIAD_PORT, 8088)}`;
  const mailOrigin = `http://localhost:${port(settings.ZIAD_MAIL_PORT, 8025)}`;
  const composeEnv = { ...process.env };
  for (const key of ["ZIAD_PORT", "ZIAD_MAIL_PORT", "POSTGRES_PASSWORD", "BETTER_AUTH_SECRET", "ADMIN_EMAIL",
    "ADMIN_PASSWORD", "S3_ENDPOINT", "S3_REGION", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY", "S3_PRIVATE_BUCKET", "DEMO_MEDIA_PREFIX", "DB_APP_PASSWORD", "DB_WORKER_PASSWORD"]) {
    delete composeEnv[key];
  }
  const launchCompose = (args, capture = false) => run(engine, [...compose, ...args], { env: composeEnv, capture });
  try {
    if (options["infra-only"]) {
      launchCompose(["up", "-d", "--wait", "db", "storage", "mailpit"]);
      return;
    }
    launchCompose(["up", "-d", "--build", "--wait"]);
    await healthy(`${origin}/api/v1/health`);
    await healthy(`${origin}/en`);
    await healthy(`${mailOrigin}/readyz`);
    if (!isolated) {
      await writeAccess(origin, mailOrigin, settings);
      return;
    }
    if (options.attack) {
      // Attacker's-eye suite against this isolated stack. It restarts the API itself (unverified-account sweep), so the
      // launcher only has to start it, run it and tear the project down again.
      const suiteEnv = { ...process.env, ZIAD_ATTACK_ENV: envFile, ZIAD_SMOKE_COMPOSE: JSON.stringify([engine, ...compose]),
        ZIAD_ATTACK_TOTP_FILE: resolve(scratch, `${project}.totp`) };
      try {
        run(process.execPath, [resolve(root, "scripts/attack-suite.mjs")], { env: suiteEnv });
      } catch (error) {
        console.error(`Attack project retained. Inspect with ${engine} compose --env-file .artifacts/${project}.env -p ${project} --profile app ps -a`);
        throw error;
      }
      if (options.keep) {
        console.log(`Attack stack left running (--keep): ${origin}, inbox ${mailOrigin}, env ${envFile}`);
        return;
      }
      launchCompose(["down", "--volumes"]);
      rmSync(envFile);
      rmSync(resolve(scratch, `${project}.totp`), { force: true });
      console.log("PASS attack suite complete; isolated stack removed");
      return;
    }
    const fixture = resolve(scratch, `${project}-upload.mp4`);
    launchCompose(["cp", "media-worker:/fixtures/upload.mp4", fixture]);
    try {
      run(process.execPath, [resolve(root, "scripts/smoke.mjs")], {
        // ZIAD_SMOKE_COMPOSE lets the suite reach this isolated project (database checks, a generated multipart test video).
        env: { ...process.env, ZIAD_SMOKE_ENV: envFile, ZIAD_SMOKE_VIDEO: fixture, ZIAD_SMOKE_COMPOSE: JSON.stringify([engine, ...compose]) },
      });
    } finally {
      rmSync(fixture, { force: true });
    }
    launchCompose(["restart", "db", "storage", "api", "media-worker"]);
    launchCompose(["up", "-d", "--no-deps", "--wait", "db", "storage", "api", "media-worker"]);
    const ledger = launchCompose(["exec", "-T", "db", "psql", "-U", "ziad", "-d", "ziad", "-Atc",
      "SELECT count(*) FROM payment_approval"], true);
    // Monthly claim + walk-in, plus the yearly claim and yearly walk-in added on 19 Nov 2026, plus the three walk-in students of the round 3 assessments block, plus the two walk-in students (one per year) of the round 4 block.
    if (ledger !== "9") throw new Error("Expected nine persisted approvals after restart.");
    const audit = launchCompose(["exec", "-T", "db", "psql", "-U", "ziad", "-d", "ziad", "-Atc",
      "SELECT count(*) FROM access_audit"], true);
    if (audit !== "7") throw new Error("Expected seven access audit entries after restart.");
    const state = launchCompose(["exec", "-T", "db", "psql", "-U", "ziad", "-d", "ziad", "-Atc",
      "SELECT kind FROM cms_revision WHERE id=(SELECT published_id FROM cms_state)"], true);
    const expectedRevision = process.env.ZIAD_PLAYWRIGHT_ENTRY ? "publish" : "rollback";
    if (state !== expectedRevision) throw new Error("The CMS revision was not retained after restart.");
    launchCompose(["run", "--rm", "--no-deps", "media-init", "qualify"]);
    console.log("PASS payment ledger, access audit and private media persisted after restart");
    launchCompose(["down", "--volumes"]);
    rmSync(envFile);
  } catch (error) {
    if (options.smoke) console.error(`Smoke project retained. Inspect with ${engine} compose --env-file .artifacts/${project}.env -p ${project} --profile app ps -a`);
    throw error;
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
