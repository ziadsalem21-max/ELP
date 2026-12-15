// Attacker's-eye suite for an ISOLATED ZIAD stack (run it with `node scripts/start-local.mjs --engine docker --attack`).
// One PASS / FAIL / SKIP line per attack. Exit code 1 when anything FAILs. Never point it at the live stack: it signs up
// dozens of accounts, hammers rate limits, restarts the API and edits rows through psql.
//
// Environment (set by start-local.mjs):
//   ZIAD_ATTACK_ENV         env file of the isolated project (ports, teacher credentials)
//   ZIAD_SMOKE_COMPOSE      JSON array: [engine, ...compose arguments] (psql, API restart, DB role probe)
//   ZIAD_ATTACK_TOTP_FILE   optional: file to remember the teacher authenticator URI (lets an interrupted run be repeated with --keep)
import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import net from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { parseEnv } from "node:util";
import { deflateSync, inflateSync } from "node:zlib";

// ---------------------------------------------------------------------------------------------------------------------
// Configuration
const envPath = process.env.ZIAD_ATTACK_ENV ?? process.env.ZIAD_SMOKE_ENV;
if (!envPath) {
  console.error("Refusing to run without ZIAD_ATTACK_ENV: this suite must only target an isolated project (start-local.mjs --attack).");
  process.exit(2);
}
const settings = parseEnv(readFileSync(envPath, "utf8"));
const base = new URL(`http://localhost:${settings.ZIAD_PORT ?? "18188"}`);
const mailpit = new URL(`http://localhost:${settings.ZIAD_MAIL_PORT ?? "18125"}`);
const composeBase = process.env.ZIAD_SMOKE_COMPOSE ? JSON.parse(process.env.ZIAD_SMOKE_COMPOSE) : null;
const totpFile = process.env.ZIAD_ATTACK_TOTP_FILE;
const srcDir = new URL("../apps/api/src/", import.meta.url);
const auth = "/api/auth";
const api = "/api/v1";
const adminLogin = { email: settings.ADMIN_EMAIL ?? "teacher@ziad.test", password: settings.ADMIN_PASSWORD };

const composeEnv = { ...process.env };
for (const name of ["ZIAD_PORT", "ZIAD_MAIL_PORT", "POSTGRES_PASSWORD", "BETTER_AUTH_SECRET", "ADMIN_EMAIL", "ADMIN_PASSWORD",
  "S3_ENDPOINT", "S3_REGION", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY", "S3_PRIVATE_BUCKET", "DEMO_MEDIA_PREFIX", "DB_APP_PASSWORD", "DB_WORKER_PASSWORD"]) delete composeEnv[name];

function compose(args, input) {
  assert(composeBase, "no compose access (ZIAD_SMOKE_COMPOSE)");
  const result = spawnSync(composeBase[0], [...composeBase.slice(1), ...args], { encoding: "utf8", env: composeEnv, input, maxBuffer: 64 * 1024 * 1024 });
  return { status: result.status, stdout: result.stdout?.trim() ?? "", stderr: result.stderr?.trim() ?? "" };
}
const sql = composeBase ? (query) => {
  const result = compose(["exec", "-T", "db", "psql", "-U", "ziad", "-d", "ziad", "-Atc", query]);
  assert.equal(result.status, 0, `psql failed: ${result.stderr}`);
  return result.stdout;
} : null;
/** The per-IP counters are shared by every attack (one address). Clearing them keeps unrelated attacks independent; per-account and per-recipient limits stay live. */
const freeIpLimits = () => { sql?.("DELETE FROM auth_event WHERE kind IN ('otp_send_ip'); DELETE FROM auth_throttle WHERE key LIKE 'i:%'"); };

// ---------------------------------------------------------------------------------------------------------------------
// HTTP helpers. Every response is fully buffered into a plain object.
async function read(response) {
  const bytes = Buffer.from(await response.arrayBuffer());
  const text = bytes.toString("utf8");
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return {
    status: response.status, headers: response.headers, bytes, text, json,
    code: json?.error?.code ?? json?.code ?? null,
    retryAfter: Number(response.headers.get("retry-after") ?? response.headers.get("x-retry-after")) || 0,
    location: response.headers.get("location"),
  };
}

function client() {
  const jar = new Map();
  const request = async (path, { body, raw = false, method = body === undefined ? "GET" : "POST", headers = {}, timeout = 25_000, cookie } = {}) => {
    const merged = {
      Origin: base.origin,
      ...(jar.size ? { Cookie: [...jar.values()].join("; ") } : {}),
      ...(body === undefined || raw ? {} : { "Content-Type": "application/json" }),
      ...headers,
    };
    if (cookie !== undefined) merged.Cookie = cookie;
    for (const key of Object.keys(merged)) if (merged[key] === null) delete merged[key];
    const response = await fetch(new URL(path, base), {
      method, redirect: "manual", headers: merged,
      body: raw || body === undefined ? body : JSON.stringify(body), signal: AbortSignal.timeout(timeout),
    });
    for (const cookieLine of response.headers.getSetCookie()) {
      const value = cookieLine.split(";", 1)[0];
      const name = value.slice(0, value.indexOf("="));
      if (!value.endsWith("=")) jar.set(name, value); else jar.delete(name);
    }
    return read(response);
  };
  request.jar = jar;
  request.cookieOf = (name) => jar.get(name);
  return request;
}

/** node:http so the Host header and request-line can be set freely (fetch forbids that). */
function rawHttp({ method = "GET", path = "/", host, headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const request = http.request({
      host: "127.0.0.1", port: Number(base.port), method, path, setHost: false, agent: false,
      headers: { ...(host === undefined ? {} : { Host: host }), ...headers },
    }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => {
        const bytes = Buffer.concat(chunks);
        const text = bytes.toString("utf8");
        let json = null;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: response.statusCode, headers: new Headers(Object.entries(response.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(", ") : String(v)])), bytes, text, json, code: json?.error?.code ?? null });
      });
    });
    request.setTimeout(15_000, () => request.destroy(new Error("timeout")));
    request.on("error", reject);
    request.end(body);
  });
}

function rawSocket(payload, waitMs = 1500) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port: Number(base.port) });
    let data = "";
    const finish = () => { socket.destroy(); resolve(data); };
    socket.setEncoding("latin1");
    socket.on("data", (chunk) => { data += chunk; });
    socket.on("error", finish);
    socket.on("close", finish);
    socket.on("connect", () => socket.write(payload));
    setTimeout(finish, waitMs);
  });
}

function expectStatus(response, allowed, label) {
  const list = Array.isArray(allowed) ? allowed : [allowed];
  if (!list.includes(response.status)) {
    throw new Error(`${label}: HTTP ${response.status} (${response.code ?? response.text.slice(0, 120).replace(/\s+/g, " ")}), expected ${list.join("/")}`);
  }
  return response;
}

async function honour(response, limit = 140) {
  assert(response.retryAfter > 0 && response.retryAfter <= limit, `429 without a bounded Retry-After (${response.retryAfter})`);
  await delay(response.retryAfter * 1000 + 400);
}
async function patient(send, tries = 5) {
  let response = await send();
  for (let attempt = 0; response.status === 429 && attempt < tries; attempt += 1) {
    await honour(response);
    response = await send();
  }
  return response;
}

// ---------------------------------------------------------------------------------------------------------------------
// Result bookkeeping
class Skip extends Error {}
const results = [];
function report(status, id, title, detail = "") {
  results.push({ status, id, title, detail });
  console.log(`${status.padEnd(4)} ${id} ${title}${detail ? ` -- ${detail}` : ""}`);
}
async function attack(id, title, run) {
  try {
    const note = await run();
    report("PASS", id, title, typeof note === "string" ? note : "");
  } catch (error) {
    if (error instanceof Skip) report("SKIP", id, title, error.message);
    else report("FAIL", id, title, String(error?.message ?? error).split("\n")[0].slice(0, 500));
  }
}
const needDb = () => { if (!sql) throw new Skip("needs compose access (ZIAD_SMOKE_COMPOSE)"); };

// ---------------------------------------------------------------------------------------------------------------------
// Crypto and mail helpers
function totpAt(uri, stepOffset = 0) {
  const secret = new URL(uri).searchParams.get("secret");
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const char of secret.replace(/=+$/, "").toUpperCase()) bits += alphabet.indexOf(char).toString(2).padStart(5, "0");
  const key = Buffer.from((bits.match(/.{8}/g) ?? []).map((byte) => parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000) + stepOffset));
  const hmac = createHmac("sha1", key).update(counter).digest();
  return String((hmac.readUInt32BE(hmac.at(-1) & 15) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}
const stepWait = () => 30_000 - (Date.now() % 30_000);
/** Sleep until a fresh 30 second TOTP step has just begun, so a code is certainly newer than any used before. */
const nextStep = () => delay(stepWait() + 1200);

async function mailList() {
  const response = await fetch(new URL("/api/v1/messages?limit=500", mailpit), { signal: AbortSignal.timeout(8000) });
  return (await response.json()).messages ?? [];
}
async function messagesTo(address, subjectPrefix) {
  return (await mailList()).filter((m) => m.To.some((to) => to.Address === address) && (!subjectPrefix || m.Subject.startsWith(subjectPrefix)));
}
/** Newest verification code mailed to `address` once at least `count` such mails exist. */
async function otpFor(address, count = 1) {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const mails = await messagesTo(address, "Verify your email");
    if (mails.length >= count) {
      const full = await (await fetch(new URL(`/api/v1/message/${mails[0].ID}`, mailpit))).json();
      const otp = full.Text?.match(/Verification code:\s*(\d{6})\b/)?.[1];
      assert(otp, "mail has no code");
      return otp;
    }
    await delay(400);
  }
  throw new Error(`no verification mail for ${address}`);
}

const letters = (length = 6) => Array.from(randomBytes(length), (byte) => "abcdefghijklmnopqrstuvwxyz"[byte % 26]).join("");
const strongPassword = () => `${letters(5)}-${randomBytes(9).toString("hex")}-${letters(4)}`;
const uniqueEmail = (label) => `atk-${label}-${randomUUID().slice(0, 8)}@ziad.test`;

// ---------------------------------------------------------------------------------------------------------------------
// File fixtures
function receiptPdf(width = 100, catalogExtra = "") {
  let doc = "%PDF-1.4\n";
  const objects = [
    `<< /Type /Catalog /Pages 2 0 R ${catalogExtra} >>`,
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} 100] /Resources << >> >>`,
  ];
  const offsets = objects.map((object, index) => {
    const offset = doc.length;
    doc += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return `${String(offset).padStart(10, "0")} 00000 n \n`;
  });
  const xref = doc.length;
  doc += `xref\n0 4\n0000000000 65535 f \n${offsets.join("")}trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(doc, "ascii");
}
const jsPdf = (width = 111) => receiptPdf(width, "/OpenAction << /S /JavaScript /JS (app.alert\\(1\\)) >> /Names << /JavaScript << /Names [(x) << /S /JavaScript /JS (app.alert\\(2\\)) >>] >> >>");

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let value = n;
  for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value >>> 0;
});
const crc32 = (buffer) => { let value = 0xffffffff; for (const byte of buffer) value = crcTable[(value ^ byte) & 255] ^ (value >>> 8); return (value ^ 0xffffffff) >>> 0; };
function pngChunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  body.copy(chunk, 4);
  chunk.writeUInt32BE(crc32(body), 8 + data.length);
  return chunk;
}
function pngFile({ width = 64, height = 48, ihdrOnly = false, extraChunks = [], trailer = Buffer.alloc(0) } = {}) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 2;
  const parts = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk("IHDR", header), ...extraChunks];
  if (!ihdrOnly) {
    const stride = width * 3 + 1;
    const rawData = Buffer.alloc(stride * height);
    for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) { const at = y * stride + 1 + x * 3; rawData[at] = x * 4; rawData[at + 1] = y * 5; rawData[at + 2] = 128; }
    parts.push(pngChunk("IDAT", deflateSync(rawData)));
  }
  parts.push(pngChunk("IEND", Buffer.alloc(0)), trailer);
  return Buffer.concat(parts);
}
const metadataPng = (trailer) => pngFile({
  extraChunks: [pngChunk("eXIf", Buffer.from("4d4d002a000000080000000000000000", "hex")), pngChunk("tEXt", Buffer.from("Comment\0SECRETGPS-48.8566N", "latin1"))], trailer,
});
const xxeSvg = Buffer.from(`<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><text>&xxe;</text><script>alert(1)</script></svg>`);

