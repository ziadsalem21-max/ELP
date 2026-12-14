// One command for the repeatable security scanners:  node scripts/security-check.mjs [options]
//
//   (a) Semgrep   p/default + p/owasp-top-ten + p/nodejs + p/typescript + p/secrets over apps/ scripts/ infra/
//   (b) Trivy     filesystem scan (vuln + secret + misconfig, HIGH/CRITICAL) and image scans of api, web, media-worker, proxy
//   (c) npm audit --omit=dev in apps/api and apps/web
//   (d) a secret grep over the source tree and every .zip under .artifacts (secret-bearing file names are reported, never read)
//   (e) OWASP ZAP baseline (zap-baseline.py) against an isolated stack started by this script
//
// Reports go to .artifacts/security/<date>/ . The script exits 1 when any HIGH or CRITICAL finding remains after the
// documented suppressions (inline `nosemgrep` comments, .trivyignore, scripts/security/zap-baseline.conf).
//
// Options
//   --only semgrep,trivy,npm,secrets,zap   run a subset            --no-suppress   ignore every suppression ("before triage")
//   --out <dir>                            report folder           --keep          leave the isolated stack (and images) in place
//   --stack-env <file> --project <name>    reuse a running isolated stack instead of starting one (ZAP and image scans)
//   --engine docker                        only docker is supported
//
// Needs Docker with the images semgrep/semgrep:latest, aquasec/trivy:latest and ghcr.io/zaproxy/zaproxy:stable.
// Semgrep rules, the Trivy database and npm advisories are downloaded at run time.
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs, parseEnv } from "node:util";

const root = resolve(fileURLToPath(new URL("../", import.meta.url)));
const options = parseArgs({ options: {
  only: { type: "string" }, "no-suppress": { type: "boolean" }, out: { type: "string" }, keep: { type: "boolean" },
  "stack-env": { type: "string" }, project: { type: "string" }, "web-port": { type: "string" }, "mail-port": { type: "string" },
} }).values;
const stamp = new Date().toISOString().slice(0, 10);
const outDir = resolve(options.out ?? join(root, ".artifacts", "security", stamp));
mkdirSync(outDir, { recursive: true });
const wanted = new Set((options.only ?? "semgrep,trivy,npm,secrets,zap").split(",").map((name) => name.trim()));
const suppress = !options["no-suppress"];
const images = { semgrep: "semgrep/semgrep:latest", trivy: "aquasec/trivy:latest", zap: "ghcr.io/zaproxy/zaproxy:stable" };
const severities = ["CRITICAL", "HIGH", "MEDIUM", "LOW", "INFO"];
const summary = [];   // { tool, target, counts, note }
const problems = [];  // tool failures (not findings)

const log = (message) => console.log(message);
function run(binary, args, { capture = true, input, timeout = 1_800_000, cwd = root, env = process.env } = {}) {
  const result = spawnSync(binary, args, { cwd, env, encoding: "utf8", input, maxBuffer: 512 * 1024 * 1024, timeout, stdio: capture ? ["pipe", "pipe", "pipe"] : "inherit", shell: false });
  return { status: result.status ?? -1, stdout: result.stdout ?? "", stderr: result.stderr ?? "", error: result.error };
}
const docker = (args, opts) => run("docker", args, opts);
const mount = (hostPath, containerPath, mode = "ro") => ["-v", `${resolve(hostPath)}:${containerPath}:${mode}`];
const zeroCounts = () => Object.fromEntries(severities.map((name) => [name, 0]));
function record(tool, target, counts, note = "") {
  summary.push({ tool, target, counts: { ...zeroCounts(), ...counts }, note });
}
const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));

// ---------------------------------------------------------------------------------------------------------------------
// (a) Semgrep
function semgrep() {
  log("== Semgrep (p/default, p/owasp-top-ten, p/nodejs, p/typescript, p/secrets) ==");
  const file = "semgrep.json";
  const configs = ["p/default", "p/owasp-top-ten", "p/nodejs", "p/typescript", "p/secrets"].flatMap((pack) => ["--config", pack]);
  const args = ["run", "--rm", "-e", "SEMGREP_SEND_METRICS=off", "-e", "HOME=/tmp", ...mount(root, "/src"), ...mount(outDir, "/out", "rw"), "-w", "/src", images.semgrep,
    "semgrep", "scan", ...configs, "--metrics=off", "--timeout", "40", "--json", "--output", `/out/${file}`, "--quiet",
    ...["node_modules", ".next", "dist", ".artifacts", ".local", "graphify-out"].flatMap((dir) => ["--exclude", dir]),
    ...(suppress ? [] : ["--disable-nosem"]), "apps", "scripts", "infra"];
  const result = docker(args);
  if (!existsSync(join(outDir, file))) { problems.push(`semgrep produced no report: ${result.stderr.slice(-400)}`); return; }
  const report = readJson(join(outDir, file));
  const counts = zeroCounts();
  const map = { ERROR: "HIGH", WARNING: "MEDIUM", INFO: "LOW" };
  for (const finding of report.results ?? []) counts[map[finding.extra?.severity] ?? "LOW"] += 1;
  const rules = new Set((report.results ?? []).map((finding) => finding.check_id));
  writeFileSync(join(outDir, "semgrep-findings.txt"), (report.results ?? []).map((f) => `${map[f.extra?.severity] ?? "LOW"}\t${f.check_id}\t${f.path}:${f.start?.line}\t${(f.extra?.message ?? "").replace(/\s+/g, " ").slice(0, 200)}`).join("\n"));
  record("semgrep", "apps scripts infra", counts, `${rules.size} rules fired, ${(report.errors ?? []).length} scan errors`);
  if ((report.errors ?? []).length) problems.push(`semgrep reported ${(report.errors ?? []).length} errors (see semgrep.json)`);
}

// ---------------------------------------------------------------------------------------------------------------------
// (b) Trivy
function trivyCommon(extra, file) {
  return ["run", "--rm", "-v", "ziad-trivy-cache:/root/.cache/", ...mount(outDir, "/out", "rw"), ...extra.mounts, images.trivy, ...extra.args, "--format", "json", "--output", `/out/${file}`, "--quiet"];
}
function countTrivy(file) {
  const report = readJson(join(outDir, file));
  const counts = zeroCounts();
  for (const result of report.Results ?? []) {
    for (const item of [...(result.Vulnerabilities ?? []), ...(result.Secrets ?? []), ...(result.Misconfigurations ?? [])]) counts[item.Severity] = (counts[item.Severity] ?? 0) + 1;
  }
  return { counts, report };
}
function trivyFs() {
  log("== Trivy filesystem (vuln, secret, misconfig; HIGH,CRITICAL) ==");
  const ignore = suppress && existsSync(join(root, ".trivyignore")) ? ["--ignorefile", "/src/.trivyignore"] : [];
  const skip = ["node_modules", ".next", ".artifacts", ".local", "secrets", "graphify-out", ".git"].map((dir) => `**/${dir}`).join(",");
  const result = docker(trivyCommon({
    mounts: mount(root, "/src"),
    args: ["fs", "--scanners", "vuln,secret,misconfig", "--severity", "HIGH,CRITICAL", "--skip-dirs", skip, "--skip-files", "**/.env,**/.env.*,**/*.pem,**/*.key", ...ignore, "/src"],
  }, "trivy-fs.json"));
  if (!existsSync(join(outDir, "trivy-fs.json"))) { problems.push(`trivy fs produced no report: ${result.stderr.slice(-400)}`); return; }
  record("trivy-fs", "repository", countTrivy("trivy-fs.json").counts);
}
function trivyImages(project) {
  const services = ["api", "web", "media-worker", "proxy"];
  for (const service of services) {
    log(`== Trivy image: ${service} ==`);
    const name = service === "proxy" ? imageOfProxy(project) : `${project}-${service}`;
    if (!name) { problems.push(`no image found for ${service}`); continue; }
    const tar = join(outDir, `image-${service}.tar`);
    const save = docker(["save", "-o", tar, name]);
    if (save.status !== 0) { problems.push(`docker save ${name} failed: ${save.stderr.slice(-200)}`); continue; }
    const ignore = suppress && existsSync(join(root, ".trivyignore")) ? ["--ignorefile", "/src/.trivyignore"] : [];
    const file = `trivy-image-${service}.json`;
    const result = docker(trivyCommon({
      mounts: [...mount(root, "/src"), ...mount(tar, "/in.tar")],
      args: ["image", "--input", "/in.tar", "--scanners", "vuln,secret", "--severity", "HIGH,CRITICAL", "--ignore-unfixed", ...ignore],
    }, file));
    rmSync(tar, { force: true });
    if (!existsSync(join(outDir, file))) { problems.push(`trivy image ${service} produced no report: ${result.stderr.slice(-300)}`); continue; }
    record(`trivy-image`, service, countTrivy(file).counts, name);
  }
}
function imageOfProxy(project) {
  // The container's image ID: `docker ps` prints a short tag that `docker save` cannot always resolve.
  const id = docker(["ps", "-a", "-q", "--filter", `label=com.docker.compose.project=${project}`, "--filter", "label=com.docker.compose.service=proxy"]).stdout.trim().split("\n")[0];
  if (!id) return null;
  return docker(["inspect", "--format", "{{.Image}}", id]).stdout.trim() || null;
}