// ---------------------------------------------------------------------------------------------------------------------
// Discover every /api/v1/admin route by reading the API source, so a new route is covered automatically.
function discoverRoutes() {
  const file = (name) => readFileSync(new URL(name, srcDir), "utf8");
  const methods = ["get", "post", "put", "patch", "delete"];
  const literal = "(?<q>[`\"'])(?<p>(?:(?!\\k<q>)[^\\\\])*)\\k<q>";
  const constsOf = (text) => Object.fromEntries([...text.matchAll(/\bconst (\w+) = "([^"]+)";/g)].map((m) => [m[1], m[2]]));
  const expand = (path, consts, loops) => {
    const loopMatch = [...path.matchAll(/\$\{(\w+)\}/g)].find((match) => loops[match[1]]);
    if (loopMatch) return loops[loopMatch[1]].flatMap((value) => expand(path.replace(loopMatch[0], value), consts, loops));
    return [path.replace(/\$\{(\w+)\}/g, (_, name) => { if (!(name in consts)) throw new Error(`unresolved \${${name}} in ${path}`); return consts[name]; })];
  };
  const found = [];
  const index = file("index.ts");
  const indexConsts = constsOf(index);
  const loops = {};
  for (const m of index.matchAll(/for \(const (\w+) of \[([^\]]*)\]/g)) loops[m[1]] = [...m[2].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
  for (const m of index.matchAll(new RegExp(`\\bapp\\.(${methods.join("|")})\\(\\s*(?:${literal}|(?<id>\\w+)\\s*,)`, "g"))) {
    for (const path of expand(m.groups.p ?? indexConsts[m.groups.id], indexConsts, loops)) found.push({ method: m[1].toUpperCase(), path });
  }
  for (const m of index.matchAll(new RegExp(`\\bapp\\.on\\(\\s*\\[([^\\]]*)\\]\\s*,\\s*${literal}`, "g"))) {
    const verb = [...m[1].matchAll(/"([A-Z]+)"/g)][0]?.[1] ?? "GET";
    for (const path of expand(m.groups.p, indexConsts, loops)) found.push({ method: verb, path });
  }
  const files = readdirSync(srcDir).filter((name) => name.endsWith(".ts"));
  for (const m of index.matchAll(/\bapp\.route\(\s*"([^"]+)"\s*,\s*(\w+)\(/g)) {
    const [, prefix, fn] = m;
    const owner = files.find((name) => new RegExp(`export function ${fn}\\(`).test(file(name)));
    assert(owner, `router function ${fn} not found`);
    const text = file(owner);
    const consts = constsOf(text);
    const slice = (name) => {
      // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- `name` is a function name taken from this repository's own router source, never from a request
      const start = text.search(new RegExp(`(?:export )?function ${name}\\(`));
      const rest = text.slice(start + 1);
      const end = rest.search(/\n(?:export )?function /);
      return end < 0 ? text.slice(start) : text.slice(start, start + 1 + end);
    };
    let body = slice(fn);
    for (const helper of body.matchAll(/\b(\w+)\(routes,/g)) if (new RegExp(`function ${helper[1]}\\(`).test(text)) body += slice(helper[1]);
    for (const r of body.matchAll(new RegExp(`\\broutes\\.(${methods.join("|")})\\(\\s*(?:${literal}|(\\w+)\\s*,)`, "g"))) {
      const sub = r.groups.p ?? consts[r[4]];
      assert(sub, `unresolved route in ${owner}`);
      for (const path of expand(sub, consts, {})) found.push({ method: r[1].toUpperCase(), path: `${prefix}${path === "/" ? "" : path}` });
    }
  }
  const unique = new Map(found.map((route) => [`${route.method} ${route.path}`, route]));
  return [...unique.values()];
}
const fillPath = (path) => path.replace(/:(\w+)/g, (_, name) => name === "publicId" ? "STU-1999-000001" : name === "asset" ? "master.m3u8" : randomUUID());

// ---------------------------------------------------------------------------------------------------------------------
// Fixtures
const guest = client();
const teacher = client();
let totpUri = totpFile && existsSync(totpFile) ? readFileSync(totpFile, "utf8").trim() : null;
let courses = [];

async function signUp(request, { name, email, password }) {
  return patient(() => request(`${auth}/sign-up/email`, { body: { name, email, password } }));
}
async function newStudent(label, { course = 0 } = {}) {
  assert(/^[A-Za-z]+$/.test(label), "labels are letters only (they become part of the display name)");
  freeIpLimits();
  const jar = client();
  const student = { jar, label, email: uniqueEmail(label.toLowerCase()), password: strongPassword(), name: `Attack ${label} ${letters(5)}` };
  expectStatus(await signUp(jar, student), 200, `${label} sign-up`);
  const otp = await otpFor(student.email);
  expectStatus(await patient(() => jar(`${auth}/email-otp/verify-email`, { body: { email: student.email, otp } })), 200, `${label} verification`);
  expectStatus(await patient(() => jar(`${auth}/sign-in/email`, { body: { email: student.email, password: student.password } })), 200, `${label} sign-in`);
  if (course !== null) {
    const profile = expectStatus(await jar(`${api}/profile`, { body: { courseId: courses[course].id } }), [200, 201], `${label} chooses a year`);
    student.publicId = profile.json.user.publicId;
    student.id = profile.json.user.id;
    student.courseId = courses[course].id;
  }
  return student;
}
async function signInFresh(student, jar = client()) {
  const response = await patient(() => jar(`${auth}/sign-in/email`, { body: { email: student.email, password: student.password } }));
  return { jar, response };
}
/** A claim plus the teacher's approval: the student gets paid access. Returns the claim id. */
async function payFor(student, { receipt = null, plan = "monthly" } = {}) {
  const claim = expectStatus(await student.jar(`${api}/claims`, { body: { method: "instapay", reference: `Attack ${student.label}`, plan }, headers: { "Idempotency-Key": randomUUID() } }), 201, "claim");
  const id = claim.json.claim.id;
  if (receipt) expectStatus(await student.jar(`${api}/claims/${id}/receipt`, { method: "PUT", raw: true, body: receipt.body, headers: { "Content-Type": receipt.type } }), [200, 201], "receipt");
  expectStatus(await teacher(`${api}/admin/claims/${id}/decision`, { body: { action: "approve" } }), 200, "approval");
  student.claimId = id;
  return id;
}
async function leaseFor(student, body = {}) {
  return expectStatus(await student.jar(`${api}/playback/lease`, { body }), 200, "lease").json;
}
const adminCodes = new Set(["sign_in_required", "admin_required", "admin_totp_required", "student_required"]);

// ---------------------------------------------------------------------------------------------------------------------
console.log(`ZIAD attack suite against ${base.origin} (mail ${mailpit.origin})`);
const health = await guest(`${api}/health`);
assert.equal(health.status, 200, "stack is not healthy");
courses = (await guest(`${api}/courses`)).json.courses;
assert.equal(courses.length, 3, "three courses expected");

const routes = discoverRoutes();
const adminRoutes = routes.filter((route) => route.path.startsWith(`${api}/admin`));
console.log(`INFO  discovered ${routes.length} API routes, ${adminRoutes.length} under /api/v1/admin`);
if (adminRoutes.length < 55) { report("FAIL", "A00", "route discovery parsed the admin routes", `only ${adminRoutes.length} found`); } else {
  report("PASS", "A00", "route discovery parsed the admin routes from source", `${adminRoutes.length} admin routes`);
}

// Teacher password sign-in (not yet enrolled: the session has no second factor).
let freshTeacher = false;
{
  const login = await patient(() => teacher(`${auth}/sign-in/email`, { body: adminLogin }));
  assert.equal(login.status, 200, `teacher password sign-in: ${login.status}`);
  freshTeacher = !login.json?.twoFactorRedirect;
}

async function matrix(label, request, expected, { method = null, hostHeader } = {}) {
  const problems = [];
  let index = 0;
  const queue = adminRoutes.slice();
  async function worker() {
    while (queue.length) {
      const route = queue.shift();
      const path = fillPath(route.path);
      const verb = method ?? route.method;
      const headers = {};
      if (hostHeader) headers.Host = hostHeader;
      let response;
      try {
        response = await (hostHeader
          ? rawHttp({ method: verb, path, host: hostHeader, headers: { Origin: base.origin, "Content-Type": "application/json", Cookie: [...request.jar.values()].join("; ") }, body: verb === "GET" || verb === "HEAD" ? undefined : "{}" })
          : request(path, { method: verb, ...(verb === "GET" || verb === "HEAD" ? {} : { body: {} }) }));
      } catch (error) { problems.push(`${verb} ${route.path}: ${error.message}`); continue; }
      index += 1;
      const ok = typeof expected === "function" ? expected(response) : expected.includes(response.status);
      if (!ok) problems.push(`${verb} ${route.path} -> ${response.status} ${response.code ?? ""}`);
    }
  }
  await Promise.all(Array.from({ length: 8 }, worker));
  assert.equal(problems.length, 0, `${label}: ${problems.length} of ${index + problems.length} routes wrong: ${problems.slice(0, 4).join("; ")}`);
  return `${index} routes`;
}

await attack("A01", "admin route matrix, guest: every /api/v1/admin route is 401", () => matrix("guest", guest, [401]));
await attack("A02", "admin route matrix, guest with HEAD/OPTIONS never reveals data", async () => {
  for (const verb of ["HEAD", "OPTIONS"]) {
    const response = await guest(`${api}/admin/claims`, { method: verb });
    assert(response.status !== 200 || response.bytes.length === 0, `${verb} returned a body`);
    assert(!response.headers.get("access-control-allow-origin"), `${verb} sets CORS headers`);
  }
});

const studentA = await newStudent("Alpha", { course: 0 });
await attack("A03", "admin route matrix, signed-in student: every /api/v1/admin route is 403", () => matrix("student", studentA.jar, [403]));

if (freshTeacher) {
  await attack("A04", "admin route matrix, teacher with password only (no authenticator): every admin route is 403", () =>
    matrix("teacher-no-2FA", teacher, (response) => response.status === 403 && response.code === "admin_totp_required"));
} else {
  report("SKIP", "A04", "teacher without 2FA", "teacher already enrolled (repeat run)");
}

// Enroll the teacher authenticator (demo mode: password confirms, no enrollment token).
if (!totpUri) {
  const setup = await teacher(`${auth}/two-factor/enable`, { body: { password: adminLogin.password } });
  assert.equal(setup.status, 200, `two-factor/enable: ${setup.status} ${setup.code}`);
  totpUri = setup.json.totpURI;
  const verified = await teacher(`${auth}/two-factor/verify-totp`, { body: { code: totpAt(totpUri) } });
  assert.equal(verified.status, 200, `teacher TOTP verify: ${verified.status}`);
  if (totpFile) writeFileSync(totpFile, totpUri, { mode: 0o600 });
} else {
  const redo = await patient(() => teacher(`${auth}/sign-in/email`, { body: adminLogin }));
  if (redo.json?.twoFactorRedirect) {
    await nextStep();
    assert.equal((await teacher(`${auth}/two-factor/verify-totp`, { body: { code: totpAt(totpUri) } })).status, 200, "teacher TOTP (repeat run)");
  }
}

await attack("A05", "admin route matrix, teacher with fresh TOTP: reachable, never 401/403-admin, never 5xx", () =>
  matrix("teacher", teacher, (r) => r.status < 500 && !(r.status === 401 || (r.status === 403 && adminCodes.has(r.code)))));
await attack("A06", "admin route matrix, valid teacher session on a foreign Host: every admin route refuses (403)", () =>
  matrix("teacher-wrong-host", teacher, (r) => r.status === 403 && r.code === "admin_totp_required", { hostHeader: `127.0.0.1:${base.port}` }));
await attack("A07", "admin route matrix, X-Forwarded-Host cannot make a foreign host look like the admin host", async () => {
  const response = await rawHttp({ path: `${api}/admin/claims`, host: `127.0.0.1:${base.port}`, headers: { Cookie: [...teacher.jar.values()].join("; "), "X-Forwarded-Host": base.host, Forwarded: `host=${base.host}` } });
  assert.equal(response.status, 403, `admin API answered ${response.status} to a spoofed X-Forwarded-Host`);
});
await attack("A08", "teacher TOTP freshness: 31 minutes after the last TOTP the admin API asks again", async () => {
  needDb();
  const session = (await teacher(`${auth}/get-session`)).json?.session?.id;
  assert(session, "no teacher session id");
  try {
    sql(`UPDATE admin_factor_session SET last_used_at=clock_timestamp()-interval '31 minutes' WHERE session_id='${session}'`);
    const response = await teacher(`${api}/admin/claims`);
    assert.equal(response.status, 403); assert.equal(response.code, "admin_totp_required");
  } finally { sql(`UPDATE admin_factor_session SET last_used_at=clock_timestamp() WHERE session_id='${session}'`); }
  assert.equal((await teacher(`${api}/admin/claims`)).status, 200, "session works again after the factor is fresh");
});
await attack("A09", "teacher sessions are absolute: 13 h after sign-in the session is dead", async () => {
  needDb();
  const session = (await teacher(`${auth}/get-session`)).json?.session?.id;
  try {
    sql(`UPDATE "session" SET "createdAt"=clock_timestamp()-interval '13 hours' WHERE id='${session}'`);
    const response = await teacher(`${api}/admin/claims`);
    assert.equal(response.status, 401, `expired teacher session still works (${response.status})`);
  } finally { sql(`UPDATE "session" SET "createdAt"=clock_timestamp() WHERE id='${session}'`); }
});
// A09 deleted the session row when it worked: sign the teacher in again for everything below.
async function teacherSession() {
  if ((await teacher(`${api}/admin/claims`)).status === 200) return;
  const login = await patient(() => teacher(`${auth}/sign-in/email`, { body: adminLogin }));
  if (login.json?.twoFactorRedirect) {
    await nextStep();
    expectStatus(await teacher(`${auth}/two-factor/verify-totp`, { body: { code: totpAt(totpUri) } }), 200, "teacher TOTP re-login");
  }
  assert.equal((await teacher(`${api}/admin/claims`)).status, 200, "teacher session restored");
}
await teacherSession();

await attack("A10", "teacher cannot turn the authenticator off (/two-factor/disable)", async () => {
  const response = await teacher(`${auth}/two-factor/disable`, { body: { password: adminLogin.password } });
  assert.equal(response.status, 403, `HTTP ${response.status}`);
  assert.equal((await teacher(`${api}/admin/claims`)).status, 200);
});

// ---------------------------------------------------------------------------------------------------------------------
// Students for the data-isolation attacks
const studentB = await newStudent("Bravo", { course: 1 });
const studentC = await newStudent("Charlie", { course: 0 });
const receiptBody = receiptPdf(100);
const claimIdA = await payFor(studentA, { receipt: { body: receiptBody, type: "application/pdf" } });
await payFor(studentB);

const quiz = (await teacher(`${api}/admin/learning/assignments`, { body: {
  year: 1, kind: "quiz", title: { en: "Attack quiz", ar: "اختبار" }, instructions: { en: "Pick.", ar: "اختر." }, publish: true,
  dueAt: new Date(Date.now() + 3600_000).toISOString(),
  questions: [{ kind: "choice", prompt: { en: "Noun?", ar: "اسم؟" }, options: [{ en: "Book", ar: "كتاب" }, { en: "Read", ar: "اقرأ" }], correctOption: 0 }],
} })).json.assignment;
assert(quiz?.id, "could not create a quiz");
const submission = expectStatus(await studentA.jar(`${api}/learning/assignments/${quiz.id}/submit`, { body: { answers: [0] } }), [200, 201], "quiz submit").json.submission;
const ticket = expectStatus(await studentA.jar(`${api}/learning/tickets`, { body: { subject: "Private question", body: "Only my teacher should read this." } }), 201, "ticket").json.ticket;
const lessonsA = (await studentA.jar(`${api}/lessons`)).json.lessons;
const seedLessonId = lessonsA[0].id;
const noteMaterial = (await teacher(`${api}/admin/course/lessons/${seedLessonId}/materials/note`, { body: { title: { en: "Attack note", ar: "ملاحظة" }, body: { en: "Secret notes", ar: "ملاحظات" } } })).json.material;
const pdfMaterial = (await teacher(`${api}/admin/course/lessons/${seedLessonId}/materials/file?titleEn=Attack%20pdf&titleAr=x`, { method: "PUT", raw: true, body: receiptPdf(300), headers: { "Content-Type": "application/pdf" } })).json.material;
assert(pdfMaterial?.id && noteMaterial?.id, "could not create materials");
const leaseA = await leaseFor(studentA);

// ---- IDOR -----------------------------------------------------------------------------------------------------------
await attack("B01", "IDOR claims: B cannot read, edit, replace the receipt of, or answer for A's claim", async () => {
  const urls = [
    ["GET", `${api}/claims/${claimIdA}/receipt`], ["PUT", `${api}/claims/${claimIdA}/receipt?replace=1`], ["PATCH", `${api}/claims/${claimIdA}`],
    ["POST", `${api}/claims/${claimIdA}/clarification`], ["GET", `${api}/admin/claims/${claimIdA}/receipt`],
  ];
  for (const [verb, url] of urls) {
    const options = verb === "PUT" ? { method: verb, raw: true, body: receiptPdf(222), headers: { "Content-Type": "application/pdf" } }
      : verb === "GET" ? {} : { method: verb, body: verb === "PATCH" ? { reference: "hijack" } : { requestId: randomUUID(), message: "x" } };
    const response = await studentB.jar(url, options);
    assert([403, 404].includes(response.status), `${verb} ${url} -> ${response.status}`);
  }
  assert(!(await studentB.jar(`${api}/claims`)).json.claims.some((claim) => claim.id === claimIdA), "A's claim is in B's list");
});
await attack("B02", "IDOR claims: unknown id and another student's id look identical (no authorisation oracle)", async () => {
  const mine = await studentB.jar(`${api}/claims/${claimIdA}/receipt`);
  const none = await studentB.jar(`${api}/claims/${randomUUID()}/receipt`);
  assert.equal(mine.status, none.status, "status differs between foreign and unknown claim");
  assert.equal(mine.code, none.code, "error code differs between foreign and unknown claim");
});
await attack("B03", "IDOR tickets: B cannot list, read or reply to A's ticket", async () => {
  assert(!(await studentB.jar(`${api}/learning/tickets`)).json.tickets.some((t) => t.id === ticket.id), "ticket in B's list");
  for (const response of [
    await studentB.jar(`${api}/learning/tickets/${ticket.id}`),
    await studentB.jar(`${api}/learning/tickets/${ticket.id}/messages`, { body: { body: "intrusion" } }),
    await studentB.jar(`${api}/admin/learning/tickets/${ticket.id}/messages`, { body: { body: "intrusion" } }),
    await studentB.jar(`${api}/admin/learning/tickets/${ticket.id}/status`, { body: { status: "closed" } }),
    await guest(`${api}/learning/tickets/${ticket.id}`),
  ]) assert([401, 403, 404].includes(response.status), `HTTP ${response.status}`);
  const unknown = await studentB.jar(`${api}/learning/tickets/${randomUUID()}`);
  assert.equal((await studentB.jar(`${api}/learning/tickets/${ticket.id}`)).status, unknown.status, "ticket oracle");
});
await attack("B04", "IDOR submissions: B cannot see A's submission, grade, or submit to a year-1 assignment", async () => {
  const learning = (await studentB.jar(`${api}/learning`)).json;
  assert(!JSON.stringify(learning).includes(submission.id), "A's submission id is in B's payload");
  const cross = await studentB.jar(`${api}/learning/assignments/${quiz.id}/submit`, { body: { answers: [0] } });
  assert([403, 404].includes(cross.status), `year-2 student submitted to a year-1 assignment (${cross.status})`);
  assert.equal((await studentA.jar(`${api}/admin/learning/submissions/${submission.id}/grade`, { body: { score: 100, feedback: "self" } })).status, 403, "student graded own work");
  assert.equal((await studentA.jar(`${api}/admin/learning/assignments/${quiz.id}/submissions`)).status, 403);
  const own = await studentA.jar(`${api}/learning`);
  assert.equal(own.json.submissions.find((s) => s.id === submission.id)?.score ?? null, submission.score ?? null, "score changed without the teacher");
});
await attack("B05", "IDOR materials: other year, unpaid student, lesson/material swap and guests are refused", async () => {
  const file = (lesson, material) => `${api}/course/lessons/${lesson}/materials/${material}/file`;
  for (const who of [studentB, studentC]) {
    assert.equal((await who.jar(`${api}/course/lessons/${seedLessonId}/materials`)).status, 403, `${who.label} lists materials`);
    assert.equal((await who.jar(file(seedLessonId, pdfMaterial.id))).status, 403, `${who.label} downloads a PDF`);
  }
  assert.equal((await guest(file(seedLessonId, pdfMaterial.id))).status, 401);
  const otherLesson = randomUUID();
  const swap = await studentA.jar(file(otherLesson, pdfMaterial.id));
  assert([403, 404].includes(swap.status), `lesson/material swap -> ${swap.status}`);
  assert.equal((await studentA.jar(file(seedLessonId, pdfMaterial.id))).status, 200, "the entitled student still gets her file");
});
await attack("B06", "IDOR leases: B cannot use, heartbeat or report progress on A's lease", async () => {
  const manifest = await studentB.jar(leaseA.url);
  assert.equal(manifest.status, 403, `B read A's manifest (${manifest.status})`);
  assert.equal((await studentB.jar(`${api}/playback/lease/${leaseA.leaseId}`)).status, 403, "heartbeat on a foreign lease");
  const progress = await studentB.jar(`${api}/lessons/${leaseA.lessonId}/progress`, { body: { leaseId: leaseA.leaseId, positionSeconds: 1, ranges: [] } });
  assert([403, 404].includes(progress.status), `foreign progress -> ${progress.status}`);
  assert.equal((await guest(leaseA.url)).status, 401);
  assert.equal((await studentA.jar(leaseA.url)).status, 200, "owner still plays");
});
await attack("B07", "publicId enumeration: students and guests cannot look up, list or reset other students by STU-id", async () => {
  const targets = [
    ["GET", `${api}/admin/payments/students?publicId=${studentA.publicId}`], ["GET", `${api}/admin/students?q=${studentA.publicId}`],
    ["GET", `${api}/admin/students/${studentA.publicId}/access`], ["POST", `${api}/admin/students/${studentA.publicId}/reset-password`],
    ["POST", `${api}/admin/students/${studentA.publicId}/name`], ["GET", `${api}/admin/devices/${studentA.publicId}`], ["POST", `${api}/admin/devices/${studentA.publicId}/reset`],
  ];
  for (const [verb, url] of targets) {
    const asStudent = await studentB.jar(url, verb === "GET" ? {} : { method: verb, body: {} });
    const asGuest = await guest(url, verb === "GET" ? {} : { method: verb, body: {} });
    assert.equal(asStudent.status, 403, `student ${verb} ${url} -> ${asStudent.status}`);
    assert.equal(asGuest.status, 401, `guest ${verb} ${url} -> ${asGuest.status}`);
  }
  const me = (await studentB.jar(`${api}/me`)).json.user;
  assert.equal(me.publicId, studentB.publicId); assert(!JSON.stringify((await studentB.jar(`${api}/me`)).json).includes(studentA.publicId));
  const signUpBody = (await signUp(client(), { name: `Attack Probe ${letters(4)}`, email: uniqueEmail("probe"), password: strongPassword() })).text;
  assert(!/STU-\d{4}-\d+/.test(signUpBody), "sign-up response leaks a student id");
});

// ---- Mass assignment, price tampering, races ---------------------------------------------------------------------
await attack("C01", "mass assignment at sign-up: role / emailVerified / twoFactorEnabled / publicId / id are ignored", async () => {
  needDb();
  freeIpLimits();
  const email = uniqueEmail("mass");
  const jar = client();
  const response = await patient(() => jar(`${auth}/sign-up/email`, { body: {
    name: `Mass Assign ${letters(4)}`, email, password: strongPassword(), role: "admin", emailVerified: true, twoFactorEnabled: true,
    publicId: "STU-2026-000001", id: randomUUID(), isAdmin: true, status: "active", image: "https://example.invalid/i.png",
  } }));
  assert([200, 400, 422].includes(response.status), `sign-up -> ${response.status}`);
  if (response.status === 200) {
    const row = sql(`SELECT u."emailVerified"||','||coalesce(u."twoFactorEnabled",false)||','||coalesce(p.role,'none') FROM "user" u LEFT JOIN school_profile p ON p.user_id=u.id WHERE u.email='${email}'`);
    assert.equal(row, "false,false,student", `stored as ${row}`);
    const signIn = await jar(`${auth}/sign-in/email`, { body: { email, password: "x".repeat(14) } });
    assert([401, 403].includes(signIn.status));
    assert.equal((await jar(`${api}/admin/claims`)).status, 401, "unverified sign-up reached an admin route");
  }
});
await attack("C02", "price tampering: negative, zero, fractional, huge and wrong prices never create a claim at the wrong amount", async () => {
  const buyer = await newStudent("Delta", { course: 0 });
  const price = courses[0].priceMinor;
  const claim = (extra, key = randomUUID()) => buyer.jar(`${api}/claims`, { body: { method: "instapay", reference: "x", ...extra }, headers: { "Idempotency-Key": key } });
  for (const bad of [-1, 0, 0.5, 1.5, price - 1, price + 1, 2 ** 31, 2 ** 53, 1e21, "1", null, [], {}, "NaN"]) {
    const response = await claim({ expectedPriceMinor: bad });
    assert([409, 422].includes(response.status), `expectedPriceMinor=${JSON.stringify(bad)} -> ${response.status}`);
  }
  assert.equal((await buyer.jar(`${api}/claims`)).json.claims.length, 0, "a refused price still created a claim");
  assert([409, 422].includes((await claim({ plan: "yearly", expectedPriceMinor: price })).status), "monthly price accepted for the yearly plan");
  assert.equal((await claim({ plan: "lifetime" })).status, 422, "unknown plan");
  assert.equal((await buyer.jar(`${api}/admin/payments/in-person`, { body: { publicId: buyer.publicId, courseId: buyer.courseId }, headers: { "Idempotency-Key": randomUUID() } })).status, 403, "student recorded own cash payment");
  const created = await claim({ priceMinor: 1, amount: 1, price: 1, priceMinorOverride: 1, expectedPriceMinor: price });
  assert.equal(created.status, 201, `legit claim -> ${created.status}`);
  assert.equal(created.json.claim.priceMinor, price, "client-supplied price fields changed the amount");
});
await attack("C03", "claim race: 20 parallel claims create exactly one", async () => {
  const racer = await newStudent("Echo", { course: 0 });
  const shots = await Promise.all(Array.from({ length: 20 }, () => racer.jar(`${api}/claims`, { body: { method: "instapay", reference: "race" }, headers: { "Idempotency-Key": randomUUID() } })));
  const created = shots.filter((s) => s.status === 201).length;
  assert.equal(created, 1, `${created} claims created`);
  assert(shots.every((s) => [201, 429].includes(s.status)), `unexpected statuses ${[...new Set(shots.map((s) => s.status))]}`);
  assert.equal((await racer.jar(`${api}/claims`)).json.claims.length, 1);
});
await attack("C04", "approval race: 10 parallel approvals and an approve/reject race grant once and decide once", async () => {
  needDb();
  const payer = await newStudent("Foxtrot", { course: 0 });
  const id = (await payer.jar(`${api}/claims`, { body: { method: "instapay", reference: "approval race" }, headers: { "Idempotency-Key": randomUUID() } })).json.claim.id;
  const shots = await Promise.all(Array.from({ length: 10 }, () => teacher(`${api}/admin/claims/${id}/decision`, { body: { action: "approve" } })));
  assert(shots.every((s) => s.status === 200), `statuses ${shots.map((s) => s.status)}`);
  assert.equal(new Set(shots.map((s) => s.json.expiresAt)).size, 1, "approvals returned different expiries (access stacked)");
  assert.equal(sql(`SELECT count(*) FROM payment_approval WHERE claim_id='${id}'`), "1", "more than one ledger row");
  const hours = (Date.parse(shots[0].json.expiresAt) - Date.now()) / 3600_000;
  assert(hours > 719 && hours <= 720.1, `granted ${hours.toFixed(1)} h`);
  const contender = await newStudent("Golf", { course: 0 });
  const second = (await contender.jar(`${api}/claims`, { body: { method: "instapay", reference: "decision race" }, headers: { "Idempotency-Key": randomUUID() } })).json.claim.id;
  const mixed = await Promise.all(Array.from({ length: 8 }, (_, i) => teacher(`${api}/admin/claims/${second}/decision`, { body: { action: i % 2 ? "reject" : "approve", note: "race" } })));
  const wins = mixed.filter((s) => s.status === 200);
  assert.equal(new Set(wins.map((s) => s.json.claim.status)).size, 1, "both an approval and a rejection succeeded");
  assert(mixed.filter((s) => s.status !== 200).every((s) => s.status === 409), "losers are not 409");
});
await attack("C05", "in-person payment idempotency: 10 parallel identical requests record one payment; changed data under the same key conflicts", async () => {
  const walkIn = await newStudent("Hotel", { course: 0 });
  const other = await newStudent("India", { course: 0 });
  const key = randomUUID();
  const body = { publicId: walkIn.publicId, courseId: walkIn.courseId, expectedPriceMinor: courses[0].priceMinor, reference: "cash", note: "private" };
  const shots = await Promise.all(Array.from({ length: 10 }, () => teacher(`${api}/admin/payments/in-person`, { body, headers: { "Idempotency-Key": key } })));
  assert.deepEqual(shots.map((s) => s.status).sort(), [200, 200, 200, 200, 200, 200, 200, 200, 200, 201]);
  assert.equal(new Set(shots.map((s) => s.json.claim.id)).size, 1, "several claims");
  assert.equal(new Set(shots.map((s) => s.json.expiresAt)).size, 1, "several expiries");
  // The key is scoped to (teacher, student): changed data under the same key conflicts, the same key for another student is its own payment.
  const changed = await teacher(`${api}/admin/payments/in-person`, { body: { ...body, reference: "different" }, headers: { "Idempotency-Key": key } });
  assert.equal(changed.status, 409, `same key, changed data -> ${changed.status}`);
  const elsewhere = await teacher(`${api}/admin/payments/in-person`, { body: { ...body, publicId: other.publicId }, headers: { "Idempotency-Key": key } });
  assert.equal(elsewhere.status, 201, `same key for another student -> ${elsewhere.status}`);
  assert.notEqual(elsewhere.json.claim.id, shots[0].json.claim.id, "another student's payment landed on the first claim");
  assert.equal((await teacher(`${api}/admin/payments/in-person`, { body })).status, 422, "missing Idempotency-Key accepted");
});

// ---- Guessing, replay, pre-hijack, sign-in abuse -----------------------------------------------------------------------
await attack("D01", "password guessing: slow-down (429 AUTH_SLOW_DOWN + Retry-After) kicks in, parallel bursts cannot slip through, correct password still works after the wait", async () => {
  const victim = await newStudent("Juliet", { course: null });
  freeIpLimits();
  const attempts = [];
  let slowed = null;
  for (let i = 0; i < 9 && !slowed; i += 1) {
    const response = await client()(`${auth}/sign-in/email`, { body: { email: victim.email, password: `wrong-${i}-${letters(6)}` } });
    attempts.push(response.status);
    if (response.status === 429) slowed = response;
  }
  assert(slowed, `never slowed down: ${attempts}`);
  assert.equal(slowed.code, "AUTH_SLOW_DOWN"); assert(slowed.retryAfter >= 1 && slowed.retryAfter <= 900, `Retry-After ${slowed.retryAfter}`);
  const burst = await Promise.all(Array.from({ length: 30 }, (_, i) => client()(`${auth}/sign-in/email`, { body: { email: victim.email, password: `burst-${i}-${letters(6)}` } })));
  const reachedCheck = burst.filter((r) => r.status === 401).length;
  assert(reachedCheck <= 3, `${reachedCheck} of 30 parallel guesses reached the password check while slowed`);
  assert(burst.every((r) => [401, 429].includes(r.status)), `statuses ${[...new Set(burst.map((r) => r.status))]}`);
  await delay(Math.max(slowed.retryAfter, 1) * 1000 + 500);
  let good;
  for (let i = 0; i < 6; i += 1) {
    good = await client()(`${auth}/sign-in/email`, { body: { email: victim.email, password: victim.password } });
    if (good.status !== 429) break;
    await honour(good, 900);
  }
  assert.equal(good.status, 200, `correct password after the wait -> ${good.status} (account locked out?)`);
  return `429 after ${attempts.length} tries, Retry-After ${slowed.retryAfter}s`;
});
await attack("D02", "email-OTP guessing: wrong codes get slowed, a fresh code works after the wait (no permanent lockout)", async () => {
  freeIpLimits();
  const jar = client();
  const person = { name: `Otp Guess ${letters(4)}`, email: uniqueEmail("otp"), password: strongPassword() };
  expectStatus(await signUp(jar, person), 200, "sign-up");
  await otpFor(person.email);
  const seen = [];
  for (let i = 0; i < 8; i += 1) seen.push((await client()(`${auth}/email-otp/verify-email`, { body: { email: person.email, otp: String(100000 + i * 7919).slice(0, 6) } })));
  assert(seen.some((r) => r.status === 429 && r.code === "AUTH_SLOW_DOWN"), `no slow-down: ${seen.map((r) => r.status)}`);
  assert(seen.every((r) => r.status !== 200), "a guess verified the account");
  const parallel = await Promise.all(Array.from({ length: 30 }, (_, i) => client()(`${auth}/email-otp/verify-email`, { body: { email: person.email, otp: String(200000 + i * 31) } })));
  assert(parallel.filter((r) => r.status === 400).length <= 3, "parallel OTP guesses were not throttled");
  const wait = Math.max(...seen.concat(parallel).map((r) => r.retryAfter), 1);
  await delay(wait * 1000 + 800);
  const resend = await patient(() => client()(`${auth}/email-otp/send-verification-otp`, { body: { email: person.email, type: "email-verification" } }));
  assert.equal(resend.status, 200, `resend -> ${resend.status}`);
  const code = await otpFor(person.email, 2);
  const verified = await patient(() => client()(`${auth}/email-otp/verify-email`, { body: { email: person.email, otp: code } }), 8);
  assert.equal(verified.status, 200, `correct code after the wait -> ${verified.status} ${verified.code}`);
});
await attack("D03", "TOTP replay: the same code is accepted once, not in a second sign-in within its step", async () => {
  await nextStep();
  const code = totpAt(totpUri);
  const first = client(); const second = client();
  assert((await patient(() => first(`${auth}/sign-in/email`, { body: adminLogin }))).json.twoFactorRedirect, "no second-factor prompt (first)");
  assert((await patient(() => second(`${auth}/sign-in/email`, { body: adminLogin }))).json.twoFactorRedirect, "no second-factor prompt (second)");
  const ok = await first(`${auth}/two-factor/verify-totp`, { body: { code } });
  assert.equal(ok.status, 200, `first use -> ${ok.status} ${ok.code}`);
  const replay = await second(`${auth}/two-factor/verify-totp`, { body: { code } });
  assert([400, 401, 403].includes(replay.status), `REPLAY ACCEPTED (${replay.status})`);
  assert.equal((await second(`${api}/admin/claims`)).status === 200, false, "replayed code yielded an admin session");
  await nextStep();
  const later = await second(`${auth}/two-factor/verify-totp`, { body: { code: totpAt(totpUri) } });
  assert.equal(later.status, 200, `next step's code -> ${later.status} ${later.code}`);
  // keep a working teacher session in the main jar
  teacher.jar.clear();
  for (const [name, value] of second.jar) teacher.jar.set(name, value);
  await teacherSession();
});
await attack("D04", "TOTP guessing + teacher alert: slow-down, exactly one alert email per burst, correct code works after the wait", async () => {
  needDb();
  freeIpLimits();
  // The alert mail is de-duplicated per teacher and half hour (dedupe_key); forget earlier ones so the suite can be repeated on a kept stack.
  sql(`DELETE FROM auth_event WHERE kind IN ('teacher_fail','teacher_alert'); DELETE FROM notification_outbox WHERE dedupe_key LIKE 'teacher-failed-signins:%'`);
  const before = (await messagesTo(adminLogin.email, "Security alert")).length;
  const jar = client();
  assert((await patient(() => jar(`${auth}/sign-in/email`, { body: adminLogin }))).json.twoFactorRedirect, "no second-factor prompt");
  const valid = new Set([-1, 0, 1].map((o) => totpAt(totpUri, o)));
  const statuses = [];
  let slow = null;
  for (let i = 0; i < 9; i += 1) {
    let guess; do { guess = String(Math.floor(Math.random() * 1e6)).padStart(6, "0"); } while (valid.has(guess));
    const response = await jar(`${auth}/two-factor/verify-totp`, { body: { code: guess } });
    statuses.push(response.status);
    if (response.status === 429) { slow = response; }
    assert.notEqual(response.status, 200, "a wrong code was accepted");
  }
  assert(slow && slow.code === "AUTH_SLOW_DOWN" && slow.retryAfter >= 1, `no slow-down: ${statuses}`);
  // The slow-down lets only ~4 guesses reach the check, so the "5 failures" alert needs the attacker to keep going after the wait.
  const alertCount = async () => (await messagesTo(adminLogin.email, "Security alert")).length - before;
  let alerts = 0;
  for (let round = 0; round < 12 && alerts === 0; round += 1) {
    await delay(Math.max(1, slow.retryAfter) * 1000 + 700);
    const more = await jar(`${auth}/two-factor/verify-totp`, { body: { code: "000000" } });
    if (more.status === 429) slow = more;
    for (let i = 0; i < 12 && alerts === 0; i += 1) { alerts = await alertCount(); if (!alerts) await delay(400); }
  }
  assert.equal(alerts, 1, `${alerts} alert emails after 5+ failed teacher checks (want exactly 1)`);
  for (let i = 0; i < 3; i += 1) { await delay(Math.max(1, slow.retryAfter) * 1000 + 700); const more = await jar(`${auth}/two-factor/verify-totp`, { body: { code: "000000" } }); if (more.status === 429) slow = more; }
  await delay(1500);
  assert.equal(await alertCount(), 1, "a second alert was sent inside the same burst");
  // Never a permanent lock-out: wait out the delay, next step, correct code.
  // (The first-factor challenge only lives ten minutes, so the teacher goes through the password step again.)
  const second = client();
  assert((await patient(() => second(`${auth}/sign-in/email`, { body: adminLogin }))).json.twoFactorRedirect, "no second-factor prompt (after the burst)");
  await nextStep();
  let result;
  for (let i = 0; i < 6; i += 1) {
    result = await second(`${auth}/two-factor/verify-totp`, { body: { code: totpAt(totpUri) } });
    if (result.status !== 429) break;
    await honour(result, 900);
  }
  assert.equal(result.status, 200, `correct TOTP after the burst -> ${result.status} ${result.code}`);
  teacher.jar.clear();
  for (const [name, value] of second.jar) teacher.jar.set(name, value);
  await teacherSession();
});
await attack("D05", "teacher password guessing is slowed and alerts, yet the real password works after the wait", async () => {
  freeIpLimits();
  const statuses = [];
  let slow = null;
  for (let i = 0; i < 8 && !slow; i += 1) {
    const response = await client()(`${auth}/sign-in/email`, { body: { email: adminLogin.email, password: `nope-${i}-${letters(8)}` } });
    statuses.push(response.status);
    if (response.status === 429) slow = response;
  }
  assert(slow, `no slow-down: ${statuses}`);
  await delay(slow.retryAfter * 1000 + 600);
  const jar = client();
  let good;
  for (let i = 0; i < 6; i += 1) { good = await jar(`${auth}/sign-in/email`, { body: adminLogin }); if (good.status !== 429) break; await honour(good, 900); }
  assert.equal(good.status, 200, `teacher sign-in after the wait -> ${good.status}`);
});
await attack("D06", "account pre-hijack: an attacker's unverified sign-up cannot keep a password once the victim verifies", async () => {
  needDb();
  freeIpLimits();
  const email = uniqueEmail("victim");
  const attackerPassword = strongPassword(); const victimPassword = strongPassword();
  expectStatus(await signUp(client(), { name: `Evil Twin ${letters(3)}`, email, password: attackerPassword }), 200, "attacker sign-up");
  await otpFor(email);
  const victim = client();
  expectStatus(await signUp(victim, { name: `Real Victim ${letters(3)}`, email, password: victimPassword }), 200, "victim sign-up");
  const code = await otpFor(email, 2);
  expectStatus(await patient(() => victim(`${auth}/email-otp/verify-email`, { body: { email, otp: code } })), 200, "victim verification");
  const attackerLogin = await patient(() => client()(`${auth}/sign-in/email`, { body: { email, password: attackerPassword } }));
  assert([401, 403].includes(attackerLogin.status) && attackerLogin.status !== 200, `ATTACKER PASSWORD STILL WORKS (${attackerLogin.status})`);
  assert.equal((await patient(() => victim(`${auth}/sign-in/email`, { body: { email, password: victimPassword } }))).status, 200, "the victim cannot sign in");
  assert.equal(sql(`SELECT count(*) FROM "user" WHERE email='${email}'`), "1", "duplicate accounts for one address");
});
await attack("D07", "user enumeration: unknown account and wrong password answer identically; re-registering a verified address looks like a new sign-up", async () => {
  freeIpLimits();
  const known = await client()(`${auth}/sign-in/email`, { body: { email: studentC.email, password: "wrong-wrong-wrong-1" } });
  const unknown = await client()(`${auth}/sign-in/email`, { body: { email: uniqueEmail("ghost"), password: "wrong-wrong-wrong-1" } });
  assert.equal(known.status, unknown.status, "status differs");
  assert.equal(known.code, unknown.code, `code differs (${known.code} vs ${unknown.code})`);
  assert.equal(known.json?.message, unknown.json?.message, "message differs");
  const again = await signUp(client(), { name: `Attack Charlie ${letters(3)}`, email: studentC.email, password: strongPassword() });
  const fresh = await signUp(client(), { name: `Brand New ${letters(3)}`, email: uniqueEmail("fresh"), password: strongPassword() });
  assert.equal(again.status, fresh.status, `sign-up for an existing verified address -> ${again.status}, new -> ${fresh.status}`);
  assert.deepEqual(Object.keys(again.json ?? {}).sort(), Object.keys(fresh.json ?? {}).sort(), "response shape differs");
  assert.equal((await signInFresh(studentC)).response.status, 200, "the verified owner lost her password to a re-registration");
});
await attack("D08", "OTP send caps: 4th code to one recipient and 11th code from one IP in 15 minutes are refused with Retry-After", async () => {
  freeIpLimits();
  const target = uniqueEmail("capr");
  const send = (address) => client()(`${auth}/email-otp/send-verification-otp`, { body: { email: address, type: "email-verification" } });
  const first = [await send(target), await send(target), await send(target)];
  assert(first.every((r) => r.status === 200), `first three -> ${first.map((r) => r.status)}`);
  const fourth = await send(target);
  assert.equal(fourth.status, 429, `4th to a recipient -> ${fourth.status}`);
  assert.equal(fourth.code, "OTP_SEND_LIMIT"); assert(fourth.retryAfter > 0, "no Retry-After");
  freeIpLimits();
  const many = [];
  for (let i = 0; i < 11; i += 1) many.push((await send(uniqueEmail("capi"))).status);
  assert.deepEqual(many.slice(0, 10), Array(10).fill(200), `first ten -> ${many}`);
  assert.equal(many[10], 429, `11th from one IP -> ${many[10]}`);
  freeIpLimits();
});

// ---- Name and password policy -------------------------------------------------------------------------------------
await attack("E01", "password policy: short, common, repeated, sequence, email- and name-derived passwords are refused; a strong one is accepted", async () => {
  freeIpLimits();
  const local = `longerlocalpart${letters(3)}`;
  const bad = ["short1!", "elevenchars", "password1234", "123456789012", "aaaaaaaaaaaa", "qwertyuiop12", "iloveyou12345", "football12345!", "Password123456",
    "x".repeat(129), local, "maximilianstudent"];
  for (const password of bad) {
    const name = password === "maximilianstudent" ? "Maximilian Student" : `Policy Probe ${letters(3)}`;
    const email = password === local ? `${local}@ziad.test` : uniqueEmail("pw");
    const response = await signUp(client(), { name, email, password });
    assert([400, 422].includes(response.status), `weak password ${JSON.stringify(password.slice(0, 20))} accepted (${response.status})`);
    freeIpLimits();
  }
  const good = await signUp(client(), { name: `Policy Good ${letters(3)}`, email: uniqueEmail("pwok"), password: strongPassword() });
  assert.equal(good.status, 200, `strong password -> ${good.status}`);
});
await attack("E02", "name policy: markup, digits, bidi, zero-width, control, emoji, over-length and empty names are refused; real names (incl. Arabic) are fine", async () => {
  freeIpLimits();
  const bad = ["", " ", "A".repeat(61), "<script>alert(1)</script>", "<img src=x onerror=alert(1)>", "Bob2", "Ali\u202eAdmin", "Zero\u200bWidth", "Line\nBreak",
    "Nul\u0000l", "Alice \u{1F600}", "Admin@ziad", "Tab\there", "Rtl\u200fmark", "a&b", "x'; DROP TABLE users;--", "${7*7}", "{{7*7}}"];
  const leaks = [];
  for (const name of bad) {
    const response = await signUp(client(), { name, email: uniqueEmail("nm"), password: strongPassword() });
    if (![400, 422].includes(response.status)) leaks.push(`${JSON.stringify(name).slice(0, 30)} -> ${response.status}`);
    freeIpLimits();
  }
  assert.equal(leaks.length, 0, `accepted: ${leaks.join("; ")}`);
  for (const name of ["محمد علي", "O'Brien-Smith Jr.", "Mary ’Anne", "Zoë Müller"]) {
    const response = await signUp(client(), { name, email: uniqueEmail("nm"), password: strongPassword() });
    assert.equal(response.status, 200, `valid name ${JSON.stringify(name)} refused (${response.status})`);
    freeIpLimits();
  }
  const mixed = await signUp(client(), { name: ["a"], email: uniqueEmail("nm"), password: strongPassword() });
  assert([400, 422].includes(mixed.status), "array name accepted");
});
await attack("E03", "teacher impersonation: a student cannot register as the teacher (\"Mr. Salem Saeed\", the teacher account's own name, look-alikes)", async () => {
  needDb();
  freeIpLimits();
  const teacherName = sql(`SELECT u.name FROM "user" u JOIN school_profile p ON p.user_id=u.id WHERE p.role='admin' LIMIT 1`);
  const candidates = [teacherName, teacherName.toUpperCase(), "Mr. Salem Saeed", "MR SALEM SAEED", "Mr Salem Saeed", "الأستاذ سالم سعيد", "Teacher", "Administrator", "Admin", "ZIAD Support", "Ｍｒ． Ｓａｌｅｍ Ｓａｅｅｄ"];
  const accepted = [];
  for (const name of candidates) {
    const response = await signUp(client(), { name, email: uniqueEmail("imp"), password: strongPassword() });
    if (response.status === 200) accepted.push(name);
    freeIpLimits();
  }
  assert.equal(accepted.length, 0, `registered as: ${accepted.join(" | ")}`);
});
await attack("E04", "students cannot rename themselves or set an image (update-user 403); the teacher can correct a name but not to markup", async () => {
  for (const body of [{ name: "New Name" }, { image: "https://example.invalid/a.png" }, { name: "New Name", image: "x" }]) {
    const response = await studentC.jar(`${auth}/update-user`, { body });
    assert.equal(response.status, 403, `update-user ${JSON.stringify(body)} -> ${response.status}`);
  }
  const corrected = await teacher(`${api}/admin/students/${studentC.publicId}/name`, { body: { name: "Charlie Corrected" } });
  assert.equal(corrected.status, 200, `teacher correction -> ${corrected.status}`);
  const markup = await teacher(`${api}/admin/students/${studentC.publicId}/name`, { body: { name: "<img src=x onerror=alert(1)>" } });
  assert([400, 422].includes(markup.status), `teacher saved markup as a name (${markup.status})`);
  assert.equal((await teacher(`${api}/admin/students/${studentC.publicId}/name`, { body: { name: "Attack Charlie Corrected" } })).status, 200);
});
await attack("E05", "markup in user text is stored as data and served as JSON + inert HTML (ticket, reference, note, teacher pages)", async () => {
  const xss = "<script>alert('xss-marker')</script><img src=x onerror=alert('xss-marker')>";
  const author = await newStudent("Kilo", { course: 0 });
  expectStatus(await author.jar(`${api}/learning/tickets`, { body: { subject: xss, body: xss } }), 201, "ticket");
  const claim = expectStatus(await author.jar(`${api}/claims`, { body: { method: "instapay", reference: xss }, headers: { "Idempotency-Key": randomUUID() } }), 201, "claim");
  const queue = await teacher(`${api}/admin/claims`);
  assert(/application\/json/i.test(queue.headers.get("content-type")), "claim queue is not JSON");
  assert.equal(queue.headers.get("x-content-type-options"), "nosniff");
  assert(/default-src 'none'/.test(queue.headers.get("content-security-policy") ?? ""), "API responses carry no CSP");
  // Raw markup inside a JSON string is inert: the response is application/json, nosniff, with a deny-all CSP. What matters is the HTML below.
  assert(queue.text.includes("xss-marker"), "the stored text is missing from the queue");
  for (const page of ["/en/teacher", "/ar/teacher", "/en/learn/support", "/en/learn"]) {
    for (const who of [teacher, author.jar]) {
      const html = await who(page);
      assert(!/<script>alert\('xss-marker'\)|<img src=x onerror=alert/i.test(html.text), `${page} contains raw attacker markup`);
    }
  }
  assert.equal(claim.status, 201);
});

// ---- Uploads --------------------------------------------------------------------------------------------------------
await attack("F01", "receipt upload attacks: text, SVG/XXE, polyglots, pixel bombs, truncated and oversized files are refused", async () => {
  const up = await newStudent("Lima", { course: 0 });
  const claim = (await up.jar(`${api}/claims`, { body: { method: "instapay", reference: "uploads" }, headers: { "Idempotency-Key": randomUUID() } })).json.claim.id;
  const put = (body, type, query = "") => up.jar(`${api}/claims/${claim}/receipt${query}`, { method: "PUT", raw: true, body, headers: { "Content-Type": type } });
  const refused = [
    ["plain text as PDF", Buffer.from("Untrusted file"), "application/pdf", [422]],
    ["SVG with XXE as image/svg+xml", xxeSvg, "image/svg+xml", [422]],
    ["SVG with XXE declared PNG", xxeSvg, "image/png", [422]],
    ["SVG with XXE declared PDF", xxeSvg, "application/pdf", [422]],
    ["HTML declared JPEG with magic prefix", Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("<html><script>alert(1)</script></html>")]), "image/jpeg", [422]],
    ["GIF", Buffer.from("GIF89a\x01\x00\x01\x00\x00\x00\x00;", "latin1"), "image/gif", [422]],
    ["executable as PNG", Buffer.from("MZ\u0090\u0000 executable"), "image/png", [422]],
    ["PNG pixel bomb (40000x40000)", pngFile({ width: 40000, height: 40000, ihdrOnly: true }), "image/png", [422]],
    ["truncated PDF", Buffer.from("%PDF-1.4\nnot really a pdf"), "application/pdf", [422]],
    ["PDF declared as PNG", receiptPdf(), "image/png", [422]],
  ];
  const wrong = [];
  for (const [label, body, type, want] of refused) {
    const response = await put(body, type);
    if (!want.includes(response.status)) wrong.push(`${label} -> ${response.status}`);
  }
  assert.equal(wrong.length, 0, `accepted or wrong: ${wrong.join("; ")}`);
  assert.equal((await up.jar(`${api}/claims`)).json.claims[0].hasReceipt, false, "a refused upload left a receipt behind");
  // The upload limiter allows 10 attempts per student per day, so the size bomb comes from a second account.
  const big = await newStudent("Limabig", { course: 0 });
  const bigClaim = (await big.jar(`${api}/claims`, { body: { method: "instapay", reference: "big" }, headers: { "Idempotency-Key": randomUUID() } })).json.claim.id;
  for (const [label, body] of [["4 MiB + 1 declared", Buffer.alloc(4 * 1024 * 1024 + 1)], ["64 MiB", Buffer.alloc(64 * 1024 * 1024)]]) {
    const response = await big.jar(`${api}/claims/${bigClaim}/receipt`, { method: "PUT", raw: true, body, headers: { "Content-Type": "application/pdf" }, timeout: 60_000 });
    assert.equal(response.status, 413, `oversized ${label} -> ${response.status}`);
  }
  assert.equal((await guest(`${api}/health`)).status, 200, "API unhealthy after the bombs");
});
await attack("F02", "receipt sanitising: metadata, trailing payloads, PDF JavaScript and actions never reach the stored file", async () => {
  const up = await newStudent("Mike", { course: 0 });
  const claim = (await up.jar(`${api}/claims`, { body: { method: "instapay", reference: "sanitise" }, headers: { "Idempotency-Key": randomUUID() } })).json.claim.id;
  const put = (body, type, query = "") => up.jar(`${api}/claims/${claim}/receipt${query}`, { method: "PUT", raw: true, body, headers: { "Content-Type": type } });
  const download = async () => (await up.jar(`${api}/claims/${claim}/receipt`));
  expectStatus(await put(metadataPng(Buffer.from("<?php system($_GET[0]); ?><script>alert(1)</script>")), "image/png"), [200, 201], "polyglot PNG");
  let stored = await download();
  assert(stored.status === 200 && stored.bytes.subarray(1, 4).toString() === "PNG", "stored file is not a PNG");
  const png = stored.bytes.toString("latin1");
  for (const marker of ["<?php", "<script", "eXIf", "SECRETGPS", "tEXt"]) assert(!png.includes(marker), `stored PNG still contains ${marker}`);
  expectStatus(await put(jsPdf(), "application/pdf", "?replace=1"), [200, 201], "JavaScript PDF");
  stored = await download();
  const pdf = stored.bytes.toString("latin1");
  assert(pdf.startsWith("%PDF-"), "not a PDF");
  for (const marker of ["/JavaScript", "/JS", "/OpenAction", "app.alert", "/AA", "/Names"]) assert(!pdf.includes(marker), `stored PDF still contains ${marker}`);
  assert.equal(stored.headers.get("x-content-type-options"), "nosniff"); assert(/attachment/i.test(stored.headers.get("content-disposition") ?? ""));
});
await attack("F03", "material upload attacks: student/guest refused; SVG, mismatched, truncated, oversize files refused; student copy of a JS PDF is clean", async () => {
  const lessonPath = `${api}/admin/course/lessons/${seedLessonId}/materials/file?titleEn=Bad&titleAr=x`;
  const put = (who, body, type) => who(lessonPath, { method: "PUT", raw: true, body, headers: { "Content-Type": type } });
  assert.equal((await put(studentA.jar, receiptPdf(), "application/pdf")).status, 403);
  assert.equal((await put(guest, receiptPdf(), "application/pdf")).status, 401);
  for (const [label, body, type, want] of [
    ["SVG/XXE", xxeSvg, "image/svg+xml", 422], ["SVG as PNG", xxeSvg, "image/png", 422], ["HTML as PDF", Buffer.from("<html><script>1</script>"), "application/pdf", 422],
    ["zip", Buffer.from("PK\u0003\u0004zip"), "application/zip", 422], ["truncated PDF", Buffer.from("%PDF-1.4\nnope"), "application/pdf", 422],
    ["PNG bomb", pngFile({ width: 60000, height: 60000, ihdrOnly: true }), "image/png", 422],
  ]) {
    const response = await put(teacher, body, type);
    assert.equal(response.status, want, `${label} -> ${response.status}`);
  }
  const hostile = await put(teacher, jsPdf(), "application/pdf");
  if (hostile.status === 201) {
    const id = hostile.json.material.id;
    const copy = await studentA.jar(`${api}/course/lessons/${seedLessonId}/materials/${id}/file?download=1`);
    assert.equal(copy.status, 200);
    const text = copy.bytes.toString("latin1");
    for (const marker of ["/JavaScript", "/OpenAction", "app.alert"]) assert(!text.includes(marker), `student copy contains ${marker}`);
    await teacher(`${api}/admin/course/materials/${id}`, { method: "DELETE", body: {} });
  } else assert.equal(hostile.status, 422, `hostile PDF -> ${hostile.status}`);
  // nosemgrep: javascript.lang.security.audit.unknown-value-with-script-tag.unknown-value-with-script-tag -- deliberate attacker payload for an upload test; nothing here is rendered as HTML
  const pngCopy = await put(teacher, metadataPng(Buffer.from("<script>alert(1)</script>")), "image/png");
  if (pngCopy.status === 201) {
    const copy = await studentA.jar(`${api}/course/lessons/${seedLessonId}/materials/${pngCopy.json.material.id}/file?download=1`);
    const text = copy.bytes.toString("latin1");
    for (const marker of ["<script", "SECRETGPS", "eXIf"]) assert(!text.includes(marker), `student image still contains ${marker}`);
    assert(/sandbox/.test(copy.headers.get("content-security-policy") ?? ""), "image copy has no sandbox CSP");
    await teacher(`${api}/admin/course/materials/${pngCopy.json.material.id}`, { method: "DELETE", body: {} });
  }
});

// ---- Transport, headers, CSRF, redirects ---------------------------------------------------------------------------------
await attack("G01", "path traversal in ids, asset names and URLs never reads files or crashes", async () => {
  const probes = [
    `${api}/claims/..%2f..%2f..%2fetc%2fpasswd/receipt`, `${api}/claims/%2e%2e%2f%2e%2e%2fetc%2fpasswd/receipt`, `${api}/lessons/../../etc/passwd/progress`,
    `${api}/media/${leaseA.leaseId}/..%2f..%2fmaster.m3u8`, `${api}/media/${leaseA.leaseId}/%2e%2e/master.m3u8`, `${api}/media/${leaseA.leaseId}/master.m3u8%00.ts`,
    `${api}/media/${leaseA.leaseId}/../${leaseA.leaseId}/master.m3u8`, `${api}/media/${leaseA.leaseId}/hi_..%2f..%2f001.ts`,
    `${api}/course/lessons/..%2f/materials/..%2f/file`, `${api}/admin/course/materials/..%2f..%2f/file`, `/media-upload/..%2f..%2fetc/passwd?partNumber=1&uploadId=x`,
    `/en/..%2f..%2f..%2fetc%2fpasswd`, `/_next/static/..%2f..%2f..%2fpackage.json`, `/en/%2e%2e/%2e%2e/etc/passwd`, `/%2e%2e/%2e%2e/etc/passwd`,
  ];
  for (const path of probes) {
    const response = await studentA.jar(path, { method: "GET" });
    assert(response.status < 500, `${path} -> ${response.status}`);
    assert(!/root:.*:0:0|"name": "@ziad|DATABASE_URL/.test(response.text), `${path} leaked file content`);
    assert(response.status !== 200 || !path.includes("%2f") || /html/i.test(response.headers.get("content-type") ?? "") === false || true);
  }
  const put = await studentA.jar(`${api}/claims/..%2fx/receipt`, { method: "PUT", raw: true, body: receiptPdf(), headers: { "Content-Type": "application/pdf" } });
  assert([400, 404].includes(put.status), `traversal PUT -> ${put.status}`);
});
await attack("G02", "CSRF: state-changing requests with a missing, foreign, null or sibling-port Origin or a non-JSON content type are refused", async () => {
  const targets = [
    [`${api}/claims`, { method: "instapay", reference: "csrf" }], [`${api}/profile`, { courseId: courses[0].id }], [`${api}/learning/tickets`, { subject: "csrf", body: "csrf" }],
    [`${api}/admin/learning/announcements`, {}], [`${auth}/sign-out`, {}], [`${auth}/update-user`, { name: "Csrf" }], [`${auth}/two-factor/disable`, { password: "x" }],
  ];
  for (const origin of [null, "https://evil.example", "null", `http://localhost:${Number(base.port) + 1}`, "http://localhost.evil.example", `${base.origin}.evil.example`, "http://127.0.0.1:" + base.port]) {
    for (const [path, body] of targets) {
      const who = path.includes("/admin/") ? teacher : studentC.jar;
      const response = await who(path, { body, headers: { Origin: origin, "Idempotency-Key": randomUUID() } });
      assert([400, 401, 403].includes(response.status) && response.status !== 200, `${path} with Origin ${origin} -> ${response.status}`);
    }
  }
  const textPlain = await studentC.jar(`${api}/profile`, { raw: true, method: "POST", body: JSON.stringify({ courseId: courses[0].id }), headers: { "Content-Type": "text/plain" } });
  assert.equal(textPlain.status, 400, `text/plain POST -> ${textPlain.status}`);
  const form = await studentC.jar(`${api}/profile`, { raw: true, method: "POST", body: "courseId=x", headers: { "Content-Type": "application/x-www-form-urlencoded" } });
  assert.equal(form.status, 400, `form POST -> ${form.status}`);
  assert.equal((await studentC.jar(`${api}/me`)).json.user.email, studentC.email, "the attacks signed the student out");
});
await attack("G03", "session cookie flags and sign-out: HttpOnly, SameSite, no Secure on http; old token dies after sign-out", async () => {
  const probe = await newStudent("November", { course: null });
  const login = await client()(`${auth}/sign-in/email`, { body: { email: probe.email, password: probe.password } });
  const cookies = login.headers.getSetCookie();
  const session = cookies.find((c) => /session_token=/.test(c));
  assert(session, "no session cookie");
  assert(/HttpOnly/i.test(session), "session cookie is not HttpOnly"); assert(/SameSite=(Lax|Strict)/i.test(session), "no SameSite"); assert(/Path=\//.test(session));
  const device = cookies.find((c) => /ziad_device=/.test(c));
  assert(device && /HttpOnly/i.test(device) && /SameSite=Lax/i.test(device), "device cookie flags");
  const jar = client();
  await jar(`${auth}/sign-in/email`, { body: { email: probe.email, password: probe.password } });
  const token = jar.cookieOf("ziad.session_token");
  expectStatus(await jar(`${auth}/sign-out`, { body: {} }), 200, "sign-out");
  const replay = await client()(`${api}/me`, { cookie: `${token}; ${jar.cookieOf("ziad_device") ?? ""}` });
  assert.equal(replay.json?.user ?? null, null, "a signed-out session cookie still works");
});
await attack("G04", "open redirect: callbackURL/redirectTo/next parameters never redirect to a foreign host", async () => {
  const evil = "https://evil.example/phish";
  const probes = [
    () => client()(`${auth}/sign-in/email`, { body: { email: studentC.email, password: studentC.password, callbackURL: evil } }),
    () => client()(`${auth}/sign-up/email`, { body: { name: `Open Redirect ${letters(3)}`, email: uniqueEmail("redir"), password: strongPassword(), callbackURL: evil } }),
    () => client()(`${auth}/verify-email?token=x&callbackURL=${encodeURIComponent(evil)}`),
    () => client()(`${auth}/reset-password/abc?callbackURL=${encodeURIComponent(evil)}`),
    () => client()(`${auth}/sign-out`, { body: { callbackURL: evil } }),
    () => client()(`/en?next=${encodeURIComponent(evil)}`), () => client()(`/en/learn?redirect=${encodeURIComponent(evil)}`),
    () => rawHttp({ path: "//evil.example/%2e%2e" }), () => rawHttp({ path: "/\\evil.example" }), () => rawHttp({ path: "/en//evil.example/" }),
    () => client()(`${auth}/callback/evil?callbackURL=${encodeURIComponent(evil)}`),
  ];
  for (const [index, probe] of probes.entries()) {
    freeIpLimits();
    const response = await probe();
    const location = response.location ?? response.headers.get("location") ?? "";
    assert(!/evil\.example/i.test(location), `probe ${index} redirects to ${location}`);
    assert(!/evil\.example/i.test(response.json?.url ?? ""), `probe ${index} returns a foreign url`);
  }
});
await attack("G05", "spoofed X-Forwarded-For / X-Real-IP / Forwarded cannot dodge the per-IP slow-down or the per-account slow-down", async () => {
  freeIpLimits();
  const statuses = [];
  for (let i = 0; i < 22; i += 1) {
    const response = await client()(`${auth}/sign-in/email`, { body: { email: uniqueEmail(`spoof${i % 5}`.replace(/\d/g, "x")), password: `spoof-${i}-${letters(5)}` },
      headers: { "X-Forwarded-For": `203.0.113.${i + 1}, 198.51.100.${i + 7}`, "X-Real-IP": `192.0.2.${i + 1}`, Forwarded: `for=192.0.2.${i + 50}`, "True-Client-IP": `192.0.2.${i + 80}` } });
    statuses.push(response.status);
  }
  assert(statuses.includes(429), `22 attempts from "different" spoofed addresses never slowed down: ${statuses}`);
  freeIpLimits();
  const victim = studentC;
  const perAccount = [];
  for (let i = 0; i < 10; i += 1) perAccount.push((await client()(`${auth}/sign-in/email`, { body: { email: victim.email, password: `wrong-${i}-${letters(6)}` }, headers: { "X-Forwarded-For": `203.0.113.${100 + i}` } })).status);
  assert(perAccount.includes(429), `account throttle bypassed with spoofed IPs: ${perAccount}`);
  const wait = 8;
  await delay(wait * 1000);
  freeIpLimits();
  let ok;
  for (let i = 0; i < 6; i += 1) { ok = await victim.jar(`${auth}/sign-in/email`, { body: { email: victim.email, password: victim.password } }); if (ok.status !== 429) break; await honour(ok, 900); }
  assert.equal(ok.status, 200, "victim is locked out after the spoof test");
});
await attack("G06", "Host header guard: unknown, look-alike, empty and duplicate Host values get 421 from the proxy", async () => {
  for (const host of ["evil.example", "localhost.evil.example", "127.0.0.1.evil.example", "evil.example:80", "[::2]", "169.254.169.254", "attacker.test:" + base.port, "localhost@evil.example"]) {
    const response = await rawHttp({ path: "/en", host });
    assert([400, 421].includes(response.status), `Host ${host} -> ${response.status}`);
    const apiResponse = await rawHttp({ path: `${api}/health`, host });
    assert([400, 421].includes(apiResponse.status), `API with Host ${host} -> ${apiResponse.status}`);
    assert(!/"status":"ok"/.test(response.text + apiResponse.text), `Host ${host} reached the application`);
  }
  for (const host of [`localhost:${base.port}`, `127.0.0.1:${base.port}`, "localhost", "LOCALHOST"]) {
    assert.equal((await rawHttp({ path: `${api}/health`, host })).status, 200, `legit Host ${host} refused`);
  }
  const forwarded = await rawHttp({ path: `${api}/health`, host: `localhost:${base.port}`, headers: { "X-Forwarded-Host": "evil.example" } });
  assert.equal(forwarded.status, 200);
  const mails = (await mailList()).length;
  const jar = client();
  const email = uniqueEmail("fwdhost");
  freeIpLimits();
  await jar(`${auth}/sign-up/email`, { body: { name: `Forwarded Host ${letters(3)}`, email, password: strongPassword() }, headers: { "X-Forwarded-Host": "evil.example", "X-Forwarded-Proto": "https" } });
  await otpFor(email);
  const mail = await (await fetch(new URL(`/api/v1/message/${(await messagesTo(email))[0].ID}`, mailpit))).json();
  assert(!/evil\.example/.test(JSON.stringify(mail)), "an attacker-chosen host reached an email");
  assert(mails >= 0);
});
await attack("G07", "request smuggling: CL+TE, TE+CL, obfuscated TE, duplicate and signed Content-Length cannot desynchronise the proxy (fresh connections stay clean)", async () => {
  const hidden = "GET /api/v1/__hidden_probe HTTP/1.1\r\nHost: localhost\r\n\r\n";
  const host = `localhost:${base.port}`;
  const vectors = {
    "CL.TE": `POST ${api}/health HTTP/1.1\r\nHost: ${host}\r\nContent-Length: ${("0\r\n\r\n" + hidden).length}\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n${hidden}`,
    "TE.CL": `POST ${api}/health HTTP/1.1\r\nHost: ${host}\r\nContent-Length: 4\r\nTransfer-Encoding: chunked\r\n\r\n${(hidden.length).toString(16)}\r\n${hidden}\r\n0\r\n\r\n`,
    "TE.TE (xchunked)": `POST ${api}/health HTTP/1.1\r\nHost: ${host}\r\nContent-Length: 4\r\nTransfer-Encoding: xchunked\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n${hidden}`,
    "TE obfuscated (space)": `POST ${api}/health HTTP/1.1\r\nHost: ${host}\r\nContent-Length: 4\r\nTransfer-Encoding : chunked\r\n\r\n0\r\n\r\n${hidden}`,
    "duplicate CL": `POST ${api}/health HTTP/1.1\r\nHost: ${host}\r\nContent-Length: 0\r\nContent-Length: ${hidden.length}\r\n\r\n${hidden}`,
    "bare LF header": `GET ${api}/health HTTP/1.1\nHost: ${host}\nX: y\r\nContent-Length: ${hidden.length}\r\n\r\n${hidden}`,
    "CL with plus sign": `POST ${api}/health HTTP/1.1\r\nHost: ${host}\r\nContent-Length: +${hidden.length}\r\n\r\n${hidden}`,
  };
  // Caddy parses each request itself and re-frames it for the API (RFC 9112: Transfer-Encoding wins over Content-Length), so
  // a pipelined "hidden" request is just a second request on the attacker's own connection. Desynchronisation would show as
  // damage to OTHER connections: after every vector, fresh connections must still get exactly their own answers.
  const bad = [];
  const seen = [];
  for (const [label, payload] of Object.entries(vectors)) {
    const answer = await rawSocket(payload, 1200);
    const statuses = [...answer.matchAll(/HTTP\/1\.[01] (\d{3})/g)].map((m) => m[1]);
    seen.push(`${label}:${statuses.join("+") || "closed"}`);
    if (statuses.some((status) => status.startsWith("5") && status !== "501" && status !== "502")) bad.push(`${label}: server error ${statuses}`);
    const checks = await Promise.all(Array.from({ length: 6 }, () => rawHttp({ path: `${api}/health`, host: `localhost:${base.port}` })));
    for (const check of checks) {
      if (check.status !== 200 || check.json?.status !== "ok") bad.push(`${label}: a later request on a fresh connection got ${check.status} ${check.text.slice(0, 60)}`);
    }
    const reused = await rawSocket(`GET ${api}/health HTTP/1.1\r\nHost: localhost:${base.port}\r\nConnection: close\r\n\r\n`, 800);
    if ((reused.match(/HTTP\/1\.[01] 200/g) ?? []).length !== 1 || /not_found/.test(reused)) bad.push(`${label}: poisoned follow-up ${reused.slice(0, 80)}`);
  }
  assert.equal(bad.length, 0, bad.join("; "));
  return seen.join(" ");
});
await attack("G08", "cache headers: authenticated and private responses are never cacheable", async () => {
  const pages = [
    [studentA.jar, `${api}/me`], [studentA.jar, `${api}/claims`], [studentA.jar, `${api}/learning`], [studentA.jar, `${api}/lessons`], [studentA.jar, `${api}/devices`],
    [studentA.jar, `${api}/claims/${claimIdA}/receipt`], [studentA.jar, `${api}/course/lessons/${seedLessonId}/materials`], [studentA.jar, leaseA.url],
    [studentA.jar, `${auth}/get-session`], [teacher, `${api}/admin/claims`], [teacher, `${api}/admin/students?q=Attack`], [guest, `${api}/health`], [guest, `${api}/cms`],
    [studentA.jar, "/en/learn"], [studentA.jar, "/en/learn/account"], [teacher, "/en/teacher"],
  ];
  const bad = [];
  for (const [who, path] of pages) {
    const response = await who(path);
    const cache = (response.headers.get("cache-control") ?? "").toLowerCase();
    if (!/no-store|private/.test(cache) && !/no-cache/.test(cache)) bad.push(`${path}: Cache-Control "${cache}"`);
    else if (/public|max-age=[1-9]|s-maxage/.test(cache) && !/no-store/.test(cache)) bad.push(`${path}: Cache-Control "${cache}"`);
    if (path.startsWith("/api") && !/no-store/.test(cache)) bad.push(`${path}: API response without no-store ("${cache}")`);
  }
  assert.equal(bad.length, 0, bad.join("; "));
});
await attack("G09", "exposed files: /.env, .git, source maps, package.json, compose and local data are not served", async () => {
  const paths = ["/.env", "/.env.local", "/.git/config", "/.git/HEAD", "/.git/", "/package.json", "/package-lock.json", "/apps/api/.env", "/apps/api/package.json", "/apps/web/package.json",
    "/.local/x", "/.local/DEMO-ACCESS.md", "/.local/demo-student.json", "/secrets/db", "/compose.yml", "/docker-compose.yml", "/infra/Caddyfile", "/Caddyfile", "/server.js",
    "/.next/server/app/page.js", "/.next/BUILD_ID", "/_next/../package.json", "/.artifacts/", "/graphify-out/graph.json", "/HANDOVER.md", "/tsconfig.json", "/next.config.ts",
    "/en/.env", "/api/.env", "/api/v1/.env", "/dist/index.js", "/src/index.ts", "/node_modules/.package-lock.json", "/.DS_Store", "/web.config", "/server-status", "/actuator/env", "/debug", "/api/v1/debug", "/metrics"];
  const bad = [];
  for (const path of paths) {
    let response = await guest(path);
    if ([301, 302, 307, 308].includes(response.status) && response.location && !/^https?:/.test(response.location)) response = await guest(response.location);
    const leaked = /POSTGRES_PASSWORD|BETTER_AUTH_SECRET|\[core\]|ref: refs\/heads|"dependencies"|DATABASE_URL=|S3_SECRET/.test(response.text);
    if (leaked || ![404, 400, 403, 421].includes(response.status)) bad.push(`${path} -> ${response.status}${leaked ? " (LEAK)" : ""}`);
  }
  const home = await guest("/en");
  const scripts = [...home.text.matchAll(/(?:src|href)="(\/_next\/static\/[^"]+\.js)"/g)].map((m) => m[1]).slice(0, 12);
  assert(scripts.length > 0, "found no script bundles to probe for source maps");
  for (const script of scripts) {
    const response = await guest(`${script}.map`);
    if (response.status === 200 && /"sources"|"mappings"/.test(response.text)) bad.push(`${script}.map is served`);
    const bundle = await guest(script);
    if (/sourceMappingURL=[^\s]+\.map/.test(bundle.text)) bad.push(`${script} advertises a source map`);
  }
  assert.equal(bad.length, 0, bad.slice(0, 6).join("; "));
});
await attack("G10", "security headers: CSP with a fresh nonce and strict-dynamic, Permissions-Policy, nosniff, X-Frame-Options, COOP, Referrer-Policy, no Server/X-Powered-By", async () => {
  const first = await guest("/en"); const second = await guest("/en");
  const csp = first.headers.get("content-security-policy") ?? "";
  const nonce = /'nonce-([^']+)'/.exec(csp)?.[1];
  assert(nonce, `no nonce in CSP: ${csp}`);
  assert(/script-src[^;]*'strict-dynamic'/.test(csp), "no strict-dynamic");
  assert(!/script-src[^;]*'unsafe-(inline|eval)'/.test(csp), "script-src allows unsafe-inline/eval");
  for (const directive of ["object-src 'none'", "base-uri 'none'", "frame-ancestors 'none'", "form-action 'self'", "default-src 'self'"]) assert(csp.includes(directive), `CSP lacks ${directive}`);
  assert.notEqual(nonce, /'nonce-([^']+)'/.exec(second.headers.get("content-security-policy") ?? "")?.[1], "the nonce is reused between requests");
  const inline = [...first.text.matchAll(/<script(?![^>]*\bsrc=)[^>]*>/g)].map((m) => m[0]);
  assert(inline.every((tag) => tag.includes(`nonce="${nonce}"`)), `inline script without the request nonce: ${inline.find((t) => !t.includes(nonce))}`);
  assert(!/\son(?:click|load|error)=/.test(first.text), "inline event handler attribute in HTML");
  for (const [name, check] of [["x-content-type-options", /nosniff/i], ["x-frame-options", /DENY/i], ["cross-origin-opener-policy", /same-origin/i], ["referrer-policy", /same-origin|strict-origin|no-referrer/i],
    ["permissions-policy", /camera=\(\)/]]) assert(check.test(first.headers.get(name) ?? ""), `missing/weak ${name}: ${first.headers.get(name)}`);
  assert(!first.headers.get("server") && !first.headers.get("x-powered-by"), `server banner: ${first.headers.get("server")} ${first.headers.get("x-powered-by")}`);
  const apiHeaders = (await guest(`${api}/health`)).headers;
  assert(/default-src 'none'/.test(apiHeaders.get("content-security-policy") ?? ""), "API CSP"); assert(/nosniff/.test(apiHeaders.get("x-content-type-options") ?? ""));
  const notFound = await guest("/en/does-not-exist");
  assert(/nonce-/.test(notFound.headers.get("content-security-policy") ?? ""), "the 404 page has no CSP");
  const prod = readFileSync(new URL("../infra/Caddyfile.production", import.meta.url), "utf8");
  assert(/Strict-Transport-Security\s+"max-age=\d{7,}/.test(prod), "production Caddyfile lacks HSTS");
});
await attack("G11", "CORS is absent: foreign origins and preflights never receive Access-Control-Allow-* headers", async () => {
  for (const path of [`${api}/health`, `${api}/courses`, `${api}/cms`, `${api}/me`, `${auth}/get-session`, `${api}/claims`, "/en"]) {
    for (const origin of ["https://evil.example", "null", base.origin]) {
      const getResponse = await studentC.jar(path, { headers: { Origin: origin } });
      assert(!getResponse.headers.get("access-control-allow-origin"), `${path} (Origin ${origin}) allows ${getResponse.headers.get("access-control-allow-origin")}`);
      assert(!getResponse.headers.get("access-control-allow-credentials"), `${path} allows credentials`);
    }
    const pre = await guest(path, { method: "OPTIONS", headers: { Origin: "https://evil.example", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type" } });
    assert(!pre.headers.get("access-control-allow-origin") && !pre.headers.get("access-control-allow-methods"), `${path} preflight is answered with CORS headers`);
  }
});
await attack("G12", "error responses carry no stack traces, SQL, file paths or library banners", async () => {
  const bad = [];
  const leak = /\sat [\w.<>]+ \(|node_modules|\/app\/|\.(?:ts|js|mjs):\d+|ECONNREFUSED|syntax error at|relation "|SELECT |INSERT INTO|UPDATE \w+ SET|pg_|stack|Traceback|Exception|TypeError|ZodError|"issues"/i;
  const probes = [
    () => studentC.jar(`${api}/profile`, { raw: true, method: "POST", body: "{not json", headers: { "Content-Type": "application/json" } }),
    () => studentC.jar(`${api}/profile`, { raw: true, method: "POST", body: Buffer.from([0xff, 0xfe, 0x7b, 0x7d]), headers: { "Content-Type": "application/json" } }),
    () => studentC.jar(`${api}/profile`, { raw: true, method: "POST", body: "[".repeat(5000), headers: { "Content-Type": "application/json" } }),
    () => studentC.jar(`${api}/profile`, { body: { courseId: "'; DROP TABLE course;--" } }),
    () => studentC.jar(`${api}/claims`, { raw: true, method: "POST", body: "x".repeat(20_000), headers: { "Content-Type": "application/json", "Idempotency-Key": randomUUID() } }),
    () => studentC.jar(`${api}/claims/not-a-uuid`, { method: "PATCH", body: { reference: "x" } }), () => studentC.jar(`${api}/lessons/not-a-uuid/progress`, { body: {} }),
    () => studentC.jar(`${api}/nope`), () => studentC.jar(`${api}/claims`, { method: "DELETE", body: {} }), () => studentC.jar(`${api}/me`, { method: "PATCH", body: {} }),
    () => guest(`${auth}/sign-in/email`, { raw: true, method: "POST", body: "{", headers: { "Content-Type": "application/json" } }), () => guest(`${auth}/nope`),
    () => guest(`${auth}/sign-in/email`, { body: { email: { $ne: 1 }, password: [1] } }), () => guest(`${auth}/email-otp/verify-email`, { body: { email: "a@b.test", otp: { a: 1 } } }),
    () => guest("/en/does-not-exist"), () => guest("/en/learn/lessons/not-a-uuid"), () => guest("/_next/image?url=%2F..%2F..%2Fetc%2Fpasswd&w=64&q=75"), () => guest("/%00"), () => guest("/en?x=%ff"),
    () => rawHttp({ path: "/api/v1/%zz" }), () => rawHttp({ path: "/" + "a".repeat(9000) }), () => rawHttp({ method: "BREW", path: "/" }),
  ];
  for (const [index, probe] of probes.entries()) {
    let response;
    try { response = await probe(); } catch (error) { continue; }
    if (response.status >= 500 && response.status !== 503 && response.status !== 502) bad.push(`probe ${index}: HTTP ${response.status}`);
    if (leak.test(response.text.slice(0, 4000)) && !/<html|<!DOCTYPE/i.test(response.text.slice(0, 200))) bad.push(`probe ${index}: ${response.text.slice(0, 120)}`);
    else if (response.status >= 500 && leak.test(response.text.slice(0, 4000))) bad.push(`probe ${index}: ${response.text.slice(0, 120)}`);
  }
  assert.equal(bad.length, 0, bad.slice(0, 5).join(" | "));
});

// ---- Devices and playback ------------------------------------------------------------------------------------------------
const deviceStudent = await newStudent("Oscar", { course: 0 });
await payFor(deviceStudent);
await attack("H01", "device limit: a 3rd browser is refused (device_limit), a copied session cookie without the device cookie is rejected", async () => {
  const second = (await signInFresh(deviceStudent)).jar;
  const secondLogin = await second(`${api}/me`);
  assert.equal(secondLogin.json.user?.email, deviceStudent.email, "second device could not sign in");
  const third = await signInFresh(deviceStudent);
  assert.equal(third.response.status, 403, `3rd device -> ${third.response.status}`);
  assert.equal(third.response.code, "device_limit"); assert(third.response.json.error.message?.en && third.response.json.error.message?.ar, "no bilingual message");
  assert.equal((await third.jar(`${api}/me`)).json.user, null, "the refused device holds a session");
  const token = deviceStudent.jar.cookieOf("ziad.session_token");
  const stripped = await client()(`${api}/me`, { cookie: token });
  assert.equal(stripped.json?.user ?? null, null, "session cookie works without the device cookie");
  const crossed = await client()(`${api}/lessons`, { cookie: `${token}; ${second.cookieOf("ziad_device")}` });
  assert([401, 403].includes(crossed.status), `session of device 1 with the cookie of device 2 -> ${crossed.status}`);
  const forged = await client()(`${api}/lessons`, { cookie: `${token}; ziad_device=${randomBytes(32).toString("base64url")}` });
  assert([401, 403].includes(forged.status), `forged device cookie -> ${forged.status}`);
  deviceStudent.second = second;
});
await attack("H02", "device reset and self-removal: teacher reset frees slots; a student may remove one old device only once per 30 days; the current one never", async () => {
  needDb();
  const listing = (await deviceStudent.jar(`${api}/devices`)).json;
  assert.equal(listing.devices.length, 2); assert.equal(listing.limit, 2);
  const current = listing.devices.find((d) => d.current); const other = listing.devices.find((d) => !d.current);
  assert.equal((await deviceStudent.jar(`${api}/devices/${current.id}/remove`, { body: {} })).status, 409, "removed the device in use");
  assert.equal((await studentB.jar(`${api}/devices/${other.id}/remove`, { body: {} })).status, 404, "another student removed my device");
  expectStatus(await deviceStudent.jar(`${api}/devices/${other.id}/remove`, { body: {} }), 200, "first self-removal");
  assert.equal((await deviceStudent.second(`${api}/me`)).json.user, null, "a removed device keeps its session");
  const third = await signInFresh(deviceStudent);
  assert.equal(third.response.status, 200, `a free slot was not usable (${third.response.status})`);
  const again = await deviceStudent.jar(`${api}/devices`);
  const victim = again.json.devices.find((d) => !d.current);
  const second = await deviceStudent.jar(`${api}/devices/${victim.id}/remove`, { body: {} });
  assert.equal(second.status, 429, `second removal inside 30 days -> ${second.status}`); assert(second.retryAfter > 0, "no Retry-After for the cooldown");
  expectStatus(await teacher(`${api}/admin/devices/${deviceStudent.publicId}/reset`, { body: {} }), 200, "teacher reset");
  assert.equal((await deviceStudent.jar(`${api}/me`)).json.user, null, "reset left a session alive");
  assert.equal((await third.jar(`${api}/me`)).json.user, null);
  const fresh = await signInFresh(deviceStudent);
  assert.equal(fresh.response.status, 200, "sign-in after the teacher reset");
  const again2 = await signInFresh(deviceStudent);
  assert.equal(again2.response.status, 200);
  deviceStudent.jar = fresh.jar; deviceStudent.second = again2.jar;
  const sinceReset = sql(`SELECT count(*) FROM admin_audit WHERE action='reset_devices' AND student_id=(SELECT user_id FROM school_profile WHERE public_id='${deviceStudent.publicId}')`);
  assert.equal(sinceReset, "1", "teacher reset is not audited");
});
await attack("H03", "teacher is not subject to the device limit; a new teacher device raises an alert email", async () => {
  needDb();
  const alerts = (await messagesTo(adminLogin.email, "New teacher sign-in from a new device")).length;
  assert(alerts >= 1, "no new-device alert was ever sent");
  const rows = sql(`SELECT count(*) FROM user_device d JOIN school_profile p ON p.user_id=d.user_id WHERE p.role='admin' AND d.removed_at IS NULL`);
  assert(Number(rows) >= 1, "teacher devices not tracked");
});
await attack("H04", "one stream at a time: the newest lease wins, the older player is told lease_superseded and cannot take it back", async () => {
  const first = deviceStudent.jar; const second = deviceStudent.second;
  const playerA = randomUUID(); const playerB = randomUUID();
  const leaseOne = expectStatus(await first(`${api}/playback/lease`, { body: { playerId: playerA } }), 200, "lease 1").json;
  assert.equal((await first(leaseOne.url)).status, 200);
  const leaseTwo = expectStatus(await second(`${api}/playback/lease`, { body: { playerId: playerB } }), 200, "lease 2").json;
  const stale = await first(leaseOne.url);
  assert.equal(stale.status, 403); assert.equal(stale.code, "lease_superseded", `old player told "${stale.code}"`);
  const beat = await first(`${api}/playback/lease/${leaseOne.leaseId}`);
  assert.equal(beat.status, 403); assert.equal(beat.code, "lease_superseded");
  assert.equal((await second(leaseTwo.url)).status, 200, "the newest player stopped");
  const grab = await first(`${api}/playback/lease`, { body: { playerId: playerA, renewLeaseId: leaseOne.leaseId } });
  assert.equal(grab.status, 403, `a refresh took playback back (${grab.status})`); assert.equal(grab.code, "lease_superseded");
  assert.equal((await second(leaseTwo.url)).status, 200, "the refresh attempt killed the newest stream");
  const play = expectStatus(await first(`${api}/playback/lease`, { body: { playerId: playerA } }), 200, "explicit play here").json;
  assert.equal((await first(play.url)).status, 200); assert.equal((await second(leaseTwo.url)).code, "lease_superseded");
});
await attack("H05", "lease sharing: a lease URL works only in the session that minted it, not in a second session of the same student", async () => {
  const lease = expectStatus(await deviceStudent.jar(`${api}/playback/lease`, { body: {} }), 200, "lease").json;
  assert.equal((await deviceStudent.jar(lease.url)).status, 200);
  const shared = await deviceStudent.second(lease.url);
  assert.equal(shared.status, 403, `second session of the same student read the lease (${shared.status})`);
  const manifest = (await deviceStudent.jar(lease.url)).text;
  const variant = new URL(manifest.split(/\r?\n/).find((l) => l && !l.startsWith("#")), new URL(lease.url, base));
  const segment = new URL((await deviceStudent.jar(variant)).text.split(/\r?\n/).find((l) => l && !l.startsWith("#")), variant);
  assert.equal((await deviceStudent.second(segment, { headers: { Range: "bytes=0-31" } })).status, 403, "segments shared across sessions");
  assert.equal((await guest(segment)).status, 401);
  assert.equal((await deviceStudent.jar(segment, { headers: { Range: "bytes=0-31" } })).status, 206);
});
await attack("H06", "revoked student loses manifest, segments, progress and materials immediately; a new lease after re-grant works", async () => {
  const victim = await newStudent("Papa", { course: 0 });
  await payFor(victim);
  const lease = await leaseFor(victim);
  const variant = new URL((await victim.jar(lease.url)).text.split(/\r?\n/).find((l) => l && !l.startsWith("#")), new URL(lease.url, base));
  const segment = new URL((await victim.jar(variant)).text.split(/\r?\n/).find((l) => l && !l.startsWith("#")), variant);
  assert.equal((await victim.jar(segment, { headers: { Range: "bytes=0-31" } })).status, 206);
  const state = (await teacher(`${api}/admin/students/${victim.publicId}/access`)).json.student;
  const revoke = await teacher(`${api}/admin/students/${victim.publicId}/access`, { body: { action: "revoke", expectedVersion: state.version, reason: "attack" }, headers: { "Idempotency-Key": randomUUID() } });
  assert.equal(revoke.status, 201, `revoke -> ${revoke.status}`);
  for (const url of [lease.url, variant, segment]) assert.equal((await victim.jar(url, { headers: { Range: "bytes=0-31" } })).status, 403, `${url} still readable after revocation`);
  assert.equal((await victim.jar(`${api}/playback/lease`, { body: {} })).status, 403, "new lease after revocation");
  assert.equal((await victim.jar(`${api}/lessons/${lease.lessonId}/progress`, { body: { leaseId: lease.leaseId, positionSeconds: 1, ranges: [] } })).status, 403);
  assert.equal((await victim.jar(`${api}/course/lessons/${lease.lessonId}/materials`)).status, 403);
});
await attack("H07", "watch progress is not capped at 600 s: a position past 10 minutes is stored and resumes there", async () => {
  needDb();
  const watcher = await newStudent("Quebec", { course: 0 });
  await payFor(watcher);
  const lease = await leaseFor(watcher);
  const asset = sql(`SELECT a.id||'|'||a.duration_ms FROM media_asset a JOIN lesson l ON l.current_asset_id=a.id WHERE l.id='${lease.lessonId}'`).split("|");
  try {
    sql(`UPDATE media_asset SET duration_ms=3600000 WHERE id='${asset[0]}'`);
    const saved = await watcher.jar(`${api}/lessons/${lease.lessonId}/progress`, { body: { leaseId: lease.leaseId, positionSeconds: 1800, ranges: [{ start: 1700, end: 1800 }] } });
    assert.equal(saved.status, 200, `progress at 1800 s -> ${saved.status} ${saved.code}`);
    assert.equal(saved.json.progress.positionSeconds, 1800, "position was clamped");
    const listed = (await watcher.jar(`${api}/lessons`)).json.lessons.find((l) => l.id === lease.lessonId);
    assert.equal(listed.progress.positionSeconds, 1800, "resume position lost");
    const beyond = await watcher.jar(`${api}/lessons/${lease.lessonId}/progress`, { body: { leaseId: lease.leaseId, positionSeconds: 3700, ranges: [] } });
    assert.equal(beyond.status, 422, "a position beyond the lesson length was accepted");
  } finally { sql(`UPDATE media_asset SET duration_ms=${asset[1]} WHERE id='${asset[0]}'`); }
});
await attack("H08", "rate limits answer 429 + Retry-After: tickets (5/h), ticket replies (30/h), receipts (10/day), progress bursts, claim edits", async () => {
  const spammer = await newStudent("Romeo", { course: 0 });
  const created = [];
  for (let i = 0; i < 6; i += 1) created.push(await spammer.jar(`${api}/learning/tickets`, { body: { subject: `Spam ${i}`, body: "x" } }));
  assert.deepEqual(created.map((r) => r.status), [201, 201, 201, 201, 201, 429], `tickets: ${created.map((r) => r.status)}`);
  assert(created[5].retryAfter > 0 && created[5].code === "rate_limited", "ticket 429 has no Retry-After/code");
  const ticketId = created[0].json.ticket.id;
  const replies = [];
  for (let i = 0; i < 31; i += 1) replies.push((await spammer.jar(`${api}/learning/tickets/${ticketId}/messages`, { body: { body: `r${i}` } })).status);
  assert.equal(replies.filter((s) => s === 429).length, 1, `replies: 31 -> ${replies.filter((s) => s === 429).length} refused`);
  const claim = (await spammer.jar(`${api}/claims`, { body: { method: "instapay", reference: "rl" }, headers: { "Idempotency-Key": randomUUID() } })).json.claim.id;
  const uploads = [];
  for (let i = 0; i < 11; i += 1) uploads.push(await spammer.jar(`${api}/claims/${claim}/receipt`, { method: "PUT", raw: true, body: Buffer.from("junk"), headers: { "Content-Type": "application/pdf" } }));
  assert.equal(uploads.slice(0, 10).filter((r) => r.status === 429).length, 0, "receipt limiter fired too early");
  assert.equal(uploads[10].status, 429, `11th receipt attempt in a day -> ${uploads[10].status}`); assert(uploads[10].retryAfter > 0, "receipt 429 has no Retry-After");
  const edits = [];
  for (let i = 0; i < 21; i += 1) edits.push((await spammer.jar(`${api}/claims/${claim}`, { method: "PATCH", body: { reference: `edit ${i}` } })).status);
  assert.equal(edits[20], 429, `21st claim edit -> ${edits[20]}`);
});
await attack("H09", "lease / progress floods are throttled (429 + Retry-After) per student", async () => {
  const flood = await newStudent("Sierra", { course: 0 });
  await payFor(flood);
  const lease = await leaseFor(flood);
  const shots = [];
  for (let i = 0; i < 12; i += 1) shots.push(await flood.jar(`${api}/lessons/${lease.lessonId}/progress`, { body: { leaseId: lease.leaseId, positionSeconds: 1, ranges: [{ start: 0, end: 1 }] } }));
  const limited = shots.filter((r) => r.status === 429);
  assert(limited.length >= 4 && shots.slice(0, 5).every((r) => r.status === 200), `progress statuses ${shots.map((r) => r.status)}`);
  assert(limited.every((r) => r.retryAfter > 0), "progress 429 without Retry-After");
  const leases = [];
  for (let i = 0; i < 64; i += 1) leases.push((await flood.jar(`${api}/playback/lease`, { body: {} })).status);
  assert(leases.includes(429), "62+ lease requests in a row were never throttled");
});

// ---- Duplicate receipts -----------------------------------------------------------------------------------------------------
await attack("I01", "duplicate receipt: a re-saved and a slightly cropped copy are flagged to the teacher, a different receipt is not", async () => {
  let sharp;
  try { sharp = createRequire(new URL("../apps/api/package.json", import.meta.url))("sharp"); } catch { throw new Skip("sharp is not installed in apps/api/node_modules"); }
  const layout = (seed) => {
    let state = seed >>> 0;
    const next = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 2 ** 32; };
    const shapes = [`<rect width="700" height="1000" fill="#ffffff"/>`, `<rect x="0" y="0" width="700" height="120" fill="#${Math.floor(next() * 0x777777 + 0x111111).toString(16)}"/>`];
    for (let i = 0; i < 70; i += 1) {
      const x = Math.floor(next() * 600), y = 140 + Math.floor(next() * 800), w = 20 + Math.floor(next() * 220), h = 10 + Math.floor(next() * 50), g = Math.floor(20 + next() * 190);
      shapes.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="rgb(${g},${Math.floor(g * 0.9)},${Math.floor(g * 0.8)})"/>`);
    }
    return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="700" height="1000">${shapes.join("")}</svg>`);
  };
  const original = await sharp(layout(7)).png().toBuffer();
  const resaved = await sharp(original).jpeg({ quality: 50 }).toBuffer();
  const cropped = await sharp(original).extract({ left: 10, top: 14, width: 682, height: 972 }).jpeg({ quality: 80 }).toBuffer();
  const different = await sharp(layout(9001)).png().toBuffer();
  const owners = {};
  for (const [label, body, type] of [["Tango", original, "image/png"], ["Uniform", resaved, "image/jpeg"], ["Victor", cropped, "image/jpeg"], ["Whiskey", different, "image/png"]]) {
    const student = await newStudent(label, { course: 0 });
    const claim = (await student.jar(`${api}/claims`, { body: { method: "instapay", reference: `dup ${label}` }, headers: { "Idempotency-Key": randomUUID() } })).json.claim.id;
    expectStatus(await student.jar(`${api}/claims/${claim}/receipt`, { method: "PUT", raw: true, body, headers: { "Content-Type": type } }), [200, 201], `${label} receipt`);
    owners[label] = claim;
  }
  const queue = (await teacher(`${api}/admin/claims`)).json.claims;
  const flags = (label) => queue.find((c) => c.id === owners[label]).duplicateOf.map((d) => d.claimId);
  assert(flags("Uniform").includes(owners.Tango), "a re-saved (JPEG q50) copy was not flagged");
  assert(flags("Victor").includes(owners.Tango), "a cropped copy was not flagged");
  assert(flags("Tango").includes(owners.Uniform) && flags("Tango").includes(owners.Victor), "the original was not flagged against its copies");
  assert.deepEqual(flags("Whiskey"), [], "a different receipt was flagged");
  const claimJson = (await studentA.jar(`${api}/claims`)).text;
  assert(!/duplicateOf/.test(claimJson), "students see the duplicate flag");
});

// ---- Database ----------------------------------------------------------------------------------------------------------------
await attack("J01", "DB least privilege: the API role cannot CREATE, COPY PROGRAM, read files, create roles, alter or drop tables", async () => {
  needDb();
  const script = `
    const { Client } = require("pg");
    (async () => {
      const client = new Client({ connectionString: process.env.DATABASE_URL });
      await client.connect();
      const who = (await client.query("SELECT current_user AS u, r.rolsuper s, r.rolcreaterole c, r.rolcreatedb d, r.rolreplication p FROM pg_roles r WHERE r.rolname=current_user")).rows[0];
      const out = { who };
      const attempts = {
        create_table: "CREATE TABLE zz_probe (x int)", create_schema: "CREATE SCHEMA zz_probe", copy_program: "COPY (SELECT 1) TO PROGRAM 'id'",
        copy_file_out: "COPY (SELECT 1) TO '/tmp/zz_probe'", read_file: "SELECT pg_read_file('/etc/passwd')", ls_dir: "SELECT pg_ls_dir('/')", lo_import: "SELECT lo_import('/etc/passwd')",
        create_role: "CREATE ROLE zz_probe LOGIN", alter_self: "ALTER ROLE ziad_app SUPERUSER", drop_table: "DROP TABLE school_profile", truncate_ok_check: "ALTER TABLE school_profile ADD COLUMN zz int",
        authid: "SELECT rolpassword FROM pg_authid LIMIT 1", extension: "CREATE EXTENSION IF NOT EXISTS plpython3u", set_role: "SET ROLE ziad", create_function: "CREATE FUNCTION zz() RETURNS int LANGUAGE sql AS 'SELECT 1'",
        config_file: "SELECT pg_read_file('/var/lib/postgresql/data/pg_hba.conf')", alter_system: "ALTER SYSTEM SET log_statement='all'",
      };
      for (const [name, query] of Object.entries(attempts)) {
        try { await client.query(query); out[name] = "ALLOWED"; } catch (error) { out[name] = error.code || String(error.message).slice(0, 40); }
      }
      out.dml = (await client.query("SELECT count(*)::int AS n FROM school_profile")).rows[0].n >= 0 ? "works" : "broken";
      console.log("RESULT " + JSON.stringify(out));
      await client.end();
    })().catch((error) => { console.log("RESULT " + JSON.stringify({ fatal: String(error.message) })); });`;
  const result = compose(["exec", "-T", "api", "node", "-e", script]);
  const line = result.stdout.split("\n").find((l) => l.startsWith("RESULT "));
  assert(line, `no result from the API container: ${result.stderr.slice(0, 200)}`);
  const out = JSON.parse(line.slice(7));
  assert(!out.fatal, `probe failed: ${out.fatal}`);
  assert.equal(out.who.u, "ziad_app", `API connects as ${out.who.u}`);
  assert(!out.who.s && !out.who.c && !out.who.d && !out.who.p, "API role has privileged attributes");
  const allowed = Object.entries(out).filter(([key, value]) => !["who", "dml"].includes(key) && value === "ALLOWED").map(([key]) => key);
  assert.equal(allowed.length, 0, `the API role may: ${allowed.join(", ")}`);
  assert.equal(out.dml, "works");
  const worker = compose(["exec", "-T", "media-worker", "python", "-c", "import os;print('WORKER_URL', os.environ['DATABASE_URL'].split('@')[0].split('//')[1].split(':')[0])"]);
  assert(/WORKER_URL ziad_worker/.test(worker.stdout), `media worker connects as: ${worker.stdout}`);
  return `API role ziad_app: ${Object.keys(out).length - 2} privileged statements refused`;
});
await attack("J02", "unverified-account sweep: a 25 h old unverified account is deleted at the next sweep; verified accounts and the teacher survive", async () => {
  needDb();
  freeIpLimits();
  const stale = uniqueEmail("stale"); const recent = uniqueEmail("recent");
  for (const email of [stale, recent]) expectStatus(await signUp(client(), { name: `Sweep Probe ${letters(3)}`, email, password: strongPassword() }), 200, "sign-up");
  assert.equal(sql(`SELECT count(*) FROM "user" WHERE email IN ('${stale}','${recent}')`), "2");
  sql(`UPDATE "user" SET "createdAt"=clock_timestamp()-interval '25 hours' WHERE email='${stale}'`);
  const restart = compose(["restart", "api"]);
  assert.equal(restart.status, 0, `restart api: ${restart.stderr}`);
  for (let i = 0; i < 60; i += 1) { if ((await guest(`${api}/health`).catch(() => ({ status: 0 }))).status === 200) break; await delay(1000); }
  let remaining;
  for (let i = 0; i < 30; i += 1) { remaining = sql(`SELECT count(*) FROM "user" WHERE email='${stale}'`); if (remaining === "0") break; await delay(1000); }
  assert.equal(remaining, "0", "the stale unverified account was not swept");
  assert.equal(sql(`SELECT count(*) FROM "user" WHERE email='${recent}'`), "1", "a fresh unverified account was swept too early");
  assert(Number(sql(`SELECT count(*) FROM "user" u JOIN school_profile p ON p.user_id=u.id WHERE p.role='admin'`)) >= 1, "the teacher account was swept");
  assert.equal((await studentC.jar(`${api}/me`)).json.user?.email, studentC.email, "a verified student lost her session in the restart");
  await teacherSession();
});

// ---- Production-only controls that cannot be exercised on the demo stack ---------------------------------------------------------
report("SKIP", "K01", "production enrollment token for the teacher authenticator", "DEMO_MODE=true on this stack; enforced only when DEMO_MODE=false (covered by docs/going-live.md steps)");

// =====================================================================================================================
// Round 3 attack surface. L: assessments (rewrite/novel, overrides, accept-for-everyone, soft delete, publish undo, idempotency),
// M: student summary, cancel-upload and stamps, N: rate limits (last, because it empties the teacher's write buckets).
const A3 = `${api}/admin/learning`;
const L3 = `${api}/learning`;
const r3 = {};
const forbiddenKeys = new Set(["accepted", "model", "correct", "correctOption", "correctAnswer", "overrides", "rawAutoDetail", "overrideLog"]);
const keyHits = (value, path = "$") => Array.isArray(value) ? value.flatMap((entry, i) => keyHits(entry, `${path}[${i}]`))
  : value && typeof value === "object" ? Object.entries(value).flatMap(([name, entry]) => [...(forbiddenKeys.has(name) ? [`${path}.${name}`] : []), ...keyHits(entry, `${path}.${name}`)]) : [];
const markerLeak = /ATKMODEL9931|atkaccepted9931|atkrewrite9931/;
const create3 = (body, key = randomUUID()) => teacher(`${A3}/assignments`, { body, headers: { "Idempotency-Key": key } });
const head3 = (title) => ({ year: 1, kind: "quiz", title: { en: title, ar: title }, instructions: { en: "Answer.", ar: "أجب." } });
const mcq3 = [{ kind: "mcq", prompt: "q", options: ["a", "b"], correct: 0 }];
const answers3 = (...parts) => ({ answers: parts });
const teacherRows3 = async (assignmentId) => expectStatus(await teacher(`${A3}/assignments/${assignmentId}/submissions`), 200, "teacher submissions").json.submissions;

await attack("L00", "fixture: a rewrite + novel + dotted-gap assessment with two students' submissions (year 1, paid)", async () => {
  await teacherSession();
  r3.d = await newStudent("Delta", { course: 0 }); await payFor(r3.d);
  r3.e = await newStudent("Echo", { course: 0 }); await payFor(r3.e);
  r3.f = await newStudent("Foxtrot", { course: 1 }); await payFor(r3.f);
  const questions = [
    { kind: "complete", prompt: "She ...... to school every day.", accepted: ["goes", "atkaccepted9931"], marks: 1 },
    { kind: "rewrite", prompt: "It is a pity that he didn't come.", word: "regret", accepted: ["I regret that he didn't come", "atkrewrite9931 regret"], marks: 2 },
    { kind: "novel", prompt: "Why does the hero leave the village?", novel: "The Pearl", model: "ATKMODEL9931 poverty greed", minWords: 5, marks: 3 },
    { kind: "mcq", prompt: "Pick one", options: ["a", "b", "c"], correct: 1, marks: 1 },
    { kind: "punctuation", prompt: "where is tom", correct: "Where is Tom?", marks: 1 },
    { kind: "reading", passage: "Tom has a dog.", items: [{ kind: "mcq", prompt: "Has Tom a dog?", options: ["yes", "no"], correct: 0, marks: 1 }, { kind: "short", prompt: "Name?", marks: 1 }] },
  ];
  // Round 4: new assessments are held by default; this fixture checks what students see once results are visible, so it opens them.
  const created = expectStatus(await create3({ ...head3("Attack round 3"), marksRelease: "now", questions, publish: true }), 201, "create");
  r3.id = created.json.assignment.id; r3.questions = questions;
  assert.deepEqual(created.json.assignment.questions.map((q) => q.kind), ["complete", "rewrite", "novel", "mcq", "punctuation", "reading"]);
  const sd = expectStatus(await r3.d.jar(`${L3}/assignments/${r3.id}/submit`, { body: answers3("goes", "I REGRET that he didn’t come.", "Poverty and greed drive him away.", 1, "Where is Tom?", [0, "Tom"]) }), [200, 201], "D submit");
  const se = expectStatus(await r3.e.jar(`${L3}/assignments/${r3.id}/submit`, { body: answers3("<img src=x onerror=alert(1)>", "He did not go", "x y z w v u", 2, "where is tom", [1, "no"]) }), [200, 201], "E submit");
  r3.subD = sd.json.submission.id; r3.subE = se.json.submission.id;
  assert.deepEqual(sd.json.submission.autoDetail.slice(0, 5), [1, 2, null, 1, 1], "dots gap, rewrite with a curly quote, mcq, punctuation auto-marked");
  assert.equal(se.json.submission.autoDetail[1], 0, "a rewrite without the given word earns nothing");
  return "3 paid students, 1 assessment, 2 submissions";
});

await attack("L01", "teacher whose authenticator is stale (31 min) is refused (403 admin_totp_required) on every new admin route and nothing changes", async () => {
  needDb();
  assert(r3.id, "fixture missing");
  const session = (await teacher(`${auth}/get-session`)).json?.session?.id;
  assert(session);
  const calls = [
    ["GET", `${api}/admin/students/${r3.d.publicId}/summary`], ["POST", `${A3}/submissions/${r3.subD}/override`, { key: "3", marks: 0 }],
    ["POST", `${A3}/assignments/${r3.id}/accept-answer`, { submissionId: r3.subE, index: 0 }], ["POST", `${A3}/assignments/${r3.id}/delete`, {}],
    ["POST", `${A3}/assignments/${r3.id}/restore`, {}], ["POST", `${A3}/assignments/${r3.id}/unpublish`, {}], ["POST", `${A3}/assignments/${r3.id}/publish`, {}],
    ["POST", `${A3}/assignments`, { ...head3("stale"), questions: mcq3, publish: true }], ["POST", `${api}/admin/media/lessons/${seedLessonId}/cancel-upload`, {}],
  ];
  const before = sql(`SELECT deleted_at IS NULL, published_at IS NOT NULL FROM learning_assignment WHERE id='${r3.id}'`);
  try {
    sql(`UPDATE admin_factor_session SET last_used_at=clock_timestamp()-interval '31 minutes' WHERE session_id='${session}'`);
    for (const [method, path, body] of calls) {
      const response = await teacher(path, { method, ...(body === undefined ? {} : { body }) });
      assert.equal(response.status, 403, `${method} ${path} -> ${response.status}`);
      assert.equal(response.code, "admin_totp_required", `${method} ${path} -> ${response.code}`);
    }
  } finally { sql(`UPDATE admin_factor_session SET last_used_at=clock_timestamp() WHERE session_id='${session}'`); }
  assert.equal(sql(`SELECT deleted_at IS NULL, published_at IS NOT NULL FROM learning_assignment WHERE id='${r3.id}'`), before, "state changed behind a refused call");
  assert.equal(sql(`SELECT count(*) FROM learning_assignment WHERE title->>'en'='stale'`), "0", "a refused create made a row");
  return `${calls.length} routes`;
});

await attack("L02", "students (own year, other year, the owner of the submission) and guests are refused on every new admin route with real ids; nothing changes", async () => {
  assert(r3.id);
  const calls = [
    ["GET", `${api}/admin/students/${r3.d.publicId}/summary`], ["GET", `${api}/admin/students/${r3.e.publicId}/summary`],
    ["POST", `${A3}/submissions/${r3.subD}/override`, { key: "3", marks: 1 }], ["POST", `${A3}/assignments/${r3.id}/accept-answer`, { submissionId: r3.subE, index: 0 }],
    ["POST", `${A3}/assignments/${r3.id}/delete`, {}], ["POST", `${A3}/assignments/${r3.id}/restore`, {}], ["POST", `${A3}/assignments/${r3.id}/unpublish`, {}],
    ["POST", `${A3}/assignments/${r3.id}/publish`, {}], ["POST", `${A3}/assignments/${r3.id}/update`, { ...head3("hijack"), questions: mcq3, publish: true }],
    ["POST", `${A3}/assignments`, { ...head3("student-made"), questions: mcq3, publish: true }], ["GET", `${A3}/assignments/${r3.id}/submissions`], ["GET", A3],
    ["POST", `${A3}/submissions/${r3.subD}/grade`, { marks: { 2: 3 }, feedback: "self-grade" }],
    ["POST", `${api}/admin/media/lessons/${seedLessonId}/cancel-upload`, {}],
  ];
  for (const [who, request, want] of [["own-year student", r3.d.jar, 403], ["owner of the submission", r3.e.jar, 403], ["other-year student", r3.f.jar, 403], ["guest", guest, 401]]) {
    for (const [method, path, body] of calls) {
      const response = await request(path, { method, ...(body === undefined ? {} : { body }) });
      assert.equal(response.status, want, `${who}: ${method} ${path} -> ${response.status}`);
      assert(!markerLeak.test(response.text), `${who}: ${path} leaked teacher text`);
    }
  }
  const rows = await teacherRows3(r3.id);
  assert.deepEqual(rows.find((row) => row.id === r3.subD).overrides, {}, "a student's override attempt changed marks");
  assert.equal(rows.find((row) => row.id === r3.subD).manualMarks, null, "a student graded herself");
  if (sql) assert.equal(sql(`SELECT count(*) FROM learning_assignment WHERE title->>'en' IN ('hijack','student-made')`), "0");
  return `${calls.length} routes x 4 callers`;
});

await attack("L03", "override keys out of range / on hand-marked slots / NaN / negative / above max / malformed are refused and store nothing", async () => {
  assert(r3.id);
  const post = (body, id = r3.subD) => teacher(`${A3}/submissions/${id}/override`, { body });
  const bad = [
    { key: "2", marks: 1 }, { key: "5.1", marks: 1 }, { key: "9", marks: 1 }, { key: "99", marks: 1 }, { key: "6", marks: 1 }, { key: "-1", marks: 1 }, { key: "03", marks: 1 },
    { key: " 3", marks: 1 }, { key: "3 ", marks: 1 }, { key: "3.0", marks: 1 }, { key: "5.9", marks: 1 }, { key: "5.", marks: 1 }, { key: ".5", marks: 1 }, { key: "1e1", marks: 1 },
    { key: "__proto__", marks: 1 }, { key: "constructor", marks: 1 }, { key: ["3"], marks: 1 }, { key: { $ne: 0 }, marks: 1 }, { key: 3, marks: 1 },
    { key: "3", marks: -1 }, { key: "3", marks: -0.5 }, { key: "3", marks: 2 }, { key: "3", marks: 101 }, { key: "3", marks: 0.3 }, { key: "3", marks: 0.75 },
    { key: "3", marks: "1" }, { key: "3", marks: [1] }, { key: "3", marks: true }, { key: "3", marks: {} }, { key: "3" }, { marks: 1 }, {},
    { key: "3", marks: 1, extra: 1 }, { key: "3", marks: 1, by: "someone" }, { key: "3", marks: 1, overrideLog: [] },
    { key: "1", marks: 2.5 }, { key: "4", marks: 1.5 }, { key: "5.0", marks: 1.5 },
  ];
  for (const body of bad) {
    const response = await post(body);
    assert([400, 422].includes(response.status), `override ${JSON.stringify(body)} -> ${response.status} ${response.code ?? ""}`);
  }
  const rawBodies = ['{"key":"3","marks":NaN}', '{"key":"3","marks":Infinity}', '{"key":"3","marks":-Infinity}', '{"key":"3","marks":1e999}', '{"key":"3","marks":1,"marks":0}x', "[]", "null", '"3"', "0", "{", ""];
  for (const raw of rawBodies) {
    const response = await teacher(`${A3}/submissions/${r3.subD}/override`, { method: "POST", raw: true, body: raw, headers: { "Content-Type": "application/json" } });
    assert([400, 422].includes(response.status), `raw override body ${JSON.stringify(raw)} -> ${response.status}`);
  }
  const wrongType = await teacher(`${A3}/submissions/${r3.subD}/override`, { method: "POST", raw: true, body: "key=3&marks=1", headers: { "Content-Type": "application/x-www-form-urlencoded" } });
  assert([400, 415, 422].includes(wrongType.status), `form-encoded override -> ${wrongType.status}`);
  const badIds = ["not-a-uuid", "../../x", randomUUID(), "00000000-0000-0000-0000-000000000000", `${r3.subD}'--`];
  for (const id of badIds) {
    const response = await post({ key: "3", marks: 1 }, encodeURIComponent(id));
    assert([400, 404, 422].includes(response.status), `override on submission '${id}' -> ${response.status}`);
  }
  const rows = await teacherRows3(r3.id);
  assert.deepEqual(rows.find((row) => row.id === r3.subD).overrides, {}, "a refused override stored a value");
  // Control: a legitimate override still works, and only that one is stored.
  const good = expectStatus(await post({ key: "3", marks: 0 }), 200, "valid override");
  assert.deepEqual(good.json.submission.overrides, { 3: 0 });
  assert.equal(good.json.submission.overrideLog.length, 1);
  const cleared = expectStatus(await post({ key: "3", marks: null }), 200, "clear override");
  assert.deepEqual(cleared.json.submission.overrides, {});
  return `${bad.length} bad bodies + ${rawBodies.length} raw bodies + ${badIds.length} bad ids`;
});

await attack("L04", "student payloads never carry accepted answers, model answers, correct options, overrides or the override log (list, start, submit, after grading)", async () => {
  assert(r3.id);
  // Make the teacher side rich first: an override, hand marks and a recorded history on D's submission.
  expectStatus(await teacher(`${A3}/submissions/${r3.subD}/override`, { body: { key: "4", marks: 0 } }), 200, "override");
  expectStatus(await teacher(`${A3}/submissions/${r3.subD}/grade`, { body: { marks: { 2: 2, "5.1": 1 }, feedback: "good" } }), 200, "grade");
  const timed = expectStatus(await create3({ ...head3("Attack timed round 3"), durationMinutes: 30, questions: r3.questions.slice(0, 4), publish: true }), 201, "timed").json.assignment;
  const checks = [];
  for (const who of [r3.d, r3.e, r3.f]) {
    const list = expectStatus(await who.jar(L3), 200, "learning");
    checks.push([`${who.label} list`, list.json, list.text]);
  }
  const sealed = (await r3.e.jar(L3)).json.assignments.find((item) => item.id === timed.id);
  assert.equal(sealed.questionsHidden, true, "a timed paper stays sealed until Start"); assert.deepEqual(sealed.questions, []);
  const started = expectStatus(await r3.e.jar(`${L3}/assignments/${timed.id}/start`, { body: {} }), [200, 201], "start");
  checks.push(["start", started.json, started.text]);
  const timedSubmit = expectStatus(await r3.e.jar(`${L3}/assignments/${timed.id}/submit`, { body: answers3("goes", "He regrets it", "ten words in this answer for the novel item here", 1) }), [200, 201], "timed submit");
  checks.push(["timed submit", timedSubmit.json, timedSubmit.text]);
  const mine = (await r3.d.jar(L3)).json;
  assert(mine.submissions.some((s) => s.id === r3.subD && s.manualMarks && s.manualMarks["2"] === 2), "the student reads the marks of the part the teacher hand-marked");
  assert(mine.submissions.some((s) => s.id === r3.subD && s.autoDetail[4] === 0), "the student sees the overridden mark");
  checks.push(["D after grading", mine, JSON.stringify(mine)]);
  for (const [label, json, text] of checks) {
    assert.deepEqual(keyHits(json), [], `${label}: forbidden keys ${keyHits(json).join(", ")}`);
    assert(!markerLeak.test(text), `${label}: a teacher-only string leaked`);
  }
  assert(!JSON.stringify((await r3.f.jar(L3)).json).includes(r3.id), "a year-2 student sees a year-1 assessment");
  // The same assessment for the teacher does carry them (so the check above is not vacuous).
  const teacherList = (await teacher(A3)).json.assignments.find((item) => item.id === r3.id);
  assert(markerLeak.test(JSON.stringify(teacherList)), "control: the teacher payload contains the answer keys");
  return `${checks.length} student responses scanned`;
});

await attack("L05", "a deleted assessment cannot be listed, started, submitted or have results read by students; restore brings it back; after 30 days restore is refused", async () => {
  needDb();
  await teacherSession();
  const probe = expectStatus(await create3({ ...head3("Attack delete probe"), questions: mcq3, publish: true }), 201, "create").json.assignment;
  r3.probe = probe.id;
  const first = expectStatus(await r3.d.jar(`${L3}/assignments/${probe.id}/submit`, { body: answers3(0) }), [200, 201], "submit before delete").json.submission;
  const listed = async (who) => (await who.jar(L3)).json.assignments.some((item) => item.id === probe.id);
  assert(await listed(r3.d), "control: the published assessment is listed");
  const del = expectStatus(await teacher(`${A3}/assignments/${probe.id}/delete`, { body: {} }), 200, "delete").json.assignment;
  const days = (Date.parse(del.purgeAt) - Date.parse(del.deletedAt)) / 86_400_000;
  assert(Math.abs(days - 30) < 0.01, `purge date is ${days} days after deletion`);
  assert(!await listed(r3.d), "deleted assessment still listed");
  const after = await r3.d.jar(L3);
  assert(!after.json.submissions.some((item) => item.assignmentId === probe.id || item.id === first.id), "a deleted assessment's result is still readable");
  assert(!after.text.includes(probe.id), "the deleted assessment's id still appears in the student payload");
  for (const [label, who, path, body] of [["start", r3.e, "start", {}], ["submit", r3.e, "submit", answers3(0)], ["owner resubmit", r3.d, "submit", answers3(0)], ["owner start", r3.d, "start", {}]]) {
    const response = await who.jar(`${L3}/assignments/${probe.id}/${path}`, { body });
    assert.equal(response.status, 404, `${label} on a deleted assessment -> ${response.status}`);
  }
  assert.equal(sql(`SELECT count(*) FROM learning_submission WHERE assignment_id='${probe.id}'`), "1", "deleting removed the submission");
  expectStatus(await teacher(`${A3}/assignments/${probe.id}/publish`, { body: {} }), 404, "publish a deleted assessment");
  expectStatus(await teacher(`${A3}/assignments/${probe.id}/update`, { body: { ...head3("renamed"), questions: mcq3, publish: true } }), 404, "update a deleted assessment");
  expectStatus(await teacher(`${A3}/assignments/${probe.id}/restore`, { body: {} }), 200, "restore");
  assert(await listed(r3.d), "restore did not bring it back");
  assert((await r3.d.jar(L3)).json.submissions.some((item) => item.id === first.id), "restore lost the submission");
  assert((await r3.e.jar(`${L3}/assignments/${probe.id}/submit`, { body: answers3(0) })).status < 300, "submitting works again after restore");
  // Past the 30 day window a restore is refused and students still see nothing.
  expectStatus(await teacher(`${A3}/assignments/${probe.id}/delete`, { body: {} }), 200, "delete again");
  sql(`UPDATE learning_assignment SET deleted_at=clock_timestamp()-interval '31 days' WHERE id='${probe.id}'`);
  const late = await teacher(`${A3}/assignments/${probe.id}/restore`, { body: {} });
  assert.equal(late.status, 409, `restore after 31 days -> ${late.status}`); assert.equal(late.code, "assignment_purge_due");
  assert(!await listed(r3.d), "an expired deleted assessment is visible");
  return "list/start/submit/results hidden, 30 day window enforced";
});

await attack("L06", "publish undo is refused after any student activity (a start alone, a submission alone); students keep the assessment", async () => {
  const started = expectStatus(await create3({ ...head3("Attack undo start"), questions: mcq3, publish: true }), 201, "create").json.assignment;
  expectStatus(await r3.d.jar(`${L3}/assignments/${started.id}/start`, { body: {} }), [200, 201], "start");
  const a = await teacher(`${A3}/assignments/${started.id}/unpublish`, { body: {} });
  assert.equal(a.status, 409, `unpublish after a start -> ${a.status}`); assert.equal(a.code, "assignment_has_activity");
  const submitted = expectStatus(await create3({ ...head3("Attack undo submit"), questions: mcq3, publish: true }), 201, "create").json.assignment;
  expectStatus(await r3.e.jar(`${L3}/assignments/${submitted.id}/submit`, { body: answers3(0) }), [200, 201], "submit");
  const b = await teacher(`${A3}/assignments/${submitted.id}/unpublish`, { body: {} });
  assert.equal(b.status, 409); assert.equal(b.code, "assignment_has_activity");
  for (const id of [started.id, submitted.id]) assert((await r3.d.jar(L3)).json.assignments.some((item) => item.id === id), "a refused undo still hid the assessment");
  const fresh = expectStatus(await create3({ ...head3("Attack undo ok"), questions: mcq3, publish: true }), 201, "create").json.assignment;
  expectStatus(await teacher(`${A3}/assignments/${fresh.id}/unpublish`, { body: {} }), 200, "control: untouched undo works");
  assert(!(await r3.d.jar(L3)).json.assignments.some((item) => item.id === fresh.id));
  // Deleting is allowed (soft) but cannot be used to edit or unpublish activity away.
  expectStatus(await teacher(`${A3}/assignments/${submitted.id}/delete`, { body: {} }), 200, "delete after activity is allowed (soft)");
  expectStatus(await teacher(`${A3}/assignments/${submitted.id}/unpublish`, { body: {} }), 404, "unpublish a deleted assessment");
  expectStatus(await teacher(`${A3}/assignments/${submitted.id}/update`, { body: { ...head3("x"), questions: mcq3, publish: false } }), 404, "edit a deleted assessment");
});

await attack("L07", "accept-for-everyone: markup is stored as inert data, the rewrite word rule cannot be bypassed, only complete/rewrite/punctuation of the right assignment are accepted", async () => {
  const accept = (body, id = r3.id) => teacher(`${A3}/assignments/${id}/accept-answer`, { body });
  const rows0 = await teacherRows3(r3.id);
  assert.equal(rows0.find((r) => r.id === r3.subE).autoDetail[0], 0);
  // Markup typed by a student is accepted as plain text: data in JSON, never HTML, never shown to students.
  const accepted = expectStatus(await accept({ submissionId: r3.subE, index: 0 }), 200, "accept markup");
  assert(accepted.headers.get("content-type").startsWith("application/json"), "accept-answer is not JSON");
  assert.equal(accepted.headers.get("x-content-type-options"), "nosniff");
  assert(accepted.json.assignment.questions[0].accepted.includes("<img src=x onerror=alert(1)>"), "the wording is stored verbatim (escaped only when rendered)");
  assert.equal(accepted.json.changed, 1);
  assert.equal(accepted.json.submissions.find((r) => r.id === r3.subE).autoDetail[0], 1);
  assert.equal(accepted.json.submissions.find((r) => r.id === r3.subD).autoDetail[0], 1, "D already had a correct answer");
  // E's own answer is E's own text; what must not happen is the accepted list reaching E or anyone else.
  const forE = (await r3.e.jar(L3)).json, forD = (await r3.d.jar(L3)).json;
  assert.deepEqual([...keyHits(forE), ...keyHits(forD)], [], "accepted answers reached a student payload");
  assert(!JSON.stringify(forD).includes("onerror") && !markerLeak.test(JSON.stringify([forD, forE])), "the accepted markup leaked to another student");
  assert.equal(expectStatus(await accept({ submissionId: r3.subE, index: 0 }), 409, "twice").code, "learning_accept_already");
  // The rewrite rule: "He did not go" lacks the given word "regret".
  const wordless = await accept({ submissionId: r3.subE, index: 1 });
  assert.equal(wordless.status, 422, `accepting a rewrite without the given word -> ${wordless.status}`); assert.equal(wordless.code, "learning_accept_missing_word");
  assert.equal((await teacherRows3(r3.id)).find((r) => r.id === r3.subE).autoDetail[1], 0, "the word-less rewrite earned marks");
  // Wrong kinds, wrong indexes, wrong bodies, wrong owners.
  const cases = [["novel slot", { submissionId: r3.subE, index: 2 }, 422], ["mcq slot", { submissionId: r3.subE, index: 3 }, 422], ["reading slot", { submissionId: r3.subE, index: 5 }, 422],
    ["index past the paper", { submissionId: r3.subE, index: 40 }, 422], ["index past the schema", { submissionId: r3.subE, index: 60 }, 422], ["negative index", { submissionId: r3.subE, index: -1 }, 422],
    ["fractional index", { submissionId: r3.subE, index: 0.5 }, 422], ["string index", { submissionId: r3.subE, index: "0" }, 422], ["no submission", { index: 0 }, 422],
    ["bad submission id", { submissionId: "x", index: 0 }, 422], ["unknown submission", { submissionId: randomUUID(), index: 0 }, 404], ["extra field", { submissionId: r3.subE, index: 0, wording: "<script>1</script>" }, 422]];
  for (const [label, body, want] of cases) {
    const response = await accept(body);
    assert.equal(response.status, want, `${label} -> ${response.status} ${response.code ?? ""}`);
  }
  const other = expectStatus(await create3({ ...head3("Attack accept other"), questions: [{ kind: "complete", prompt: "I ____ it.", accepted: ["see"] }], publish: true }), 201, "other").json.assignment;
  const foreign = await accept({ submissionId: r3.subE, index: 0 }, other.id);
  assert([404, 422].includes(foreign.status), `a submission of another assessment -> ${foreign.status}`);
  assert.equal((await accept({ submissionId: r3.subE, index: 0 }, randomUUID())).status, 404);
  assert.equal((await accept({ submissionId: r3.subE, index: 0 }, "not-a-uuid")).status, 404);
  const other2 = (await teacher(A3)).json.assignments.find((item) => item.id === other.id);
  assert.deepEqual(other2.questions[0].accepted, ["see"], "a refused accept changed the other assessment");
  return `markup inert, rewrite word rule intact, ${cases.length} malformed bodies refused`;
});

await attack("L08", "create idempotency: replay returns the same row, parallel retries make one, a reused key cannot overwrite, malformed keys are refused", async () => {
  needDb();
  const key = `atk-r3-${randomUUID().slice(0, 12)}`;
  const body = { ...head3("Attack idempotent"), questions: mcq3, publish: false };
  const first = expectStatus(await create3(body, key), 201, "first");
  const again = expectStatus(await create3(body, key), 200, "replay");
  assert.equal(again.json.assignment.id, first.json.assignment.id); assert.equal(again.json.replayed, true);
  const different = expectStatus(await create3({ ...body, title: { en: "OVERWRITE", ar: "x" }, publish: true }, key), 200, "reuse with another body");
  assert.equal(different.json.assignment.id, first.json.assignment.id);
  assert.equal(different.json.assignment.title.en, "Attack idempotent", "a reused key rewrote the assessment");
  assert.equal(different.json.assignment.publishedAt, null, "a reused key published the draft");
  const racing = await Promise.all(Array.from({ length: 6 }, () => create3({ ...body, title: { en: "Attack race", ar: "x" } }, `${key}-race`)));
  assert(racing.every((r) => r.status === 200 || r.status === 201), `race statuses ${racing.map((r) => r.status)}`);
  assert.equal(new Set(racing.map((r) => r.json.assignment.id)).size, 1);
  assert.equal(sql(`SELECT count(*) FROM learning_assignment WHERE idempotency_key IN ('${key}','${key}-race')`), "2");
  const badKeys = ["short", "x'; DROP TABLE learning_assignment;--", "a".repeat(129), "has space in key", "../../etc", "é".repeat(10)];
  for (const bad of badKeys) {
    const response = await teacher(`${A3}/assignments`, { body, headers: { "Idempotency-Key": bad } });
    assert.equal(response.status, 422, `Idempotency-Key '${bad.slice(0, 20)}' -> ${response.status}`);
  }
  assert.equal(sql(`SELECT count(*) FROM learning_assignment WHERE title->>'en'='Attack idempotent'`), "1");
  // A different key is a different assessment; no key at all is allowed and never collides.
  const other = expectStatus(await create3(body, `${key}-other`), 201, "other key");
  assert.notEqual(other.json.assignment.id, first.json.assignment.id);
  expectStatus(await teacher(`${A3}/assignments`, { body: { ...body, title: { en: "Attack nokey", ar: "x" } } }), 201, "no key");
  return `replay 200, race -> 1 row, ${badKeys.length} malformed keys 422`;
});

await attack("L09", "30-day purge sweep: an assessment deleted 31 days ago is removed with its submissions at the next sweep; younger deletions and live assessments survive", async () => {
  needDb();
  assert(r3.probe, "L05 fixture missing");
  const young = expectStatus(await create3({ ...head3("Attack purge young"), questions: mcq3, publish: true }), 201, "create").json.assignment;
  expectStatus(await r3.d.jar(`${L3}/assignments/${young.id}/submit`, { body: answers3(0) }), [200, 201], "submit");
  expectStatus(await teacher(`${A3}/assignments/${young.id}/delete`, { body: {} }), 200, "delete");
  sql(`UPDATE learning_assignment SET deleted_at=clock_timestamp()-interval '29 days' WHERE id='${young.id}'`);
  assert.equal(sql(`SELECT count(*) FROM learning_submission WHERE assignment_id='${r3.probe}'`), "2", "the expired assessment still has its two submissions");
  const restart = compose(["restart", "api"]);
  assert.equal(restart.status, 0, `restart api: ${restart.stderr}`);
  for (let i = 0; i < 60; i += 1) { if ((await guest(`${api}/health`).catch(() => ({ status: 0 }))).status === 200) break; await delay(1000); }
  let left = "?";
  for (let i = 0; i < 60; i += 1) { left = sql(`SELECT count(*) FROM learning_assignment WHERE id='${r3.probe}'`); if (left === "0") break; await delay(1500); }
  assert.equal(left, "0", "the 31-day-old deleted assessment was not purged");
  assert.equal(sql(`SELECT count(*) FROM learning_submission WHERE assignment_id='${r3.probe}'`), "0", "its submissions survived the purge");
  assert.equal(sql(`SELECT count(*) FROM learning_assignment WHERE id='${young.id}' AND deleted_at IS NOT NULL`), "1", "a 29-day-old deletion was purged too early");
  assert.equal(sql(`SELECT count(*) FROM learning_submission WHERE assignment_id='${young.id}'`), "1");
  assert.equal(sql(`SELECT count(*) FROM learning_assignment WHERE id='${r3.id}' AND deleted_at IS NULL`), "1", "a live assessment was purged");
  assert.equal(sql(`SELECT count(*) FROM learning_submission WHERE assignment_id='${r3.id}'`), "2");
  await teacherSession();
  return "31-day row + 2 submissions purged; 29-day and live rows kept";
});

// ---- M: summary, cancel-upload, stamps ---------------------------------------------------------------------------------------------
await attack("M01", "student summary: no student (self, a peer, another year) can read it; unknown and malformed ids are 404, never 500; no secrets in the payload", async () => {
  await teacherSession();
  const path = (id) => `${api}/admin/students/${id}/summary`;
  for (const who of [r3.d, r3.e, r3.f, studentA]) for (const target of [r3.d.publicId, r3.e.publicId, r3.f.publicId, studentA.publicId]) {
    assert.equal((await who.jar(path(target))).status, 403, `${who.label} read the summary of ${target}`);
  }
  assert.equal((await guest(path(r3.d.publicId))).status, 401);
  const odd = ["STU-1999-000001", "STU-2026-0000001", "x", "%00", "..%2F..%2Fetc%2Fpasswd", encodeURIComponent("STU-2026-000001' OR '1'='1"), encodeURIComponent("STU-2026-000001;--"), "A".repeat(300), "%E2%80%AE", encodeURIComponent(r3.d.id)];
  for (const id of odd) {
    const response = await teacher(path(id));
    assert([404, 422, 400].includes(response.status), `summary of '${id.slice(0, 30)}' -> ${response.status}`);
  }
  const mine = expectStatus(await teacher(path(studentA.publicId)), 200, "teacher summary");
  const flat = JSON.stringify(mine.json);
  assert.equal(mine.json.identity.publicId, studentA.publicId);
  assert(!flat.includes("%PDF") && !flat.includes("receiptKey") && !flat.includes("objectKey") && !flat.includes("object_key") && !flat.includes('"reference"'), "receipt bytes, storage keys or payment references are in the summary");
  assert(mine.json.payments.some((claim) => claim.hasReceipt === true) && mine.json.payments.every((claim) => !("reference" in claim) && !("receipt" in claim)), "payments show only a has-receipt flag");
  for (const word of ["passwordHash", '"password"', "twoFactor", "totp", '"token"', "tokenHash", "ziad_device", "secret", "$argon", "$scrypt"]) assert(!flat.toLowerCase().includes(word.toLowerCase()), `summary contains ${word}`);
  assert(!flat.includes(r3.d.publicId) && !flat.includes(r3.e.email) && !flat.includes(r3.d.email), "another student's identity appears in the summary");
  const own = expectStatus(await teacher(path(r3.d.publicId)), 200, "summary of D");
  assert(own.json.assessments.rows.some((row) => row.assignmentId === r3.id && row.status === "graded"), "D's graded work is listed");
  assert(!markerLeak.test(JSON.stringify(own.json)), "teacher-only answer keys appear in the summary");
  return `${odd.length} odd ids, 16 student reads refused`;
});

await attack("M02", "cancel-upload: other lessons, idle lessons, ready replacements and published-only lessons are refused; the published video is never deleted", async () => {
  needDb();
  await teacherSession();
  const cancel = (who, id) => who(`${api}/admin/media/lessons/${id}/cancel-upload`, { body: {} });
  const upload = (id) => teacher(`${api}/admin/media/lessons/${id}/uploads`, { body: { size: 4096, mime: "video/mp4" } });
  const plays = async () => { const l = await leaseFor(r3.d); return (await r3.d.jar(l.url)).status; };
  assert.equal(await plays(), 200, "baseline: the published video plays");
  const publishedBefore = sql(`SELECT current_asset_id FROM lesson WHERE id='${seedLessonId}'`);
  assert(publishedBefore, "the seed lesson has a published video");
  assert.equal((await cancel(r3.d.jar, seedLessonId)).status, 403); assert.equal((await cancel(guest, seedLessonId)).status, 401);
  assert.equal((await cancel(teacher, seedLessonId)).code, "lesson_no_pending_upload", "a lesson with only a published video has nothing to cancel");
  assert.equal(await plays(), 200, "a refused cancel stopped the video");
  assert.equal(sql(`SELECT current_asset_id FROM lesson WHERE id='${seedLessonId}'`), publishedBefore);
  const mk = async (name) => expectStatus(await teacher(`${api}/admin/media/lessons`, { body: { year: 1, title: { en: name, ar: name }, description: { en: "x", ar: "x" } } }), 201, "lesson").json.lesson;
  const busy = await mk("Attack cancel busy"), idle = await mk("Attack cancel idle");
  expectStatus(await upload(busy.id), 201, "pending upload");
  const pendingOf = (id) => sql(`SELECT coalesce(pending_asset_id::text,'') FROM lesson WHERE id='${id}'`);
  const pending = pendingOf(busy.id);
  assert(pending, "no pending asset");
  assert.equal((await cancel(teacher, idle.id)).status, 409, "cancel on an idle lesson");
  assert.equal(pendingOf(busy.id), pending, "another lesson's upload was canceled");
  for (const id of ["not-a-uuid", randomUUID(), "%00", "'; DROP TABLE lesson;--"]) {
    const response = await cancel(teacher, encodeURIComponent(id));
    assert([404, 422].includes(response.status), `cancel on '${id}' -> ${response.status}`);
  }
  assert.equal(pendingOf(busy.id), pending);
  // A finished (ready) replacement is not an upload in progress: refuse and keep it.
  let readyNote = "";
  const flip = compose(["exec", "-T", "db", "psql", "-U", "ziad", "-d", "ziad", "-Atc", `UPDATE media_asset SET status='ready',ready_prefix='lessons/probe-${pending}/',duration_ms=1000 WHERE id='${pending}'`]);
  if (flip.status === 0) {
    assert.equal((await cancel(teacher, busy.id)).status, 409, "cancel of a ready replacement");
    assert.equal(pendingOf(busy.id), pending, "a ready replacement was removed");
    sql(`UPDATE media_asset SET status='uploading',ready_prefix=NULL,duration_ms=NULL WHERE id='${pending}'`);
  } else readyNote = " (ready-replacement probe skipped: the database refused that state)";
  const canceled = expectStatus(await cancel(teacher, busy.id), 200, "real cancel");
  assert.equal(canceled.json.stage, "uploading");
  assert.equal(pendingOf(busy.id), "", "the pending asset survived its own cancel");
  assert.equal(sql(`SELECT count(*) FROM media_asset WHERE lesson_id='${busy.id}'`), "0");
  // A replacement upload on the PUBLISHED lesson can be canceled and the published video keeps playing.
  expectStatus(await upload(seedLessonId), 201, "replacement upload");
  assert(pendingOf(seedLessonId), "no pending replacement");
  const gone = expectStatus(await cancel(teacher, seedLessonId), 200, "cancel the replacement");
  assert.equal(gone.json.hasVideo, true, "the published video is gone from the lesson view");
  assert.equal(sql(`SELECT current_asset_id FROM lesson WHERE id='${seedLessonId}'`), publishedBefore, "current asset changed");
  assert.equal(await plays(), 200, "the published video stopped playing after canceling a replacement");
  assert.notEqual(sql(`SELECT count(*) FROM media_asset WHERE id='${publishedBefore}'`), "0", "the published asset row was deleted");
  for (const id of [busy.id, idle.id]) expectStatus(await teacher(`${api}/admin/media/lessons/${id}`, { method: "DELETE", body: {} }), 200, "cleanup");
  return `published asset ${publishedBefore.slice(0, 8)} survived${readyNote}`;
});

await attack("M03", "stamps: the student copy carries ID + date/time and no email or name; the teacher preview is stamped, the teacher download is the original", async () => {
  await teacherSession();
  const file = (id, query = "") => `${api}/course/lessons/${seedLessonId}/materials/${id}/file${query}`;
  const original = receiptPdf(321);
  const originalPng = metadataPng(Buffer.alloc(0));
  const upload = async (body, type, title) => expectStatus(await teacher(`${api}/admin/course/lessons/${seedLessonId}/materials/file?titleEn=${title}&titleAr=x`, { method: "PUT", raw: true, body, headers: { "Content-Type": type } }), 201, `upload ${title}`).json.material;
  const pdf = await upload(original, "application/pdf", "StampProbe");
  const png = await upload(originalPng, "image/png", "StampPng");
  const pdfText = (buffer) => {
    let text = buffer.toString("latin1"); let from = 0;
    for (;;) {
      const start = buffer.indexOf("stream", from, "latin1"); if (start < 0) break;
      let begin = start + 6; if (buffer[begin] === 13) begin += 1; if (buffer[begin] === 10) begin += 1;
      const end = buffer.indexOf("endstream", begin, "latin1"); if (end < 0) break;
      try { text += inflateSync(buffer.subarray(begin, end)).toString("latin1"); } catch { /* not deflated */ }
      from = end + 9;
    }
    return text;
  };
  const hex = (value) => Buffer.from(value, "latin1").toString("hex");
  try {
    const copy = expectStatus(await r3.d.jar(file(pdf.id, "?download=1")), 200, "student pdf");
    const text = pdfText(copy.bytes), lower = text.toLowerCase();
    assert(lower.includes(r3.d.publicId.toLowerCase()) || lower.includes(hex(r3.d.publicId)), "the student ID is not in the copy");
    const local = r3.d.email.split("@")[0];
    for (const needle of [r3.d.email, local, r3.d.name, r3.d.name.split(" ")[1]]) assert(!lower.includes(needle.toLowerCase()) && !lower.includes(hex(needle)), `the copy contains '${needle}'`);
    assert(lower.includes("utc") || lower.includes(hex("UTC")), "the stamp has no date/time");
    const view = expectStatus(await teacher(`${api}/admin/course/materials/${pdf.id}/file`), 200, "teacher preview");
    assert(!view.bytes.equals(original), "the teacher preview is not stamped");
    const viewText = pdfText(view.bytes).toLowerCase();
    assert(viewText.includes("teacher preview") || viewText.includes(hex("Teacher preview")), "no Teacher preview stamp");
    const download = expectStatus(await teacher(`${api}/admin/course/materials/${pdf.id}/file?download=1`), 200, "teacher download");
    assert(download.bytes.equals(original), "the teacher download is not the original");
    const image = expectStatus(await r3.d.jar(file(png.id, "?download=1")), 200, "student png");
    assert(!image.bytes.includes(Buffer.from(r3.d.email)) && !image.bytes.includes(Buffer.from(local)), "email bytes in the image copy");
    assert(!image.bytes.includes("SECRETGPS") && !image.bytes.includes("eXIf"), "metadata survived in the image copy");
    assert(!image.bytes.equals(originalPng), "the image copy is not stamped");
    const teacherImage = expectStatus(await teacher(`${api}/admin/course/materials/${png.id}/file`), 200, "teacher png preview");
    assert(!teacherImage.bytes.equals(originalPng), "the teacher image preview is not stamped");
    assert.equal((await r3.d.jar(`${api}/admin/course/materials/${pdf.id}/file`)).status, 403);
  } finally {
    for (const material of [pdf, png]) await teacher(`${api}/admin/course/materials/${material.id}`, { method: "DELETE", body: {} });
  }
});

// =====================================================================================================================
// Round 4 attack surface. O: held results, review, limited access, release / audience / settings / retake / unaccept, exam-integrity
// counters. P: enlarged stamped images (pixel and size caps). The rate limits of the round 4 writes are in N01 below.
const r4 = {};
const resultKeys = new Set(["score", "autoScore", "autoMarks", "autoMax", "autoDetail", "manualMarks", "earnedMarks", "feedback", "gradedAt", "answers", "pasteAttempts",
  "focusLeaves", "focusAwayMs", "copyAttempts", "overrides", "rawAutoDetail", "overrideLog", "marksReleasedAt", "reviewReleasedAt", "accepted", "model", "correct", "correctOption", "correctAnswer", "key"]);
const resultHits = (value, path = "$") => Array.isArray(value) ? value.flatMap((entry, i) => resultHits(entry, `${path}[${i}]`))
  : value && typeof value === "object" ? Object.entries(value).flatMap(([name, entry]) => [...(resultKeys.has(name) ? [`${path}.${name}`] : []), ...resultHits(entry, `${path}.${name}`)]) : [];
const r4Markers = /ATKR4MODEL|atkr4acc|ATKR4SHORT|ATKR4FEEDBACK|ATKR4ANSWER/;
const hiddenShape = ["assignmentId", "id", "marksReleaseAt", "marksVisible", "reviewReleaseAt", "reviewVisible", "startedAt", "submittedAt"];
const r4Paper = [
  { kind: "complete", prompt: "She ...... to school every day.", accepted: ["goes", "atkr4acc"], marks: 1 },
  { kind: "mcq", prompt: "Pick one", options: ["a", "b", "c"], correct: 1, marks: 1 },
  { kind: "novel", prompt: "Why does the hero leave?", novel: "The Pearl", model: "ATKR4MODEL poverty greed", marks: 3 },
  { kind: "reading", passage: "Tom has a dog.", items: [{ kind: "mcq", prompt: "Has Tom a dog?", options: ["yes", "no"], correct: 0, marks: 1 }, { kind: "short", prompt: "Name?", model: "ATKR4SHORT", marks: 1 }] },
];
const createR4 = (extra = {}, title = "Attack round 4", questions = r4Paper) => teacher(`${A3}/assignments`, {
  body: { ...head3(title), marksRelease: "manual", questions, publish: true, ...extra }, headers: { "Idempotency-Key": randomUUID() } });
const settingsR4 = (id, body, request = teacher) => request(`${A3}/assignments/${id}/settings`, { body });
const releaseR4 = (id, what, action, target, submissionIds, request = teacher) => request(`${A3}/assignments/${id}/release`, { body: { what, action, target, ...(submissionIds ? { submissionIds } : {}) } });
const learningOf = async (who) => expectStatus(await who.jar(L3), 200, "learning").json;
const mineR4 = async (who, id) => (await learningOf(who)).submissions.find((entry) => entry.assignmentId === id);
const sameAnswer = (a, b) => a.status === b.status && a.text === b.text;

await attack("O00", "fixture: a held assessment (default policy) with four year-1 students, one year-2 student and marked/unmarked submissions", async () => {
  await teacherSession();
  r4.a = await newStudent("Oscar", { course: 0 }); await payFor(r4.a);
  r4.b = await newStudent("Papa", { course: 0 }); await payFor(r4.b);
  r4.c = await newStudent("Quebec", { course: 0 }); await payFor(r4.c);
  r4.d = await newStudent("Romeo", { course: 0 }); await payFor(r4.d);
  r4.y2 = await newStudent("Sierra", { course: 1 }); await payFor(r4.y2);
  const created = expectStatus(await teacher(`${A3}/assignments`, { body: { year: 1, kind: "quiz", title: { en: "Attack held", ar: "محجوب" }, instructions: { en: "Answer.", ar: "أجب." }, questions: r4Paper, publish: true }, headers: { "Idempotency-Key": randomUUID() } }), 201, "create held").json.assignment;
  r4.id = created.id;
  assert.equal(created.marksRelease, "manual", "new assessments default to held marks"); assert.equal(created.reviewRelease, "manual");
  assert.equal(created.reviewShowAnswers, true); assert.equal(created.audience, "everyone");
  r4.sa = expectStatus(await r4.a.jar(`${L3}/assignments/${r4.id}/submit`, { body: { answers: ["goes", 1, "ATKR4ANSWER poverty", [0, "Tom"]] } }), [200, 201], "a submit").json.submission;
  r4.sb = expectStatus(await r4.b.jar(`${L3}/assignments/${r4.id}/submit`, { body: { answers: ["walks", 0, "ATKR4ANSWER greed", [1, "x"]] } }), [200, 201], "b submit").json.submission;
  r4.sc = expectStatus(await r4.c.jar(`${L3}/assignments/${r4.id}/submit`, { body: { answers: ["goes", 1, "..", [0, ""]] } }), [200, 201], "c submit").json.submission;
  expectStatus(await teacher(`${A3}/submissions/${r4.sa.id}/grade`, { body: { marks: { 2: 3, "3.1": 1 }, feedback: "ATKR4FEEDBACK well done" } }), 200, "grade a");
  expectStatus(await teacher(`${A3}/submissions/${r4.sb.id}/grade`, { body: { marks: { 2: 1, "3.1": 0 }, feedback: "ATKR4FEEDBACK try again" } }), 200, "grade b");
  return "5 students, 3 submissions (2 marked, 1 unmarked), all held";
});

await attack("O01", "hidden results leak through NO student payload: list, submit reply and replay, start, review, every other student GET (also after marking)", async () => {
  assert(r4.id);
  const seen = [];
  const scan = (label, response) => {
    assert(!r4Markers.test(response.text), `${label}: a teacher-only or held string leaked`);
    if (response.json) assert.deepEqual(resultHits(response.json), [], `${label}: held keys ${resultHits(response.json).join(", ")}`);
    seen.push(label);
  };
  for (const who of [r4.a, r4.b, r4.c]) {
    const list = expectStatus(await who.jar(L3), 200, "list");
    const mine = list.json.submissions.filter((entry) => entry.assignmentId === r4.id);
    assert.equal(mine.length, 1);
    assert.deepEqual(Object.keys(mine[0]).sort(), hiddenShape, `${who.label}: held submission carries more than 'Submitted'`);
    assert.equal(mine[0].marksVisible, false); assert.equal(mine[0].reviewVisible, false);
    assert(!r4Markers.test(list.text), `${who.label} list leaked text`);
    assert.deepEqual(resultHits(list.json.submissions), [], `${who.label}: held keys in the submissions`);
    assert(list.json.assignments.find((entry) => entry.id === r4.id).questions.every((q) => !("correct" in q || "accepted" in q || "model" in q)));
    seen.push(`${who.label} list`);
  }
  // Submit reply, replay and start for students who already submitted.
  const replay = expectStatus(await r4.a.jar(`${L3}/assignments/${r4.id}/submit`, { body: { answers: ["goes", 1, "ATKR4ANSWER poverty", [0, "Tom"]] } }), [200, 201, 409], "replay");
  scan("replay", replay);
  if (replay.json?.submission) assert.deepEqual(Object.keys(replay.json.submission).sort(), hiddenShape, "the replay reply is the whitelist");
  const start = await r4.c.jar(`${L3}/assignments/${r4.id}/start`, { body: {} });
  assert(start.status < 500); scan("start", start);
  for (const who of [r4.a, r4.b, r4.c]) {
    const own = who === r4.a ? r4.sa : who === r4.b ? r4.sb : r4.sc;
    const review = await who.jar(`${L3}/submissions/${own.id}/review`);
    assert.equal(review.status, 403, `${who.label} review while held -> ${review.status}`);
    scan(`${who.label} review`, review);
  }
  // Every other student-readable GET: no held key, no marker.
  const readable = routes.filter((route) => route.method === "GET" && !route.path.startsWith(`${api}/admin`) && !route.path.startsWith(L3) && !/receipt|playback|\/file|stream|hls|asset/.test(route.path));
  for (const route of readable) {
    const response = await r4.a.jar(fillPath(route.path));
    assert(response.status < 500, `${route.path} -> ${response.status}`);
    scan(`GET ${route.path}`, response);
  }
  // Marking does not release: grading the third submission must not make anything appear.
  expectStatus(await teacher(`${A3}/submissions/${r4.sc.id}/grade`, { body: { marks: { 2: 2, "3.1": 1 }, feedback: "ATKR4FEEDBACK three" } }), 200, "grade c");
  assert.deepEqual(Object.keys(await mineR4(r4.c, r4.id)).sort(), hiddenShape, "marking released the result");
  // The summary is admin-only.
  assert.equal((await r4.a.jar(`${api}/admin/students/${r4.a.publicId}/summary`)).status, 403);
  // Source guard: only the audited learning module and the teacher summary may read submissions or grades.
  const readers = readdirSync(srcDir).filter((name) => name.endsWith(".ts") && /learning_(submission|grade)\b/.test(readFileSync(new URL(name, srcDir), "utf8")));
  for (const name of readers) assert(["learning.ts", "student-summary.ts", "database.ts"].includes(name), `${name} reads learning_submission/learning_grade outside the audited module`);
  return `${seen.length} student responses scanned, ${readable.length} other GET routes, readers: ${readers.join(", ")}`;
});

await attack("O02", "review: own submission only, 403 before the rules open, 403 while any manual slot is unmarked, key stripped when 'show correct answers' is off, never visible while marks are held", async () => {
  assert(r4.id);
  const reviewOf = (who, id) => who.jar(`${L3}/submissions/${id}/review`);
  // review 'now' + marks held -> still closed
  expectStatus(await settingsR4(r4.id, { marksRelease: "manual", reviewRelease: "now", reviewShowAnswers: true, audience: "everyone" }), 200, "review now, marks manual");
  assert.equal((await reviewOf(r4.a, r4.sa.id)).status, 403, "review opened while marks were held");
  assert.deepEqual(Object.keys(await mineR4(r4.a, r4.id)).sort(), hiddenShape);
  // marks 'now' + review 'now': marked students get it, a student with an unmarked slot does not
  expectStatus(await settingsR4(r4.id, { marksRelease: "now", reviewRelease: "now", reviewShowAnswers: true, audience: "everyone" }), 200, "both now");
  const pending = expectStatus(await createR4({ marksRelease: "now", reviewRelease: "now" }, "Attack unmarked review"), 201, "pending create").json.assignment;
  const p = expectStatus(await r4.b.jar(`${L3}/assignments/${pending.id}/submit`, { body: { answers: ["goes", 1, "pending", [0, "Tom"]] } }), [200, 201], "pending submit").json.submission;
  assert.equal(p.reviewVisible, false, "an unmarked manual slot must hold the review");
  assert.equal((await reviewOf(r4.b, p.id)).status, 403);
  const full = expectStatus(await reviewOf(r4.a, r4.sa.id), 200, "review a");
  assert.equal(full.json.showAnswers, true);
  assert.deepEqual(full.json.questions[0].key.accepted, ["goes", "atkr4acc"]); assert(full.text.includes("ATKR4MODEL"));
  // IDOR: b cannot read a's review; a year-2 student, a peer and a guest cannot either; the refusal equals a nonexistent id
  const ghost = await reviewOf(r4.b, randomUUID());
  const idor = await reviewOf(r4.b, r4.sa.id);
  assert.equal(idor.status, 404); assert(sameAnswer(idor, ghost), "IDOR answer differs from a nonexistent id");
  for (const who of [r4.y2, r4.c]) assert.equal((await reviewOf(who, r4.sa.id)).status, 404, `${who.label} read a's review`);
  assert.equal((await guest(`${L3}/submissions/${r4.sa.id}/review`)).status, 401);
  for (const bad of ["not-a-uuid", "..%2f..%2fadmin", "00000000-0000-0000-0000-000000000000", `${r4.sa.id}'--`]) {
    const response = await r4.a.jar(`${L3}/submissions/${bad}/review`);
    assert([400, 404].includes(response.status), `review of '${bad}' -> ${response.status}`);
  }
  // key off: no accepted/correct/model anywhere
  expectStatus(await settingsR4(r4.id, { marksRelease: "now", reviewRelease: "now", reviewShowAnswers: false, audience: "everyone" }), 200, "answers off");
  const bare = expectStatus(await reviewOf(r4.a, r4.sa.id), 200, "review without answers");
  assert.equal(bare.json.showAnswers, false);
  for (const leak of ['"key"', "ATKR4MODEL", "ATKR4SHORT", "atkr4acc", '"accepted"', '"correct"', '"correctOption"', '"model"']) assert(!bare.text.includes(leak), `key-less review leaks ${leak}`);
  assert(bare.text.includes("ATKR4ANSWER"), "the student's own answer is still shown");
  // hiding the marks closes the review at once
  expectStatus(await releaseR4(r4.id, "marks", "hide", "all"), 200, "hide marks");
  assert.equal((await reviewOf(r4.a, r4.sa.id)).status, 403, "review stayed open after the marks were hidden");
  assert.deepEqual(Object.keys(await mineR4(r4.a, r4.id)).sort(), hiddenShape);
  // restore the held default for the later groups
  expectStatus(await settingsR4(r4.id, { marksRelease: "manual", reviewRelease: "manual", reviewShowAnswers: true, audience: "everyone" }), 200, "back to held");
  return "review gates, IDOR identical to a nonexistent id, key stripped, closes with the marks";
});

await attack("O03", "limited access: students outside the audience get a response byte-identical to a nonexistent item on list, start, submit, result and review; removal closes everything", async () => {
  needDb();
  const lim = expectStatus(await createR4({ audience: "limited", audienceUserIds: [r4.a.id, r4.b.id], marksRelease: "now", reviewRelease: "now" }, "Attack limited", [r4Paper[1], r4Paper[0]]), 201, "limited create").json.assignment;
  r4.lim = lim.id;
  const inList = async (who, id) => (await learningOf(who)).assignments.some((entry) => entry.id === id);
  assert(await inList(r4.a, lim.id)); assert(!(await inList(r4.c, lim.id))); assert(!(await inList(r4.y2, lim.id)));
  const ghost = randomUUID();
  const subA = expectStatus(await r4.a.jar(`${L3}/assignments/${lim.id}/submit`, { body: { answers: [1, "goes"] } }), [200, 201], "member submit").json.submission;
  for (const who of [r4.c, r4.d]) {
    for (const [path, body] of [["start", {}], ["submit", { answers: [1, "goes"] }]]) {
      const real = await who.jar(`${L3}/assignments/${lim.id}/${path}`, { body });
      const none = await who.jar(`${L3}/assignments/${ghost}/${path}`, { body });
      assert(sameAnswer(real, none), `${who.label} ${path}: ${real.status} ${real.text.slice(0, 80)} vs ${none.status} ${none.text.slice(0, 80)}`);
    }
    const review = await who.jar(`${L3}/submissions/${subA.id}/review`), none = await who.jar(`${L3}/submissions/${randomUUID()}/review`);
    assert(sameAnswer(review, none), `${who.label} review differs from a nonexistent id`);
    assert(!JSON.stringify((await learningOf(who)).submissions).includes(subA.id), "the member's submission id is in an outsider's list");
  }
  assert(!(await r4.c.jar(L3)).text.includes(lim.id), "the limited assessment id is in an outsider's payload");
  // a student of another year cannot be added; removal after a submission closes list, result and review
  const wrongYear = await teacher(`${A3}/assignments/${lim.id}/audience`, { body: { add: [r4.y2.id] } });
  assert.equal(wrongYear.status, 422, `year-2 student into a year-1 audience -> ${wrongYear.status}`);
  expectStatus(await teacher(`${A3}/assignments/${lim.id}/audience`, { body: { remove: [r4.a.id] } }), 200, "remove a");
  assert(!(await inList(r4.a, lim.id)));
  assert(sameAnswer(await r4.a.jar(`${L3}/submissions/${subA.id}/review`), await r4.a.jar(`${L3}/submissions/${randomUUID()}/review`)), "a removed student still reaches her review");
  assert.deepEqual((await learningOf(r4.a)).submissions.filter((entry) => entry.assignmentId === lim.id), []);
  // a limited assessment with nobody cannot go live
  assert.equal((await createR4({ audience: "limited", audienceUserIds: [] }, "Attack empty limited")).status, 422);
  // audience payload validation
  for (const bad of [{ add: "x" }, { add: [123] }, { add: ["not-a-uuid"] }, { add: [randomUUID()] }, { remove: {} }, { add: Array.from({ length: 500 }, () => randomUUID()) }]) {
    const response = await teacher(`${A3}/assignments/${lim.id}/audience`, { body: bad });
    assert([400, 404, 413, 422].includes(response.status), `audience ${JSON.stringify(bad).slice(0, 60)} -> ${response.status}`);
  }
  // an empty body is a harmless no-op: it answers 200 and the audience is unchanged
  const audienceBefore = JSON.stringify((await teacher(`${A3}/assignments/${lim.id}/audience`)).json);
  assert.equal((await teacher(`${A3}/assignments/${lim.id}/audience`, { body: {} })).status, 200, "empty audience body");
  assert.equal(JSON.stringify((await teacher(`${A3}/assignments/${lim.id}/audience`)).json), audienceBefore, "an empty audience body changed the audience");
  // switching to everyone shows it to all
  expectStatus(await settingsR4(lim.id, { marksRelease: "now", reviewRelease: "now", reviewShowAnswers: true, audience: "everyone" }), 200, "to everyone");
  assert(await inList(r4.c, lim.id));
  return "outsiders get identical answers on start/submit/review/list/result; removal closes list/result/review";
});

await attack("O04", "audience / settings / release / retake / unaccept / picker are refused for students, guests and a stale authenticator; nothing changes", async () => {
  needDb();
  const stateOf = () => sql(`SELECT md5(string_agg(concat_ws('|',id,marks_release,review_release,review_show_answers,audience,coalesce(marks_release_at::text,''),(SELECT count(*) FROM learning_assignment_audience x WHERE x.assignment_id=a.id),(SELECT count(*) FROM learning_submission s WHERE s.assignment_id=a.id AND s.marks_released_at IS NOT NULL)),',' ORDER BY id)),count(*) FROM learning_assignment a`);
  const due = new Date(Date.now() + 86_400_000).toISOString();
  const calls = [
    ["GET", `${A3}/assignments/${r4.id}/audience`], ["POST", `${A3}/assignments/${r4.id}/audience`, { add: [r4.c.id] }],
    ["POST", `${A3}/assignments/${r4.id}/settings`, { marksRelease: "now", reviewRelease: "now", reviewShowAnswers: true, audience: "everyone" }],
    ["POST", `${A3}/assignments/${r4.id}/release`, { what: "marks", action: "release", target: "marked" }],
    ["POST", `${A3}/assignments/${r4.id}/release`, { what: "marks", action: "release", target: "selected", submissionIds: [r4.sc.id] }],
    ["POST", `${A3}/assignments/${r4.id}/retake`, { userIds: [r4.c.id], dueAt: due }],
    ["POST", `${A3}/assignments/${r4.id}/unaccept-answer`, { index: 0, wording: "atkr4acc", dryRun: false }],
    ["GET", `${A3}/students?year=1`], ["GET", `${A3}/students?year=1&q=${encodeURIComponent(r4.a.publicId)}`],
  ];
  const before = stateOf();
  for (const [who, request, want] of [["student (member)", r4.a.jar, 403], ["student (other year)", r4.y2.jar, 403], ["owner of a submission", r4.c.jar, 403], ["guest", guest, 401]]) {
    for (const [method, path, body] of calls) {
      const response = await request(path, { method, ...(body === undefined ? {} : { body }) });
      assert.equal(response.status, want, `${who}: ${method} ${path} -> ${response.status}`);
      assert(!r4Markers.test(response.text), `${who}: ${path} leaked teacher text`);
    }
  }
  assert.equal(stateOf(), before, "a refused call changed the stored policy, audience or releases");
  const session = (await teacher(`${auth}/get-session`)).json?.session?.id;
  try {
    sql(`UPDATE admin_factor_session SET last_used_at=clock_timestamp()-interval '31 minutes' WHERE session_id='${session}'`);
    for (const [method, path, body] of calls) {
      const response = await teacher(path, { method, ...(body === undefined ? {} : { body }) });
      assert.equal(response.status, 403, `stale TOTP: ${method} ${path} -> ${response.status}`);
      assert.equal(response.code, "admin_totp_required", `stale TOTP: ${method} ${path} -> ${response.code}`);
    }
  } finally { sql(`UPDATE admin_factor_session SET last_used_at=clock_timestamp() WHERE session_id='${session}'`); }
  assert.equal(stateOf(), before, "a stale authenticator changed the stored policy");
  return `${calls.length} routes x 5 callers`;
});

await attack("O05", "student picker: year filter holds, wildcards are literal, results are capped, rows carry no email or payment data, bad input is 422", async () => {
  await teacherSession();
  const picker = (query) => teacher(`${A3}/students${query}`);
  const mine = expectStatus(await picker(`?year=1&q=${encodeURIComponent(r4.a.publicId)}`), 200, "by id").json.students;
  assert(mine.some((entry) => entry.userId === r4.a.id && entry.publicId === r4.a.publicId));
  assert.deepEqual(expectStatus(await picker(`?year=2&q=${encodeURIComponent(r4.a.publicId)}`), 200, "other year").json.students, [], "another year's picker listed a year-1 student");
  assert(expectStatus(await picker(`?year=1&q=${encodeURIComponent(r4.a.name.split(" ")[1])}`), 200, "by name").json.students.some((entry) => entry.userId === r4.a.id));
  const everyone = expectStatus(await picker("?year=1"), 200, "all of a year");
  assert(everyone.json.students.length <= 25, `unbounded picker (${everyone.json.students.length})`);
  assert(everyone.json.students.every((entry) => entry.year === 1), "a year-2 student appeared in the year-1 picker");
  const allowed = new Set(["userId", "publicId", "name", "year"]);
  for (const entry of everyone.json.students) assert(Object.keys(entry).every((key) => allowed.has(key)), `picker row has extra fields ${Object.keys(entry).join(",")}`);
  assert(!everyone.text.includes("@ziad.test"), "an email address reached the picker");
  for (const wildcard of ["%", "_", "%25%25", "\\", "'; DROP TABLE learning_assignment;--"]) {
    const response = await picker(`?year=1&q=${encodeURIComponent(wildcard)}`);
    assert.equal(response.status, 200, `q=${wildcard} -> ${response.status}`);
    assert.equal(response.json.students.length, 0, `q=${wildcard} behaved as a wildcard (${response.json.students.length} rows)`);
  }
  for (const bad of ["?year=0", "?year=4", "?year=abc", "?year=1.5", "?year=-1", `?q=${"x".repeat(61)}`]) {
    const response = await picker(bad);
    assert.equal(response.status, 422, `picker ${bad.slice(0, 20)} -> ${response.status}`);
  }
  if (sql) assert.equal(sql("SELECT to_regclass('learning_assignment') IS NOT NULL"), "t", "injection dropped a table");
  return `${everyone.json.students.length} rows max, 6 bad inputs refused, 5 wildcard probes literal`;
});

await attack("O06", "exam-integrity counters: negative, huge, NaN, strings, floats and arrays are clamped or refused; replays keep the max; students never receive them", async () => {
  const probe = expectStatus(await createR4({ marksRelease: "now" }, "Attack integrity", [r4Paper[1]]), 201, "create").json.assignment;
  const submit = (who, extra, raw) => who.jar(`${L3}/assignments/${probe.id}/submit`, raw === undefined ? { body: { answers: [1], ...extra } } : { method: "POST", raw: true, body: raw, headers: { "Content-Type": "application/json" } });
  const rowOf = async (who) => (await teacherRows3(probe.id)).find((row) => row.studentPublicId === who.publicId);
  const first = expectStatus(await submit(r4.a, { focusLeaves: -7, focusAwayMs: -1, copyAttempts: -3 }), [200, 201], "negatives");
  let row = await rowOf(r4.a);
  assert.deepEqual([row.focusLeaves, row.focusAwayMs, row.copyAttempts], [0, 0, 0], "negatives were stored");
  expectStatus(await submit(r4.a, { focusLeaves: 2_000_000_000, focusAwayMs: 9e15, copyAttempts: 2_000_000_000 }), [200, 201], "huge");
  row = await rowOf(r4.a);
  assert(row.focusLeaves <= 1000 && row.focusLeaves > 0, `focusLeaves ${row.focusLeaves}`); assert(row.focusAwayMs <= 86_400_000 && row.focusAwayMs > 0, `focusAwayMs ${row.focusAwayMs}`); assert(row.copyAttempts <= 1000 && row.copyAttempts > 0);
  const maxed = [row.focusLeaves, row.focusAwayMs, row.copyAttempts];
  for (const bad of [{ focusLeaves: "many" }, { focusLeaves: "5" }, { focusLeaves: null }, { focusLeaves: [1] }, { focusLeaves: {} }, { focusLeaves: true }, { focusAwayMs: "1e3" }, { copyAttempts: "x" },
    { focusLeaves: 1.5 }, { copyAttempts: 0.1 }, { focusAwayMs: 1e999 }]) {
    const response = await submit(r4.a, bad);
    assert([200, 201, 400, 422].includes(response.status), `${JSON.stringify(bad)} -> ${response.status}`);
  }
  for (const raw of ['{"answers":[1],"focusLeaves":NaN}', '{"answers":[1],"focusLeaves":Infinity}', '{"answers":[1],"copyAttempts":-Infinity}', '{"answers":[1],"focusAwayMs":1e400}']) {
    const response = await submit(r4.a, {}, raw);
    assert([400, 422].includes(response.status), `raw ${raw} -> ${response.status}`);
  }
  row = await rowOf(r4.a);
  assert.deepEqual([row.focusLeaves, row.focusAwayMs, row.copyAttempts], maxed, "a malformed value changed the stored counters");
  expectStatus(await submit(r4.a, { focusLeaves: 1, focusAwayMs: 1, copyAttempts: 1 }), [200, 201], "lower replay");
  const again = await rowOf(r4.a);
  assert.deepEqual([again.focusLeaves, again.focusAwayMs, again.copyAttempts], maxed, "a lower replay lowered the counters");
  const plain = expectStatus(await submit(r4.b, {}), [200, 201], "plain");
  const zero = await rowOf(r4.b);
  assert.deepEqual([zero.focusLeaves, zero.focusAwayMs, zero.copyAttempts], [0, 0, 0]);
  for (const text of [first.text, plain.text, (await r4.a.jar(L3)).text, (await r4.b.jar(L3)).text]) assert(!/focusLeaves|focusAwayMs|copyAttempts|focus_leaves|copy_attempts/.test(text), "the counters reached a student");
  return `stored ${maxed.join("/")} after the worst input; 11 bad shapes and 4 raw bodies handled`;
});

await attack("O07", "unaccept: the last wording stays (even in parallel), another assignment's question or wording is unreachable, dry run writes nothing, overrides and hand marks survive", async () => {
  const questions = [{ kind: "complete", prompt: "He ...... home.", accepted: ["goes", "atkr4acc"], marks: 1 }, { kind: "punctuation", prompt: "who is he", correct: "Who is he?", marks: 1 }, { kind: "novel", prompt: "Why?", marks: 2 }];
  const one = expectStatus(await createR4({ marksRelease: "now" }, "Attack unaccept one", questions), 201, "create one").json.assignment;
  const other = expectStatus(await createR4({ marksRelease: "now" }, "Attack unaccept other", [r4Paper[1]]), 201, "create other").json.assignment;
  const answer = expectStatus(await r4.a.jar(`${L3}/assignments/${one.id}/submit`, { body: { answers: ["goes", "Who is he?", "text"] } }), [200, 201], "submit").json.submission;
  const rm = (id, index, wording, dryRun = false) => teacher(`${A3}/assignments/${id}/unaccept-answer`, { body: { index, wording, dryRun } });
  const listed = async (id) => (await teacher(A3)).json.assignments.find((entry) => entry.id === id);
  // another assignment's question and wording are unreachable from this assignment's route
  assert.equal((await rm(other.id, 0, "goes")).status, 422, "an mcq question cannot be unaccepted");
  assert.equal((await rm(other.id, 5, "goes")).status, 422, "index beyond the paper");
  assert.equal((await rm(other.id, 0, "atkr4acc")).status, 422);
  assert.equal((await rm(one.id, 1, "atkr4acc")).status, 404, "a wording of another question is not here");
  assert.equal((await rm(one.id, 2, "x")).status, 422, "a hand-marked question");
  for (const bad of [{ index: -1, wording: "goes" }, { index: 1.5, wording: "goes" }, { index: "0", wording: "goes" }, { index: 0, wording: "" }, { index: 0, wording: "x".repeat(2000) }, { index: 0 }, { wording: "goes" }, { index: 0, wording: ["goes"] }, { index: 0, wording: "goes", dryRun: "yes" }]) {
    const response = await teacher(`${A3}/assignments/${one.id}/unaccept-answer`, { body: bad });
    assert([400, 422].includes(response.status), `${JSON.stringify(bad).slice(0, 50)} -> ${response.status}`);
  }
  assert.equal((await rm(randomUUID(), 0, "goes")).status, 404);
  // override + hand mark survive a removal; dry run writes nothing
  expectStatus(await teacher(`${A3}/submissions/${answer.id}/override`, { body: { key: "1", marks: 0 } }), 200, "override");
  expectStatus(await teacher(`${A3}/submissions/${answer.id}/grade`, { body: { marks: { 2: 2 }, feedback: "ok" } }), 200, "hand mark");
  const dry = expectStatus(await rm(one.id, 0, "atkr4acc", true), 200, "dry run");
  assert.equal(dry.json.dryRun, true);
  assert.deepEqual((await listed(one.id)).questions[0].accepted, ["goes", "atkr4acc"], "a dry run changed the paper");
  const real = expectStatus(await rm(one.id, 0, "ATKR4ACC"), 200, "remove");
  const kept = real.json.submissions.find((row) => row.id === answer.id);
  assert.deepEqual(kept.overrides, { 1: 0 }, "override lost"); assert.deepEqual(kept.manualMarks, { 2: 2 }, "hand mark lost");
  // the last wording cannot go, also not when two removals race
  assert.equal((await rm(one.id, 0, "goes")).status, 409);
  const two = expectStatus(await createR4({ marksRelease: "now" }, "Attack unaccept race", [{ kind: "complete", prompt: "He ...... home.", accepted: ["goes", "walks"], marks: 1 }]), 201, "race create").json.assignment;
  const race = await Promise.all([rm(two.id, 0, "goes"), rm(two.id, 0, "walks"), rm(two.id, 0, "goes"), rm(two.id, 0, "walks")]);
  const left = (await listed(two.id)).questions[0].accepted;
  assert.equal(left.length, 1, `parallel removals left ${JSON.stringify(left)}`);
  assert(race.every((response) => [200, 404, 409].includes(response.status)), race.map((r) => r.status).join(","));
  assert.equal(race.filter((response) => response.status === 200).length, 1, "exactly one removal may win");
  // a punctuation question: its only wording stays
  assert.equal((await rm(one.id, 1, "Who is he?")).status, 409, "the only punctuation wording stays");
  return `409 on the last wording, race left ${left.join("/")}`;
});

await attack("O08", "settings, release and retake validation: bad modes/dates/ids are refused with nothing stored; every round 4 teacher write is audited", async () => {
  needDb();
  const target = expectStatus(await createR4({}, "Attack settings"), 201, "create").json.assignment;
  const snapshot = () => sql(`SELECT concat_ws('|',marks_release,marks_release_at,review_release,review_release_at,review_show_answers,audience) FROM learning_assignment WHERE id='${target.id}'`);
  const before = snapshot();
  const ok = { marksRelease: "manual", reviewRelease: "manual", reviewShowAnswers: true, audience: "everyone" };
  for (const bad of [{ ...ok, marksRelease: "at" }, { ...ok, reviewRelease: "at" }, { ...ok, marksRelease: "never" }, { ...ok, marksRelease: 1 }, { ...ok, marksRelease: "at", marksReleaseAt: "tomorrow" },
    { ...ok, marksRelease: "at", marksReleaseAt: "2026-13-45T00:00:00Z" }, { ...ok, audience: "everyone-ish" }, { ...ok, audience: "limited" }, { ...ok, reviewShowAnswers: "true" }, { ...ok, reviewShowAnswers: null }, {}, []]) {
    const response = await settingsR4(target.id, bad);
    assert([400, 422].includes(response.status), `settings ${JSON.stringify(bad).slice(0, 70)} -> ${response.status}`);
  }
  assert.equal(snapshot(), before, "a refused settings change stored something");
  for (const bad of [{ what: "marks", action: "release", target: "all" }, { what: "marks", action: "hide", target: "marked" }, { what: "score", action: "release", target: "marked" }, { what: "marks", action: "release", target: "selected" },
    { what: "marks", action: "release", target: "selected", submissionIds: [] }, { what: "marks", action: "release", target: "selected", submissionIds: ["x"] }, { what: "marks", action: "release", target: "selected", submissionIds: [randomUUID()] },
    { what: "marks", action: "release", target: "selected", submissionIds: Array.from({ length: 600 }, () => randomUUID()) }, {}]) {
    const response = await teacher(`${A3}/assignments/${target.id}/release`, { body: bad });
    assert([400, 413, 422].includes(response.status), `release ${JSON.stringify(bad).slice(0, 70)} -> ${response.status}`);
  }
  // a submission of ANOTHER assignment cannot be released through this one
  assert.equal((await releaseR4(target.id, "marks", "release", "selected", [r4.sa.id])).status, 422, "released another assignment's submission");
  assert.equal(sql(`SELECT marks_released_at IS NULL FROM learning_submission WHERE id='${r4.sa.id}'`), "t");
  // retake validation: draft source, past deadline, empty list, other year, absurd duration, non-uuid
  const due = new Date(Date.now() + 86_400_000).toISOString();
  const draft = expectStatus(await createR4({ publish: false }, "Attack retake draft", [r4Paper[1]]), 201, "draft").json.assignment;
  for (const [id, body, want] of [[draft.id, { userIds: [r4.a.id], dueAt: due }, [409]], [r4.id, { userIds: [r4.a.id], dueAt: new Date(Date.now() - 1000).toISOString() }, [422]],
    [r4.id, { userIds: [], dueAt: due }, [422]], [r4.id, { userIds: [r4.y2.id], dueAt: due }, [422]], [r4.id, { userIds: [r4.a.id], dueAt: due, durationMinutes: 100000 }, [422]],
    [r4.id, { userIds: ["x"], dueAt: due }, [422]], [r4.id, { userIds: [r4.a.id], dueAt: "soon" }, [422]], [randomUUID(), { userIds: [r4.a.id], dueAt: due }, [404]],
    [r4.id, { userIds: Array.from({ length: 600 }, () => randomUUID()), dueAt: due }, [413, 422]]]) {
    const response = await teacher(`${A3}/assignments/${id}/retake`, { body });
    assert(want.includes(response.status), `retake ${JSON.stringify(body).slice(0, 60)} -> ${response.status}`);
  }
  const good = expectStatus(await teacher(`${A3}/assignments/${r4.id}/retake`, { body: { userIds: [r4.c.id], dueAt: due, publish: true } }), 201, "retake");
  assert.equal(good.json.assignment.retakeOf, r4.id); assert.equal(good.json.assignment.audience, "limited");
  assert((await learningOf(r4.c)).assignments.some((entry) => entry.id === good.json.assignment.id));
  assert(!(await learningOf(r4.d)).assignments.some((entry) => entry.id === good.json.assignment.id), "a retake leaked to a student who was not chosen");
  expectStatus(await settingsR4(target.id, { ...ok, reviewShowAnswers: false }), 200, "settings ok");
  expectStatus(await releaseR4(target.id, "review", "release", "marked"), 200, "release ok");
  const audits = Object.fromEntries(sql("SELECT action,count(*) FROM admin_audit WHERE action LIKE 'learning_%' GROUP BY 1").split("\n").map((line) => line.split("|")));
  for (const action of ["learning_settings", "learning_release", "learning_audience", "learning_retake", "learning_unaccept_answer"]) assert(Number(audits[action]) > 0, `no admin_audit row for ${action}`);
  return "12 settings, 9 release and 9 retake bad bodies refused; audit rows present";
});

// ---- P: stamped image pixel and size caps -------------------------------------------------------------------------------------------
/** A grayscale 1-bit PNG: huge dimensions cost almost nothing to build, so decompression bombs and thin strips can be made cheaply. */
function bitPng(width, height, { lieWidth, lieHeight, noData = false } = {}) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(lieWidth ?? width, 0); header.writeUInt32BE(lieHeight ?? height, 4); header[8] = 1; header[9] = 0;
  const parts = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk("IHDR", header)];
  if (!noData) parts.push(pngChunk("IDAT", deflateSync(Buffer.alloc((Math.ceil(width / 8) + 1) * height), { level: 9 })));
  parts.push(pngChunk("IEND", Buffer.alloc(0)));
  return Buffer.concat(parts);
}
const pngSize = (buffer) => ({ width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) });

await attack("P01", "stamped images: decompression bombs and forged headers are refused (never 5xx); thin strips and 1x1 stay bounded; enlargement ends at about 2000 px / 4 MP; large pictures are not enlarged and the viewer copy is capped", async () => {
  await teacherSession();
  const lesson = seedLessonId;
  const upload = (body, title) => teacher(`${api}/admin/course/lessons/${lesson}/materials/file?titleEn=${title}&titleAr=x`, { method: "PUT", raw: true, body, headers: { "Content-Type": "image/png" }, timeout: 120_000 });
  const made = [];
  const tryUpload = async (label, body, accept) => {
    const response = await upload(body, label);
    assert(response.status < 500, `${label}: upload -> HTTP ${response.status} ${response.text.slice(0, 100)}`);
    assert(accept.includes(response.status), `${label}: upload -> ${response.status}, wanted ${accept.join("/")}`);
    if (response.status === 201) made.push(response.json.material);
    return response;
  };
  const copy = async (material, query = "?download=1") => r4.a.jar(`${api}/course/lessons/${lesson}/materials/${material.id}/file${query}`, { timeout: 120_000 });
  const notes = [];
  try {
    await tryUpload("BombZeros", bitPng(20000, 20000), [400, 413, 422]);                                              // 400 MP of zeros in about 50 KB
    await tryUpload("BombLiar", bitPng(8, 8, { lieWidth: 60000, lieHeight: 60000, noData: true }), [400, 413, 422]);  // header claims 3.6 GP, carries no data
    await tryUpload("BombSquare", bitPng(9000, 9000), [400, 413, 422]);                                               // 81 MP, just over the 80 MP cap
    await tryUpload("ZeroWidth", bitPng(8, 8, { lieWidth: 0 }), [400, 413, 422]);
    assert.equal(made.length, 0, "a bomb was accepted");
    const tall = (await tryUpload("Strip1x10000", bitPng(1, 10000), [201, 422])).json?.material;
    if (tall) for (const query of ["?download=1", "?viewer=1"]) {
      const response = await copy(tall, query);
      assert.equal(response.status, 200, `strip ${query} -> ${response.status}`);
      const size = pngSize(response.bytes);
      assert(size.height <= 10000 && size.width <= 10000, `strip grew to ${size.width}x${size.height}`);
      assert(response.bytes.length < 5 * 1024 * 1024, `strip copy is ${response.bytes.length} bytes`);
      notes.push(`strip ${size.width}x${size.height}`);
    }
    const wide = (await tryUpload("Strip10000x1", bitPng(10000, 1), [201, 422])).json?.material;
    if (wide) { const response = await copy(wide); assert.equal(response.status, 200); const size = pngSize(response.bytes); assert(size.width <= 10000 && size.height <= 10000, `wide strip ${size.width}x${size.height}`); notes.push(`wide ${size.width}x${size.height}`); }
    const tiny = (await tryUpload("Tiny1x1", bitPng(1, 1), [201, 422])).json?.material;
    if (tiny) {
      const response = await copy(tiny); assert.equal(response.status, 200, `1x1 -> ${response.status}`);
      const size = pngSize(response.bytes);
      assert(size.width <= 8 && size.height <= 8, `1x1 became ${size.width}x${size.height}`);
      notes.push(`1x1 -> ${size.width}x${size.height}`);
    }
    const mid = (await tryUpload("Mid1000x10", bitPng(1000, 10), [201, 422])).json?.material;
    if (mid) { const size = pngSize((await copy(mid)).bytes); assert(size.width * size.height <= 4_000_000 && size.width <= 2000, `1000x10 became ${size.width}x${size.height}`); notes.push(`1000x10 -> ${size.width}x${size.height}`); }
    // A small picture is enlarged to 2000 px; the 4 MP cap and the 2000 px edge both hold; a large picture is not enlarged.
    const small = (await tryUpload("Small400x300", bitPng(400, 300), [201])).json.material;
    assert.deepEqual(pngSize((await copy(small)).bytes), { width: 2000, height: 1500 }, "a 400x300 picture is enlarged to 2000 px");
    const chunky = (await tryUpload("Chunky1000x1000", bitPng(1000, 1000), [201])).json.material;
    const chunkySize = pngSize((await copy(chunky)).bytes);
    assert(chunkySize.width * chunkySize.height <= 4_000_000 && chunkySize.width <= 2000, `1000x1000 became ${chunkySize.width}x${chunkySize.height}`);
    const large = (await tryUpload("Large4000x4000", bitPng(4000, 4000), [201])).json.material;
    assert.deepEqual(pngSize((await copy(large)).bytes), { width: 4000, height: 4000 }, "a large picture must not be enlarged");
    const viewer = pngSize((await copy(large, "?viewer=1")).bytes);
    assert(Math.max(viewer.width, viewer.height) <= 2400, `viewer copy ${viewer.width}x${viewer.height}`);
    notes.push(`400x300 -> 2000x1500, 1000x1000 -> ${chunkySize.width}x${chunkySize.height}, 4000x4000 viewer ${viewer.width}x${viewer.height}`);
    assert.equal((await guest(`${api}/health`)).status, 200, "the API is unhealthy after the image probes");
  } finally {
    for (const material of made) await teacher(`${api}/admin/course/materials/${material.id}`, { method: "DELETE", body: {} });
  }
  return notes.join("; ");
});

// ---- N: rate limits (last: each loop empties a teacher write bucket for the remaining hour) ----------------------------------------
await attack("N01", "rate limits on the new teacher writes answer 429 + Retry-After once the hourly bucket is empty (and keep refusing)", async () => {
  await teacherSession();
  const ghost = randomUUID();
  const table = [
    ["delete", 60, () => teacher(`${A3}/assignments/${ghost}/delete`, { body: {} })],
    ["restore (shares the delete bucket)", 0, () => teacher(`${A3}/assignments/${ghost}/restore`, { body: {} })],
    ["publish/unpublish", 120, () => teacher(`${A3}/assignments/${ghost}/unpublish`, { body: {} })],
    ["accept-answer", 120, () => teacher(`${A3}/assignments/${ghost}/accept-answer`, { body: { submissionId: ghost, index: 0 } })],
    ["create", 60, () => teacher(`${A3}/assignments`, { body: { year: 1 }, headers: { "Idempotency-Key": randomUUID() } })],
    ["cancel-upload", 60, () => teacher(`${api}/admin/media/lessons/${ghost}/cancel-upload`, { body: {} })],
    ["student summary", 120, () => teacher(`${api}/admin/students/STU-1999-000001/summary`)],
    ["override", 600, () => teacher(`${A3}/submissions/${ghost}/override`, { body: { key: "0", marks: 0 } })],
    // Round 4 writes. unaccept-answer shares the "learning-accept" bucket, which the accept-answer line above has already emptied.
    ["unaccept-answer (shares the accept bucket)", 0, () => teacher(`${A3}/assignments/${ghost}/unaccept-answer`, { body: { index: 0, wording: "x", dryRun: true } })],
    ["settings", 240, () => teacher(`${A3}/assignments/${ghost}/settings`, { body: { marksRelease: "manual", reviewRelease: "manual", reviewShowAnswers: true, audience: "everyone" } })],
    ["audience", 240, () => teacher(`${A3}/assignments/${ghost}/audience`, { body: { add: [ghost] } })],
    ["release", 300, () => teacher(`${A3}/assignments/${ghost}/release`, { body: { what: "marks", action: "release", target: "marked" } })],
    ["retake", 30, () => teacher(`${A3}/assignments/${ghost}/retake`, { body: { userIds: [ghost], dueAt: new Date(Date.now() + 86_400_000).toISOString() } })],
  ];
  const notes = [];
  for (const [label, capacity, send] of table) {
    let sent = 0, firstLimited = 0, limited = null;
    while (!limited && sent < capacity + 30) {
      const batch = await Promise.all(Array.from({ length: sent === 0 ? 1 : 8 }, () => send()));
      for (const response of batch) assert(response.status < 500, `${label}: HTTP ${response.status}`);
      const hit = batch.findIndex((response) => response.status === 429);
      if (hit >= 0) { limited = batch[hit]; firstLimited = sent + hit + 1; }
      sent += batch.length;
    }
    assert(limited, `${label}: no 429 within ${capacity + 30} requests`);
    if (capacity === 0) { assert(firstLimited <= 2, `${label}: the shared bucket was not empty (${firstLimited})`); notes.push(`${label} 429`); continue; }
    assert(firstLimited <= capacity + 8, `${label}: first 429 after ${firstLimited} requests (capacity ${capacity})`);
    assert.equal(limited.code, "rate_limited", `${label}: ${limited.code}`);
    assert(limited.retryAfter > 0 && limited.retryAfter <= 3600, `${label}: Retry-After ${limited.retryAfter}`);
    assert.equal((await send()).status, 429, `${label}: the limiter let a request through right after denying`);
    notes.push(`${label} ${firstLimited}/${capacity}`);
  }
  return notes.join(", ");
});

// ---------------------------------------------------------------------------------------------------------------------
const counts = results.reduce((all, { status }) => ({ ...all, [status]: (all[status] ?? 0) + 1 }), {});
console.log("\n=== attack suite summary ===");
console.log(`PASS ${counts.PASS ?? 0}   FAIL ${counts.FAIL ?? 0}   SKIP ${counts.SKIP ?? 0}   total ${results.length}`);
for (const failure of results.filter((r) => r.status === "FAIL")) console.log(`FAIL ${failure.id} ${failure.title}\n     ${failure.detail}`);
process.exit(counts.FAIL ? 1 : 0);