// ---------------------------------------------------------------------------------------------------------------------
// (c) npm audit
/** npm.cmd cannot be spawned without a shell on Windows, so npm's own script is run with the current node. */
function npmCommand(args) {
  const node = dirname(process.execPath);
  const script = [join(node, "node_modules", "npm", "bin", "npm-cli.js"), join(node, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js")].find((file) => existsSync(file));
  return script ? [process.execPath, [script, ...args]] : ["npm", args];
}
function npmAudit() {
  for (const app of ["apps/api", "apps/web"]) {
    log(`== npm audit --omit=dev (${app}) ==`);
    const result = run(...npmCommand(["audit", "--omit=dev", "--json"]), { cwd: join(root, app), env: { ...process.env, NO_UPDATE_NOTIFIER: "1" } });
    const file = `npm-audit-${app.split("/")[1]}.json`;
    writeFileSync(join(outDir, file), result.stdout || result.stderr);
    let report;
    try { report = JSON.parse(result.stdout); } catch { problems.push(`npm audit ${app}: unreadable output (${(result.stderr || result.error?.message || "").slice(0, 200)})`); continue; }
    if (report.error) { problems.push(`npm audit ${app}: ${report.error.summary ?? report.error.code}`); continue; }
    const v = report.metadata?.vulnerabilities ?? {};
    record("npm-audit", app, { CRITICAL: v.critical ?? 0, HIGH: v.high ?? 0, MEDIUM: v.moderate ?? 0, LOW: v.low ?? 0, INFO: v.info ?? 0 });
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// (d) secret grep
const skipDirs = new Set(["node_modules", ".next", "dist", ".git", ".artifacts", "graphify-out", ".local", ".turbo"]);
const secretFileName = /(^|\/)(\.env(\.[^/]*)?|[^/]*\.pem|[^/]*\.key|id_rsa|id_ed25519|[^/]*\.p12|[^/]*\.pfx)$|(^|\/)secrets\//i;
const patterns = [
  { name: "private key block", severity: "CRITICAL", regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----/ },
  { name: "AWS access key id", severity: "HIGH", regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { name: "GitHub token", severity: "HIGH", regex: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/ },
  { name: "Slack token", severity: "HIGH", regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { name: "Google API key", severity: "HIGH", regex: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: "Stripe live key", severity: "HIGH", regex: /\b(?:sk|rk)_live_[0-9a-zA-Z]{20,}\b/ },
  { name: "JSON Web Token", severity: "MEDIUM", regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/ },
  { name: "hard-coded credential assignment", severity: "MEDIUM", regex: /\b(?:secret|passw(?:or)?d|token|api[_-]?key|private[_-]?key)\w*\s*[:=]\s*["'`](?![^"'`]*(?:\$\{|\{\{|process\.env|<|change|example|placeholder|xxx|\*\*\*|ziad\.test|test))[A-Za-z0-9+/_\-=.]{20,}["'`]/i },
];
const textExtensions = /\.(?:[cm]?[jt]sx?|json|ya?ml|toml|md|txt|sh|ps1|py|css|html|conf|env|ini|sql|dockerfile|mjs|cjs|xml|svg)$|(^|\/)(?:Dockerfile|Caddyfile[^/]*|\.gitignore|\.trivyignore)$/i;
const secretHits = [];
function scanText(label, text) {
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.length > 2000) continue;
    if (/(?:nosecret|secretscan:ignore)/i.test(line)) continue;
    for (const pattern of patterns) if (pattern.regex.test(line)) secretHits.push({ file: label, line: index + 1, kind: pattern.name, severity: pattern.severity });
  }
}
function walk(directory, visit) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = join(directory, entry.name);
    if (entry.isDirectory()) { if (!skipDirs.has(entry.name)) walk(full, visit); } else visit(full);
  }
}
function secrets() {
  log("== Secret grep (source tree and .artifacts archives) ==");
  let scanned = 0;
  walk(root, (file) => {
    const name = relative(root, file).replace(/\\/g, "/");
    if (secretFileName.test(name)) {
      // Never opened. Present in the tree is normal for a local checkout; it must be git-ignored and absent from archives.
      secretHits.push({ file: name, line: 0, kind: "secret-bearing file present (content not read)", severity: "INFO" });
      return;
    }
    if (!textExtensions.test(name) || statSync(file).size > 2_000_000) return;
    scanned += 1;
    scanText(name, readFileSync(file, "utf8"));
  });
  const artifacts = join(root, ".artifacts");
  let archives = 0;
  if (existsSync(artifacts)) {
    for (const entry of readdirSync(artifacts, { withFileTypes: true })) {
      if (!entry.isFile() || !/\.(?:zip|tgz|tar|tar\.gz)$/i.test(entry.name)) continue;
      archives += 1;
      const archive = join(artifacts, entry.name);
      const listing = run("tar", ["-tf", archive]);
      if (listing.status !== 0) { problems.push(`could not list ${entry.name}`); continue; }
      const names = listing.stdout.split(/\r?\n/).filter(Boolean);
      for (const name of names) if (secretFileName.test(name) && !/\.env\.example$|example/i.test(name)) secretHits.push({ file: `${entry.name}!${name}`, line: 0, kind: "secret-bearing file inside an archive", severity: "HIGH" });
      const target = join(outDir, `.unpack-${randomBytes(3).toString("hex")}`);
      mkdirSync(target, { recursive: true });
      // Extract everything except the secret-bearing names, so their content is never opened.
      const extract = run("tar", ["-xf", archive, "-C", target, ...names.filter((name) => secretFileName.test(name)).flatMap((name) => ["--exclude", name])]);
      if (extract.status === 0) {
        walk(target, (file) => {
          const name = `${entry.name}!${relative(target, file).replace(/\\/g, "/")}`;
          if (secretFileName.test(name) || !textExtensions.test(name) || statSync(file).size > 2_000_000) return;
          scanText(name, readFileSync(file, "utf8"));
        });
      } else problems.push(`could not extract ${entry.name}`);
      rmSync(target, { recursive: true, force: true });
    }
  }
  writeFileSync(join(outDir, "secret-grep.json"), JSON.stringify(secretHits, null, 2));
  const counts = zeroCounts();
  for (const hit of secretHits) counts[hit.severity] += 1;
  record("secret-grep", `${scanned} files, ${archives} archives`, counts, secretHits.filter((h) => h.severity !== "INFO").slice(0, 3).map((h) => `${h.kind} ${h.file}:${h.line}`).join("; "));
}

// ---------------------------------------------------------------------------------------------------------------------
// Isolated stack for image scans and ZAP
const nonce = (bytes = 24) => randomBytes(bytes).toString("hex");
let stack = null;
function startStack() {
  if (options["stack-env"] && options.project) {
    const settings = parseEnv(readFileSync(resolve(options["stack-env"]), "utf8"));
    stack = { project: options.project, envFile: resolve(options["stack-env"]), settings, borrowed: true };
    return;
  }
  const project = `ziad-sec-${randomBytes(3).toString("hex")}`;
  const envFile = join(root, ".artifacts", `${project}.env`);
  mkdirSync(join(root, ".artifacts"), { recursive: true });
  const settings = {
    ZIAD_PORT: options["web-port"] ?? "18288", ZIAD_MAIL_PORT: options["mail-port"] ?? "18225", POSTGRES_PASSWORD: nonce(), BETTER_AUTH_SECRET: nonce(32),
    ADMIN_EMAIL: "teacher@ziad.test", ADMIN_PASSWORD: nonce(20), S3_ACCESS_KEY_ID: nonce(12), S3_SECRET_ACCESS_KEY: nonce(), DB_APP_PASSWORD: nonce(24), DB_WORKER_PASSWORD: nonce(24),
  };
  writeFileSync(envFile, Object.entries(settings).map(([key, value]) => `${key}=${value}\n`).join(""), { flag: "wx", mode: 0o600 });
  stack = { project, envFile, settings, borrowed: false };
  log(`Starting isolated stack ${project} (this builds the images that Trivy scans)...`);
  const env = { ...process.env };
  for (const key of Object.keys(settings)) delete env[key];
  const up = run("docker", ["compose", "--project-directory", root, "-p", project, "--env-file", envFile, "--profile", "app", "up", "-d", "--build", "--wait"], { env, timeout: 3_000_000 });
  if (up.status !== 0) { problems.push(`could not start the isolated stack: ${up.stderr.slice(-600)}`); stack.failed = true; }
}
function stopStack() {
  if (!stack || stack.borrowed || options.keep) return;
  const env = { ...process.env };
  for (const key of Object.keys(stack.settings)) delete env[key];
  run("docker", ["compose", "--project-directory", root, "-p", stack.project, "--env-file", stack.envFile, "--profile", "app", "down", "--volumes", "--rmi", "local"], { env, timeout: 600_000 });
  rmSync(stack.envFile, { force: true });
}

// ---------------------------------------------------------------------------------------------------------------------
// (e) OWASP ZAP baseline
async function zap() {
  log("== OWASP ZAP baseline ==");
  if (!stack || stack.failed) { problems.push("ZAP skipped: no running stack"); return; }
  const proxyContainer = docker(["ps", "--filter", `label=com.docker.compose.project=${stack.project}`, "--filter", "label=com.docker.compose.service=proxy", "--format", "{{.ID}}"]).stdout.trim().split("\n")[0];
  if (!proxyContainer) { problems.push("ZAP skipped: proxy container not found"); return; }
  // Run inside the proxy's network namespace: http://localhost:8080 is then Caddy itself, which satisfies the host guard
  // (only localhost / 127.0.0.1 answer) without any header rewriting, and no Windows port forwarding is involved.
  const config = resolve(root, "scripts/security/zap-baseline.conf");
  const useConfig = suppress && existsSync(config);
  const args = ["run", "--rm", "--network", `container:${proxyContainer}`, "--user", "root", ...mount(outDir, "/zap/wrk", "rw"), ...(useConfig ? mount(config, "/zap/wrk/zap-baseline.conf") : []), images.zap,
    "zap-baseline.py", "-t", "http://localhost:8080", "-J", "zap.json", "-w", "zap.md", "-r", "zap.html", "-m", "3", "-T", "15", "-I", ...(useConfig ? ["-c", "zap-baseline.conf"] : [])];
  const result = docker(args, { timeout: 1_500_000 });
  if (!existsSync(join(outDir, "zap.json"))) { problems.push(`ZAP produced no report (exit ${result.status}): ${(result.stdout + result.stderr).slice(-500)}`); return; }
  const report = readJson(join(outDir, "zap.json"));
  const counts = zeroCounts();
  const byRisk = { 3: "HIGH", 2: "MEDIUM", 1: "LOW", 0: "INFO" };
  const names = [];
  for (const site of report.site ?? []) for (const alert of site.alerts ?? []) {
    counts[byRisk[Number(alert.riskcode)] ?? "INFO"] += 1;
    names.push(`${byRisk[Number(alert.riskcode)]}:${alert.name}`);
  }
  writeFileSync(join(outDir, "zap-alerts.txt"), names.join("\n"));
  record("zap-baseline", "http://localhost:8080 (isolated stack)", counts, `${names.length} alert types; exit ${result.status}`);
  void delay;
}

// ---------------------------------------------------------------------------------------------------------------------
const needsStack = wanted.has("zap") || wanted.has("trivy") || wanted.has("trivy-images");
try {
  if (wanted.has("semgrep")) semgrep();
  if (wanted.has("trivy") || wanted.has("trivy-fs")) trivyFs();
  if (wanted.has("npm")) npmAudit();
  if (wanted.has("secrets")) secrets();
  if (needsStack) startStack();
  if ((wanted.has("trivy") || wanted.has("trivy-images")) && stack && !stack.failed) trivyImages(stack.project);
  if (wanted.has("zap")) await zap();
} finally {
  stopStack();
}

const totals = zeroCounts();
const rows = summary.map((row) => {
  for (const name of severities) totals[name] += row.counts[name];
  return `| ${row.tool.padEnd(13)} | ${String(row.target).slice(0, 38).padEnd(38)} | ${severities.map((name) => String(row.counts[name]).padStart(8)).join(" | ")} | ${row.note ?? ""}`;
});
const header = `| ${"tool".padEnd(13)} | ${"target".padEnd(38)} | ${severities.map((name) => name.padStart(8)).join(" | ")} | note`;
const table = [header, `|${"-".repeat(15)}|${"-".repeat(40)}|${severities.map(() => "-".repeat(10)).join("|")}|-----`, ...rows,
  `| ${"TOTAL".padEnd(13)} | ${"".padEnd(38)} | ${severities.map((name) => String(totals[name]).padStart(8)).join(" | ")} |`].join("\n");
const text = `Security check ${stamp}${suppress ? "" : " (suppressions disabled: before triage)"}\n\n${table}\n\n${problems.length ? `Tool problems:\n- ${problems.join("\n- ")}\n\n` : ""}Reports: ${outDir}\n`;
writeFileSync(join(outDir, suppress ? "summary.md" : "summary-before-triage.md"), text);
writeFileSync(join(outDir, suppress ? "summary.json" : "summary-before-triage.json"), JSON.stringify({ date: stamp, suppress, summary, totals, problems }, null, 2));
console.log(`\n${text}`);
const blocking = totals.CRITICAL + totals.HIGH;
if (blocking > 0) console.log(`FAIL: ${blocking} HIGH/CRITICAL finding(s).`);
else if (problems.length) console.log("No HIGH/CRITICAL findings, but some tools had problems (see above).");
else console.log("PASS: no HIGH or CRITICAL findings.");
process.exit(blocking > 0 || problems.length ? 1 : 0);
void basename;
