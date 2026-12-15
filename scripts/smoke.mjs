import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { parseEnv } from "node:util";
import { deflateSync, inflateSync } from "node:zlib";

const settings = parseEnv(readFileSync(process.env.ZIAD_SMOKE_ENV ?? new URL("../.env", import.meta.url), "utf8"));
const base = new URL(`http://localhost:${settings.ZIAD_PORT ?? "8088"}`);
const mailpit = new URL(`http://localhost:${settings.ZIAD_MAIL_PORT ?? "8025"}`);
const browserPackage = process.env.ZIAD_PLAYWRIGHT_ENTRY;

function client() {
  const cookies = new Map();
  const request = async (path, { body, raw = false, method = body === undefined ? "GET" : "POST", headers = {} } = {}) => {
    const response = await fetch(new URL(path, base), {
      method,
      redirect: "manual",
      headers: {
        Origin: base.origin,
        ...(cookies.size ? { Cookie: Array.from(cookies.values()).join("; ") } : {}),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...headers,
      },
      body: raw || body === undefined ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    for (const cookie of response.headers.getSetCookie()) {
      const value = cookie.split(";", 1)[0];
      const name = value.slice(0, value.indexOf("="));
      if (!value.endsWith("=")) cookies.set(name, value);
      else cookies.delete(name);
    }
    return response;
  };
  request.browserCookies = () => Array.from(cookies, ([name, field]) => ({
    name, value: field.slice(name.length + 1), url: base.origin,
  }));
  return request;
}

async function json(response, label, expected = [200]) {
  assert(expected.includes(response.status), `${label}: HTTP ${response.status}, expected ${expected.join("/")}`);
  return response.json();
}

/** Waits out a 429 (AUTH_SLOW_DOWN, OTP_SEND_LIMIT, rate_limited): the limiter is working as designed, so the suite honours Retry-After. */
async function honourRetryAfter(response, limit = 130) {
  const seconds = Number(response.headers.get("retry-after") ?? response.headers.get("x-retry-after")) || 10;
  assert(seconds > 0 && seconds <= limit, `The limiter asks for a bounded wait (got ${seconds} s)`);
  await delay(seconds * 1000 + 400);
}

async function signIn(request, credentials) {
  let response = await request("/api/auth/sign-in/email", { body: credentials });
  for (let attempt = 0; response.status === 429 && attempt < 4; attempt += 1) {
    await honourRetryAfter(response);
    response = await request("/api/auth/sign-in/email", { body: credentials });
  }
  return response;
}

function totp(uri) {
  const secret = new URL(uri).searchParams.get("secret");
  assert(secret, "Missing secret in the local TOTP setup response");
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const encoded = secret.replace(/=+$/, "").toUpperCase();
  let bits = "";
  for (const char of encoded) {
    const index = alphabet.indexOf(char);
    assert(index >= 0, "Malformed local TOTP seed");
    bits += index.toString(2).padStart(5, "0");
  }
  const key = Buffer.from((bits.match(/.{8}/g) ?? []).map((byte) => parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
  const hmac = createHmac("sha1", key).update(counter).digest();
  return String((hmac.readUInt32BE(hmac.at(-1) & 15) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

async function findOtp(email) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const listing = await fetch(new URL("/api/v1/messages", mailpit), { signal: AbortSignal.timeout(5000) });
    const { messages } = await json(listing, "Mailpit listing");
    const match = (messages ?? []).find((message) => message.To.some((address) => address.Address === email));
    if (match) {
      const message = await json(await fetch(new URL(`/api/v1/message/${match.ID}`, mailpit)), "Mailpit verification message");
      const otp = message.Text?.match(/Verification code:\s*(\d{6})\b/)?.[1];
      assert(otp, "Verification message has no six-digit code");
      return otp;
    }
    await delay(500);
  }
  throw new Error("Student verification email did not arrive in Mailpit");
}

function receiptFixture(pageWidth = 100) {
  let document = "%PDF-1.4\n";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageWidth} 100] /Resources << >> >>`,
  ];
  const offsets = objects.map((object, index) => {
    const offset = document.length;
    document += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return `${String(offset).padStart(10, "0")} 00000 n \n`;
  });
  const crossReference = document.length;
  document += `xref\n0 4\n0000000000 65535 f \n${offsets.join("")}trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n${crossReference}\n%%EOF\n`;
  return Buffer.from(document, "ascii");
}

/** Receipts are re-saved by the server, so tests compare structure (valid PDF, page width), never the uploaded bytes. */
function assertPdf(buffer, label, width) {
  assert(buffer.subarray(0, 5).toString("latin1") === "%PDF-", `${label}: not a PDF`);
  assert(buffer.toString("latin1", Math.max(0, buffer.length - 32)).includes("%%EOF"), `${label}: PDF has no end marker`);
  if (width !== undefined) {
    assert.equal(Number(/\/MediaBox\s*\[\s*0\s+0\s+(\d+(?:\.\d+)?)/.exec(buffer.toString("latin1"))?.[1]), width, `${label}: unexpected page width`);
  }
}

/** Every path at which `value` holds one of the forbidden keys (answer keys must never reach a student). */
function keysFound(value, forbidden, path = "$") {
  if (Array.isArray(value)) return value.flatMap((entry, index) => keysFound(entry, forbidden, `${path}[${index}]`));
  if (value && typeof value === "object") {
    return Object.entries(value).flatMap(([name, entry]) =>
      [...(forbidden.has(name) ? [`${path}.${name}`] : []), ...keysFound(entry, forbidden, `${path}.${name}`)]);
  }
  return [];
}

async function launchSmokeBrowser() {
  const { pathToFileURL } = await import("node:url");
  const { chromium } = await import(pathToFileURL(browserPackage));
  return chromium.launch({ executablePath: process.env.ZIAD_CHROME_PATH || undefined, headless: true });
}

const auth = "/api/auth";
const api = "/api/v1";
const guest = client();
const student = client();
const teacher = client();
const email = `smoke-${randomUUID().slice(0, 12)}@ziad.test`;
const password = randomBytes(16).toString("hex");

await json(await guest(`${api}/health`), "API health");
const publishedAtStart = (await json(await guest(`${api}/cms`), "Public website content")).published;
assert.equal((await guest(`${api}/admin/cms`)).status, 401, "Anonymous visitors cannot read drafts");
assert.equal((await guest(`${api}/learning`)).status, 401, "Anonymous visitors cannot read the learning workspace");
for (const path of ["/en", "/ar"]) {
  const response = await guest(path);
  assert.equal(response.status, 200, `Public page ${path}`);
  const html = await response.text();
  assert.match(html, new RegExp(`lang=["']${path.slice(1)}`));
  if (path === "/ar") assert.match(html, /dir=["']rtl/);
}
const coursesResponse = await json(await guest(`${api}/courses`), "Public courses");
const courses = Array.isArray(coursesResponse) ? coursesResponse : coursesResponse.courses;
assert.equal(courses.length, 3, "All three academic years have a catalog entry");
assert(courses.every(({ hasVideo }) => hasVideo), "All three academic years have a playable fixture");
const courseId = courses[0].id;
assert.equal(courses[0].hasVideo, true, "First academic year has the published lesson");

const registration = await json(await student(`${auth}/sign-up/email`, { body: { name: "Smoke Student", email, password } }), "Registration");
assert(registration.user?.id, "Registration persists a user record");
const noSession = await student(`${auth}/sign-in/email`, { body: { email, password } });
assert.equal(noSession.status, 403, "Unverified student cannot sign in");
const otp = await findOtp(email);
await json(await student(`${auth}/email-otp/verify-email`, { body: { email, otp } }), "Email verification");
await json(await student(`${auth}/sign-in/email`, { body: { email, password } }), "Student sign-in");
assert.equal((await student(`${auth}/update-user`, { body: { name: "Renamed Student" } })).status, 403, "Students cannot rename themselves");
assert.equal((await student(`${auth}/update-user`, { body: { image: "https://example.invalid/x.png" } })).status, 403, "Students cannot set a profile image");
const enrollment = await json(await student(`${api}/profile`, { body: { courseId } }), "Select academic year", [200, 201]);
assert.match(enrollment.user.publicId, /^STU-\d{4}-\d{6,}$/);
const before = await student(`${api}/playback/lease`, { body: {} });
assert.equal(before.status, 403, "Student has no paid access before approval");
assert.equal((await student(`${api}/learning`)).status, 403, "Student has no paid learning workspace before approval");

const key = randomUUID();
const otherKey = randomUUID();
const body = { method: "instapay", reference: "Synthetic smoke payment" };
const [a, b] = await Promise.all([
  student(`${api}/claims`, { body, headers: { "Idempotency-Key": key } }),
  student(`${api}/claims`, { body, headers: { "Idempotency-Key": otherKey } }),
]);
assert.equal([a.status, b.status].filter((status) => status === 429).length, 1, "Exactly one parallel claim must be cooled down");
const throttled = await json(a.status === 429 ? a : b, "Account-wide payment cooldown", [429]);
const wait = Date.parse(throttled.nextEligibleAt) - Date.now();
assert(wait > 72 * 60 * 60 * 1000 - 10_000 && wait <= 72 * 60 * 60 * 1000, "Cooldown reports 72 hours");
const acceptedKey = a.status === 429 ? otherKey : key;
const created = await json(a.status === 429 ? b : a, "Payment submission", [200, 201]);
const claimId = created.claim?.id ?? created.id;
assert(claimId, "Missing persisted claim ID");
const replay = await json(await student(`${api}/claims`, { body, headers: { "Idempotency-Key": acceptedKey } }), "Idempotent payment replay", [200, 201]);
assert.equal(replay.claim?.id ?? replay.id, claimId, "Matching replay resolves to the same claim");
const conflict = await student(`${api}/claims`, {
  body: { ...body, reference: "Different synthetic payment data" },
  headers: { "Idempotency-Key": acceptedKey },
});
assert.equal(conflict.status, 409, "Changed payload with the same request key conflicts");

const receiptPath = `${api}/claims/${claimId}/receipt`;
const adminReceiptPath = `${api}/admin/claims/${claimId}/receipt`;
const receipt = receiptFixture();
const uploadReceipt = (request, contents = receipt, headers = {}) => request(receiptPath, {
  method: "PUT", raw: true, body: contents, headers: { "Content-Type": "application/pdf", ...headers },
});
assert.equal((await student(receiptPath)).status, 404, "Claim without a receipt has no download");
assert.equal((await uploadReceipt(guest)).status, 401, "Guest cannot attach a receipt");
assert.equal((await uploadReceipt(student, receipt, { Origin: "https://untrusted.invalid" })).status, 403, "Receipt uploads require a trusted origin");
assert.equal((await uploadReceipt(student, Buffer.from("Untrusted file"))).status, 422, "File signature must match the content type");
assert.equal((await uploadReceipt(student, Buffer.alloc(4 * 1024 * 1024 + 1))).status, 413, "Receipt body limit is enforced");
const attached = await uploadReceipt(student);
assert([200, 201, 204].includes(attached.status), `Attach synthetic receipt: HTTP ${attached.status}`);
const sameReceipt = await uploadReceipt(student);
assert([200, 204].includes(sameReceipt.status), `Identical receipt upload is idempotent: HTTP ${sameReceipt.status}`);
assert.equal((await uploadReceipt(student, receiptFixture(101))).status, 409, "A saved receipt cannot silently be replaced");
const ownerReceipt = await student(receiptPath);
assert.equal(ownerReceipt.status, 200, "Claim owner can download the receipt");
assert.match(ownerReceipt.headers.get("content-type"), /^application\/pdf\b/);
assert.match(ownerReceipt.headers.get("content-disposition"), /^attachment\b/i);
assert.match(ownerReceipt.headers.get("cache-control"), /no-store/i);
assert.equal(ownerReceipt.headers.get("x-content-type-options"), "nosniff");
const ownerReceiptBytes = Buffer.from(await ownerReceipt.arrayBuffer());
assertPdf(ownerReceiptBytes, "Owner receipt download", 100);
assert(!ownerReceiptBytes.equals(receipt), "The stored receipt is re-saved by the server, not the raw upload");
assert.equal((await guest(receiptPath)).status, 401, "Guest cannot download a private receipt");

const manualStudent = client();
const manualName = "Walk-in Smoke Student";
const manualEmail = `walk-in-${randomUUID().slice(0, 12)}@ziad.test`;
await json(await manualStudent(`${auth}/sign-up/email`, { body: { name: manualName, email: manualEmail, password } }), "Walk-in student registration");
await json(await manualStudent(`${auth}/email-otp/verify-email`, { body: { email: manualEmail, otp: await findOtp(manualEmail) } }), "Walk-in student verification");
await json(await manualStudent(`${auth}/sign-in/email`, { body: { email: manualEmail, password } }), "Walk-in student sign-in");
const manualCourse = courses[1];
const manualEnrollment = await json(await manualStudent(`${api}/profile`, { body: { courseId: manualCourse.id } }), "Select second academic year");
const manualId = manualEnrollment.user.publicId;
assert.match(manualId, /^STU-\d{4}-\d{6,}$/);
assert([403, 404].includes((await manualStudent(receiptPath)).status), "Another student cannot read a receipt");
assert([403, 404].includes((await uploadReceipt(manualStudent)).status), "Another student cannot replace a receipt");
assert.equal((await manualStudent(adminReceiptPath)).status, 403, "Student cannot use the teacher receipt route");

const admin = { email: settings.ADMIN_EMAIL, password: settings.ADMIN_PASSWORD };
const adminLogin = await json(await signIn(teacher, admin), "Teacher password sign-in");
if (adminLogin.twoFactorRedirect) {
  const seedUri = process.env.ZIAD_SMOKE_TOTP_URI;
  assert(seedUri, "Teacher already enrolled. Use a fresh isolated smoke project or supply the synthetic test authenticator URI");
  await json(await teacher(`${auth}/two-factor/verify-totp`, { body: { code: totp(seedUri) } }), "Teacher TOTP");
} else {
  const beforeTotp = await teacher(`${api}/admin/claims`);
  assert.equal(beforeTotp.status, 403, "Teacher requires TOTP");
  assert.equal((await teacher(`${api}/admin/cms`)).status, 403, "Website editor requires TOTP");
  assert.equal((await teacher(`${api}/admin/students?q=Smoke`)).status, 403, "Student access directory requires TOTP");
  assert.equal((await teacher(adminReceiptPath)).status, 403, "Teacher receipt access requires TOTP");
  assert.equal((await teacher(`${api}/admin/payments/students?publicId=${encodeURIComponent(manualId)}`)).status, 403,
    "Student ID lookup requires TOTP");
  const setup = await json(await teacher(`${auth}/two-factor/enable`, { body: { password: admin.password } }), "Enable teacher TOTP");
  const uri = setup.totpURI;
  assert(uri, "Missing TOTP setup URI");
  await json(await teacher(`${auth}/two-factor/verify-totp`, { body: { code: totp(uri) } }), "Verify teacher TOTP setup");
  if (process.env.ZIAD_SMOKE_TOTP_FILE) {
    const { writeFileSync } = await import("node:fs");
    writeFileSync(process.env.ZIAD_SMOKE_TOTP_FILE, uri, { flag: "wx", mode: 0o600 });
  }
}

// The first teacher sign-in from this browser is a new device: the teacher gets an alert email through the outbox.
{
  let alert;
  for (let attempt = 0; attempt < 30 && !alert; attempt += 1) {
    const { messages } = await json(await fetch(new URL("/api/v1/messages", mailpit)), "Mailpit listing");
    alert = (messages ?? []).find((message) => message.To.some((to) => to.Address === admin.email) && message.Subject.startsWith("New teacher sign-in from a new device"));
    if (!alert) await delay(500);
  }
  assert(alert, "The teacher is told about a sign-in from a new device");
}
{
  const { messages } = await json(await fetch(new URL("/api/v1/messages", mailpit)), "Mailpit listing");
  assert(!(messages ?? []).some((message) => message.Subject.startsWith("Security alert: repeated failed teacher sign-ins")), "No failed-sign-in alert without failures");
}

const queueClaim = (await json(await teacher(`${api}/admin/claims`), "Teacher review queue")).claims.find((claim) => claim.id === claimId);
assert.equal(queueClaim.hasReceipt, true);
assert.equal(queueClaim.receipt, undefined, "Receipt bytes are absent from claim JSON");
const teacherReceipt = await teacher(adminReceiptPath);
assert.equal(teacherReceipt.status, 200, "Teacher with TOTP can download the receipt");
assert.deepEqual(Buffer.from(await teacherReceipt.arrayBuffer()), ownerReceiptBytes, "The teacher receives the very file the student can download");

const decisionPath = `${api}/admin/claims/${claimId}/decision`;
const clarificationPath = `${api}/claims/${claimId}/clarification`;
const clarificationNote = "Please confirm the date of this transfer.";
const requested = (await json(await teacher(decisionPath, { body: { action: "clarify", note: clarificationNote } }), "Teacher requests clarification")).claim;
assert.equal(requested.status, "clarification_requested");
assert.match(requested.clarificationId, /^[a-f0-9-]{36}$/i);
const studentClaim = (await json(await student(`${api}/claims`), "Student sees the request")).claims.find((claim) => claim.id === claimId);
assert.equal(studentClaim.note, clarificationNote);
assert.equal(studentClaim.clarificationId, requested.clarificationId);
assert.equal(studentClaim.hasReceipt, true);
assert.equal(studentClaim.nextEligibleAt, created.claim.nextEligibleAt);
const responseBody = { requestId: requested.clarificationId, message: "This synthetic transfer was made today." };
assert([403, 404].includes((await manualStudent(clarificationPath, { body: responseBody })).status), "Only the claim owner can respond");
assert.equal((await student(clarificationPath, { body: { ...responseBody, requestId: randomUUID() } })).status, 409,
  "A stale clarification identifier cannot close the current request");
const responded = (await json(await student(clarificationPath, { body: responseBody }), "Student answers clarification")).claim;
assert.equal(responded.status, "pending", "A clarification reply puts the claim back into review");
assert.equal(responded.response, responseBody.message);
assert.equal(responded.nextEligibleAt, studentClaim.nextEligibleAt, "Reply does not reset the payment cooldown");
const replayResponse = (await json(await student(clarificationPath, { body: responseBody }), "Replay clarification reply")).claim;
assert.equal(replayResponse.response, responseBody.message);
assert.equal((await student(`${api}/claims`, { body, headers: { "Idempotency-Key": randomUUID() } })).status, 429,
  "Responding does not unlock a fresh claim");

const inPersonPath = `${api}/admin/payments/in-person`;
const lookupPath = `${api}/admin/payments/students?publicId=${encodeURIComponent(manualId)}`;
const found = (await json(await teacher(lookupPath), "Teacher finds walk-in student by ID")).student;
assert.equal(found.name, manualName);
assert.equal(found.courseId, manualCourse.id);
assert.equal(found.priceMinor, manualCourse.priceMinor);
assert.equal(found.expiresAt, null);
assert.equal((await manualStudent(lookupPath)).status, 403, "Student cannot search other student records");
const blockedManual = await teacher(inPersonPath, {
  body: { publicId: enrollment.user.publicId, courseId }, headers: { "Idempotency-Key": randomUUID() },
});
assert.equal(blockedManual.status, 409, "An unresolved report must be decided before a manual payment can be recorded");
const manualBody = {
  publicId: manualId, courseId: manualCourse.id, expectedPriceMinor: manualCourse.priceMinor,
  reference: "Synthetic walk-in payment", note: "Private cash desk note",
};
const stalePrice = await json(await teacher(inPersonPath, {
  body: { ...manualBody, expectedPriceMinor: manualCourse.priceMinor + 1 }, headers: { "Idempotency-Key": randomUUID() },
}), "A stale walk-in quote is rejected", [409]);
assert.equal(stalePrice.error.code, "payment_price_changed");
let manualKey = randomUUID();
const confirmManual = (request, value = manualBody) => request(inPersonPath, { body: value, headers: { "Idempotency-Key": manualKey } });
assert.equal((await confirmManual(manualStudent)).status, 403, "Students cannot confirm their own in-person payment");
const manualStarted = Date.now();
let browserPayment;
if (browserPackage) {
  const browser = await launchSmokeBrowser();
  try {
    const teacherContext = await browser.newContext({ locale: "en" });
    await teacherContext.addCookies(teacher.browserCookies());
    const queue = await teacherContext.newPage();
    await queue.goto(new URL("/en/teacher", base).href);
    const claimRow = queue.locator("li").filter({ has: queue.getByText("Smoke Student", { exact: true }) });
    const receiptHref = await claimRow.getByRole("link", { name: "View receipt" }).getAttribute("href");
    assert.equal(receiptHref, adminReceiptPath);
    const download = await queue.request.get(new URL(receiptHref, base).href);
    assert.equal(download.status(), 200);
    assert.deepEqual(await download.body(), ownerReceiptBytes);
    const followUp = "Please also confirm the payment method.";
    await claimRow.getByRole("combobox").selectOption("clarify");
    await claimRow.getByLabel("Message to student", { exact: true }).fill(followUp);
    const followUpResponse = queue.waitForResponse((response) => new URL(response.url()).pathname === decisionPath);
    await claimRow.getByRole("button", { name: "Save decision", exact: true }).click();
    assert.equal((await followUpResponse).status(), 200);

    const studentContext = await browser.newContext({ locale: "en" });
    await studentContext.addCookies(student.browserCookies());
    const page = await studentContext.newPage();
    // Payment status, the receipt and the clarification reply live on /learn/account (docs/student-area-ia.md).
    await page.goto(new URL("/en/learn/account", base).href);
    await page.getByRole("region", { name: "Payment status" }).waitFor();
    await page.getByText(followUp, { exact: true }).waitFor();
    assert.equal(await page.getByRole("link", { name: "View receipt" }).getAttribute("href"), receiptPath);
    const studentReply = "The synthetic payment used InstaPay.";
    await page.getByLabel("Your response", { exact: true }).fill(studentReply);
    const replyResponse = page.waitForResponse((response) => new URL(response.url()).pathname === clarificationPath);
    await page.getByRole("button", { name: "Send response", exact: true }).click();
    const reply = await replyResponse;
    assert.equal(reply.status(), 200);
    assert.equal((await reply.json()).claim.response, studentReply);

    await queue.getByLabel("Student ID", { exact: true }).fill(manualId);
    await queue.getByRole("button", { name: "Find student", exact: true }).click();
    await queue.getByText(manualName, { exact: true }).waitFor();
    const manualForm = queue.locator("form").filter({ has: queue.getByRole("button", { name: "Confirm in-person payment", exact: true }) });
    await manualForm.getByLabel("Transaction reference (optional)", { exact: true }).fill(manualBody.reference);
    await manualForm.getByLabel("Internal note (optional)", { exact: true }).fill(manualBody.note);
    // Confirmation is an in-page <dialog> (confirm-dialog.tsx), not a native window.confirm.
    const nativeDialogs = [];
    queue.on("dialog", (dialog) => { nativeDialogs.push(dialog.message()); void dialog.dismiss(); });
    const manualResponse = queue.waitForResponse((response) => new URL(response.url()).pathname === inPersonPath);
    await manualForm.getByRole("button", { name: "Confirm in-person payment", exact: true }).click();
    const manualDialog = queue.getByRole("dialog");
    await manualDialog.getByRole("heading", { name: "Confirm in-person payment", exact: true }).waitFor();
    assert.match(await manualDialog.innerText(), new RegExp(manualName));
    await manualDialog.getByRole("button", { name: "Record payment and grant access", exact: true }).click();
    const confirmed = await manualResponse;
    assert.deepEqual(nativeDialogs, [], "No native browser dialog is used for confirmations");
    assert.equal(confirmed.status(), 201);
    manualKey = await confirmed.request().headerValue("idempotency-key");
    assert.match(manualKey, /^[a-f0-9-]{36}$/i, "Teacher form supplies an idempotency key");
    assert.deepEqual(confirmed.request().postDataJSON(), manualBody);
    browserPayment = await confirmed.json();
    console.log("PASS Chromium billing receipt, two-way clarification and teacher confirmation of a walk-in payment");
  } finally {
    await browser.close();
  }
}
const [manualA, manualB] = await Promise.all([confirmManual(teacher), confirmManual(teacher)]);
assert.deepEqual([manualA.status, manualB.status].sort(), browserPayment ? [200, 200] : [200, 201],
  "Two identical confirmations credit the walk-in only once");
const manualPayment = await json(manualA, "Confirm in-person payment", [200, 201]);
const manualReplay = await json(manualB, "Replay in-person confirmation", [200, 201]);
assert.equal(manualPayment.claim.status, "approved");
assert.equal(manualPayment.claim.method, "in_person");
assert.equal(manualPayment.claim.priceMinor, manualCourse.priceMinor);
assert.equal(manualReplay.claim.id, manualPayment.claim.id);
assert.equal(manualReplay.expiresAt, manualPayment.expiresAt);
if (browserPayment) assert.equal(browserPayment.claim.id, manualPayment.claim.id);
const elapsed = 720 * 60 * 60 * 1000;
const manualExpiry = Date.parse(manualPayment.expiresAt);
assert(manualExpiry >= manualStarted + elapsed - 5000 && manualExpiry <= Date.now() + elapsed + 5000, "Manual payment grants exactly 720 elapsed hours");
assert.equal((await confirmManual(teacher, { ...manualBody, reference: "Changed reference" })).status, 409, "A changed manual request cannot reuse its key");
const ownWalkInClaims = (await json(await manualStudent(`${api}/claims`), "Walk-in student payment history")).claims;
assert.equal(ownWalkInClaims.length, 1);
assert.equal(ownWalkInClaims[0].id, manualPayment.claim.id);
assert(!JSON.stringify(ownWalkInClaims).includes(manualBody.note), "The cash desk note stays private");
assert.equal((await manualStudent(`${api}/learning`)).status, 200, "Manual approval opens paid learning");
console.log("PASS private receipts, teacher clarification, idempotent walk-in payment and independent second-year access");

const startedApproval = Date.now();
const decision = await json(await teacher(decisionPath, { body: { action: "approve" } }), "Teacher approval");
const expires = Date.parse(decision.expiresAt);
assert(expires >= startedApproval + elapsed - 5000 && expires <= Date.now() + elapsed + 5000, "New access grants 720 elapsed hours");
const repeatApproval = await json(await teacher(decisionPath, { body: { action: "approve" } }), "Repeated teacher approval");
assert.equal(repeatApproval.expiresAt, decision.expiresAt, "Repeated approval preserves the original expiry");

// Yearly plan, claim editing, receipt replacement and rejection reasons. These use their own students, so the
// original claim, the 72 hour cooldown and the walk-in student above are unaffected. Two more approvals are
// recorded (the yearly claim and the yearly walk-in), which scripts/start-local.mjs counts after the restart.
// Every smoke account signs up from the same loopback address, so the auth limiter can ask for a pause.
// Honour its Retry-After instead of failing: the limiter is working as designed.
const patient = async (send) => {
  for (let attempt = 0; ; attempt += 1) {
    const response = await send();
    if (response.status !== 429 || attempt >= 4) return response;
    await honourRetryAfter(response);
  }
};
// Every smoke account comes from one address, so the per-IP caps (10 code emails per 15 minutes, sign-in slow-down) would
// stall a suite that signs up a dozen students. Between steps the harness clears only the per-IP counters through the
// database; per-recipient and per-account limits stay live. Without database access the suite waits Retry-After instead.
const composeBase = process.env.ZIAD_SMOKE_COMPOSE ? JSON.parse(process.env.ZIAD_SMOKE_COMPOSE) : null;
const composeEnv = { ...process.env };
for (const name of ["ZIAD_PORT", "ZIAD_MAIL_PORT", "POSTGRES_PASSWORD", "BETTER_AUTH_SECRET", "ADMIN_EMAIL", "ADMIN_PASSWORD",
  "S3_ENDPOINT", "S3_REGION", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY", "S3_PRIVATE_BUCKET", "DEMO_MEDIA_PREFIX", "DB_APP_PASSWORD", "DB_WORKER_PASSWORD"]) delete composeEnv[name];
const sql = composeBase ? (query) => {
  const result = spawnSync(composeBase[0], [...composeBase.slice(1), "exec", "-T", "db", "psql", "-U", "ziad", "-d", "ziad", "-Atc", query],
    { encoding: "utf8", env: composeEnv });
  assert.equal(result.status, 0, `psql failed: ${result.stderr}`);
  return result.stdout.trim();
} : null;
const freeIpLimits = () => { sql?.("DELETE FROM auth_event WHERE kind='otp_send_ip'; DELETE FROM auth_throttle WHERE key LIKE 'i:%'"); };
const enroll = async (name, course) => {
  freeIpLimits();
  const request = client();
  const address = `${name.toLowerCase().replace(/\W+/g, "-")}-${randomUUID().slice(0, 8)}@ziad.test`;
  await json(await patient(() => request(`${auth}/sign-up/email`, { body: { name, email: address, password } })), `${name} registration`);
  const otp = await findOtp(address);
  await json(await patient(() => request(`${auth}/email-otp/verify-email`, { body: { email: address, otp } })), `${name} verification`);
  await json(await signIn(request, { email: address, password }), `${name} sign-in`);
  const { user } = await json(await request(`${api}/profile`, { body: { courseId: course.id } }), `${name} selects a year`);
  return { request, publicId: user.publicId, name, email: address };
};
const yearHours = 8760 * 60 * 60 * 1000;
const withinHours = (expiresAt, started, hours = yearHours) => {
  const expiry = Date.parse(expiresAt);
  return expiry >= started + hours - 5000 && expiry <= Date.now() + hours + 5000;
};
const yearlyPrice = courses[0].yearlyPriceMinor;
assert(Number.isInteger(yearlyPrice) && yearlyPrice > 0 && yearlyPrice !== courses[0].priceMinor, "The first year has its own yearly price");
const planStudent = await enroll("Plan Student", courses[0]);
const rejectedStudent = await enroll("Rejected Student", courses[0]);
const claimsPath = `${api}/claims`;
const yearlyBody = { method: "vodafone_cash", reference: "Synthetic yearly payment", plan: "yearly", expectedPriceMinor: yearlyPrice };
const stalePlan = await json(await planStudent.request(claimsPath, {
  body: { ...yearlyBody, expectedPriceMinor: yearlyPrice + 1 }, headers: { "Idempotency-Key": randomUUID() },
}), "A stale yearly quote is rejected", [409]);
assert.equal(stalePlan.error.code, "payment_price_changed");
assert.equal((await json(await planStudent.request(claimsPath), "No claim after a stale quote")).claims.length, 0, "A stale quote creates nothing and starts no cooldown");
const yearlyKey = randomUUID();
const yearlyCreated = await json(await planStudent.request(claimsPath, { body: yearlyBody, headers: { "Idempotency-Key": yearlyKey } }), "Yearly claim", [201]);
const yearlyClaim = yearlyCreated.claim;
assert.equal(yearlyClaim.plan, "yearly");
assert.equal(yearlyClaim.priceMinor, yearlyPrice, "A yearly claim snapshots the yearly price");
assert.equal(yearlyClaim.editedAt, null);
const yearlyReplay = await json(await planStudent.request(claimsPath, { body: yearlyBody, headers: { "Idempotency-Key": yearlyKey } }), "Identical yearly replay", [200]);
assert.equal(yearlyReplay.claim.id, yearlyClaim.id);
const planSwap = await json(await planStudent.request(claimsPath, {
  body: { method: yearlyBody.method, reference: yearlyBody.reference, plan: "monthly" }, headers: { "Idempotency-Key": yearlyKey },
}), "Replay with another plan", [409]);
assert.equal(planSwap.error.code, "idempotency_conflict", "The same request key cannot switch plan");

const yearlyReceiptPath = `${api}/claims/${yearlyClaim.id}/receipt`;
const yearlyAdminReceipt = `${api}/admin/claims/${yearlyClaim.id}/receipt`;
const firstReceipt = receiptFixture(100);
const secondReceipt = receiptFixture(130);
const thirdReceipt = receiptFixture(160);
const putReceipt = (request, contents, query = "") => request(`${yearlyReceiptPath}${query}`, {
  method: "PUT", raw: true, body: contents, headers: { "Content-Type": "application/pdf" },
});
const bytes = async (response) => Buffer.from(await response.arrayBuffer());
assert([200, 201].includes((await putReceipt(planStudent.request, firstReceipt)).status), "Attach the first yearly receipt");
const refused = await json(await putReceipt(planStudent.request, secondReceipt), "A different file without replace", [409]);
assert.equal(refused.error.code, "receipt_already_attached");
assertPdf(await bytes(await teacher(yearlyAdminReceipt)), "The refused upload leaves the first receipt", 100);
assert([403, 404].includes((await putReceipt(manualStudent, secondReceipt, "?replace=1")).status), "Another student cannot replace the receipt");
assert([403, 404].includes((await manualStudent(`${api}/claims/${yearlyClaim.id}`, { method: "PATCH", body: { reference: "Hijacked" } })).status),
  "Another student cannot edit the claim");
assert.equal((await guest(`${api}/claims/${yearlyClaim.id}`, { method: "PATCH", body: { reference: "Anonymous" } })).status, 401);
assertPdf(await bytes(await teacher(yearlyAdminReceipt)), "Rejected edits leave the receipt alone", 100);
const swapped = await putReceipt(planStudent.request, secondReceipt, "?replace=1");
assert.equal(swapped.status, 200);
assert.equal((await swapped.json()).replaced, true);
assertPdf(await bytes(await teacher(yearlyAdminReceipt)), "The teacher downloads the new receipt", 130);
assertPdf(await bytes(await planStudent.request(yearlyReceiptPath)), "The student downloads the new receipt", 130);
const sameSwap = await putReceipt(planStudent.request, secondReceipt, "?replace=1");
assert.equal(sameSwap.status, 200);
assert.equal((await sameSwap.json()).replaced, undefined, "Replacing with identical bytes changes nothing");

const claimUrl = `${api}/claims/${yearlyClaim.id}`;
const editReference = (reference) => planStudent.request(claimUrl, { method: "PATCH", body: { reference } });
assert.equal((await planStudent.request(claimUrl, { method: "PATCH", body: { reference: "x", status: "approved" } })).status, 422,
  "Only the reference can be edited");
const edited = (await json(await editReference("Corrected synthetic reference"), "Edit a pending reference")).claim;
assert.equal(edited.reference, "Corrected synthetic reference");
assert(Date.parse(edited.editedAt) > Date.parse(yearlyClaim.createdAt), "The edit is timestamped");
const teacherSees = (await json(await teacher(`${api}/admin/claims`), "Teacher list after an edit")).claims.find((claim) => claim.id === yearlyClaim.id);
assert.equal(teacherSees.reference, "Corrected synthetic reference");
assert(teacherSees.editedAt, "The teacher sees that the student edited the claim");
assert.equal(teacherSees.hasReceipt, true);
assert.equal(teacherSees.receiptType, "application/pdf");
assert.equal((await editReference("Corrected synthetic reference")).status, 200, "Saving the same reference is harmless");

// Teacher decisions go through the in-page dialog when a browser is available, otherwise through the API.
let decisionPage;
let decisionBrowser;
const decisionPathFor = (claim) => `${api}/admin/claims/${claim.id}/decision`;
const natives = [];
if (browserPackage) {
  decisionBrowser = await launchSmokeBrowser();
  const decisionContext = await decisionBrowser.newContext({ locale: "en" });
  await decisionContext.addCookies(teacher.browserCookies());
  decisionPage = await decisionContext.newPage();
  decisionPage.on("dialog", (dialog) => { natives.push(dialog.message()); void dialog.dismiss(); });
}
async function decideAs(claim, studentName, action, note) {
  if (!decisionPage) return json(await teacher(decisionPathFor(claim), { body: { action, note } }), `Teacher ${action}`);
  await decisionPage.goto(new URL("/en/teacher", base).href);
  const row = decisionPage.locator("li").filter({ has: decisionPage.getByText(studentName, { exact: true }) });
  await row.getByRole("combobox").selectOption(action);
  await row.getByRole("button", { name: "Save decision", exact: true }).click();
  const dialog = decisionPage.getByRole("dialog");
  const saved = decisionPage.waitForResponse((response) => new URL(response.url()).pathname === decisionPathFor(claim) && response.request().method() === "POST");
  if (action === "approve") {
    await dialog.getByRole("heading", { name: "Approve this payment?", exact: true }).waitFor();
    assert.match(await dialog.innerText(), /Yearly · 365 days/, "The dialog states the plan being approved");
    await dialog.getByRole("button", { name: "Approve and grant access", exact: true }).click();
  } else {
    await dialog.getByRole("heading", { name: "Reject this payment?", exact: true }).waitFor();
    await dialog.getByLabel("Reason shown to the student (optional)", { exact: true }).fill(note);
    await dialog.getByRole("button", { name: "Reject payment", exact: true }).click();
  }
  const response = await saved;
  assert.equal(response.status(), 200);
  return response.json();
}

const approvalStarted = Date.now();
const yearlyDecision = await decideAs(yearlyClaim, planStudent.name, "approve");
assert.equal(yearlyDecision.claim.status, "approved");
assert(withinHours(yearlyDecision.expiresAt, approvalStarted), "A yearly approval grants exactly 8760 elapsed hours");
const planProfile = (await json(await planStudent.request(`${api}/me`), "Yearly student profile")).user;
assert.equal(planProfile.access, "active");
assert.equal(planProfile.expiresAt, yearlyDecision.expiresAt);
assert.equal((await planStudent.request(`${api}/learning`)).status, 200, "A yearly approval opens paid learning");
const approvedView = (await json(await planStudent.request(claimsPath), "Approved yearly claim")).claims[0];
assert.equal(approvedView.accessEndsAt, yearlyDecision.expiresAt);
assert.equal(approvedView.rejectionReason, null);
const tooLate = await editReference("Too late");
assert.equal(tooLate.status, 409, "A decided claim cannot be edited");
assert.equal((await tooLate.json()).error.code, "claim_already_decided");
const lateSwap = await json(await putReceipt(planStudent.request, thirdReceipt, "?replace=1"), "Replace a decided claim's receipt", [409]);
assert.equal(lateSwap.error.code, "claim_already_decided");
assertPdf(await bytes(await teacher(yearlyAdminReceipt)), "A decided claim keeps its receipt", 130);
assert.equal((await json(await teacher(decisionPathFor(yearlyClaim), { body: { action: "reject" } }), "Reject an approved claim", [409])).error.code, "claim_already_decided");

const rejectionNote = "The receipt is unreadable. Please send a clear photo.";
const declined = (await json(await rejectedStudent.request(claimsPath, {
  body: { method: "instapay", reference: "Blurry transfer" }, headers: { "Idempotency-Key": randomUUID() },
}), "Claim that will be rejected", [201])).claim;
assert.equal(declined.plan, "monthly", "The plan defaults to monthly");
const rejection = await decideAs(declined, rejectedStudent.name, "reject", rejectionNote);
assert.equal(rejection.claim.status, "rejected");
assert.equal(rejection.expiresAt, null);
const rejectedView = (await json(await rejectedStudent.request(claimsPath), "Student sees the rejection")).claims.find((claim) => claim.id === declined.id);
assert.equal(rejectedView.status, "rejected");
assert.equal(rejectedView.rejectionReason, rejectionNote, "The student sees the teacher's reason");
assert.equal(rejectedView.accessEndsAt, null);
assert.equal((await rejectedStudent.request(`${api}/learning`)).status, 403, "A rejection grants nothing");
assert.equal((await rejectedStudent.request(`${api}/claims/${declined.id}`, { method: "PATCH", body: { reference: "Retry" } })).status, 409, "A rejected claim cannot be edited");
assert.equal((await json(await teacher(decisionPathFor(declined), { body: { action: "approve" } }), "Approve a rejected claim", [409])).error.code, "claim_already_decided");
if (decisionBrowser) {
  assert.deepEqual(natives, [], "Teacher decisions use the in-page dialog, never a native one");
  await decisionBrowser.close();
}

const yearlyWalkIn = {
  publicId: rejectedStudent.publicId, courseId: courses[0].id, plan: "yearly", expectedPriceMinor: yearlyPrice,
  reference: "Synthetic yearly walk-in", note: "Private yearly desk note",
};
const walkInKey = randomUUID();
const walkInCall = (value, key = walkInKey) => teacher(inPersonPath, { body: value, headers: { "Idempotency-Key": key } });
assert.equal((await json(await walkInCall({ ...yearlyWalkIn, expectedPriceMinor: yearlyPrice + 1 }, randomUUID()), "Stale yearly walk-in quote", [409])).error.code,
  "payment_price_changed");
assert.equal((await json(await walkInCall({ ...yearlyWalkIn, expectedPriceMinor: courses[0].priceMinor }, randomUUID()), "Monthly price on a yearly walk-in", [409])).error.code,
  "payment_price_changed", "The expected price is checked against the chosen plan");
const walkInStarted = Date.now();
const yearlyWalkInResult = await json(await walkInCall(yearlyWalkIn), "Yearly in-person payment", [201]);
assert.equal(yearlyWalkInResult.claim.plan, "yearly");
assert.equal(yearlyWalkInResult.claim.method, "in_person");
assert.equal(yearlyWalkInResult.claim.priceMinor, yearlyPrice);
assert.equal(yearlyWalkInResult.claim.status, "approved");
assert(withinHours(yearlyWalkInResult.expiresAt, walkInStarted), "A yearly walk-in payment grants 8760 elapsed hours");
const walkInAgain = await json(await walkInCall(yearlyWalkIn), "Replay yearly walk-in", [200]);
assert.equal(walkInAgain.expiresAt, yearlyWalkInResult.expiresAt, "A replay does not extend access again");
assert.equal((await walkInCall({ publicId: yearlyWalkIn.publicId, courseId: yearlyWalkIn.courseId, plan: "monthly", reference: yearlyWalkIn.reference, note: yearlyWalkIn.note })).status, 409,
  "A walk-in key cannot switch plan");
assert.equal((await rejectedStudent.request(`${api}/learning`)).status, 200, "The walk-in opens learning after an earlier rejection");
assert(!JSON.stringify((await json(await rejectedStudent.request(claimsPath), "Walk-in student history")).claims).includes(yearlyWalkIn.note));
console.log("PASS yearly plan: 8760 h approval and walk-in, stale quote, plan-swap conflict, claim edit, receipt replacement, decided-claim locks and rejection reason");

const cmsPath = `${api}/admin/cms`;
const cms = await json(await teacher(cmsPath), "Load website editor");
const revised = structuredClone(cms.published.content);
revised.homepage.headline = { en: "Open the English studio", ar: "افتح استوديو الإنجليزية" };
revised.courses[0].priceMinor += 500;
const saveDraft = (content, expectedVersion) => teacher(`${cmsPath}/draft`, { method: "PUT", body: { content, expectedVersion } });
const savedDraft = await json(await saveDraft(revised, cms.version), "Save bilingual draft");
assert.equal(savedDraft.draft.content.homepage.headline.en, revised.homepage.headline.en);
assert.equal((await saveDraft(revised, cms.version)).status, 409, "A stale editor cannot overwrite the latest draft");
const stillLive = (await json(await guest(`${api}/cms`), "Public content before publication")).published;
assert.equal(stillLive.id, publishedAtStart.id, "A saved draft stays private");
const translated = await json(await teacher(`${cmsPath}/publish`, { body: { expectedVersion: savedDraft.version } }), "Publish bilingual draft");
assert.equal(translated.draft, null);
assert.equal((await json(await guest(`${api}/courses`), "Published price")).courses[0].priceMinor, revised.courses[0].priceMinor);
const previousClaim = (await json(await student(`${api}/claims`), "Existing claim after price update")).claims.find((claim) => claim.id === claimId);
assert.equal(previousClaim.priceMinor, courses[0].priceMinor, "Publication preserves the original claim amount");
for (const locale of ["en", "ar"]) {
  const response = await guest(`/${locale}`);
  assert.equal(response.status, 200, "Public page remains available");
  const heading = (await response.text()).match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/)?.[1]
    .replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim();
  assert.equal(heading, revised.homepage.headline[locale], "Published copy renders immediately without rebuilding");
}
const restored = await json(await teacher(`${cmsPath}/rollback`, {
  body: { expectedVersion: translated.version, revisionId: publishedAtStart.id },
}), "Restore published revision");
assert.equal(restored.published.restoredFromId, publishedAtStart.id);
assert.equal((await json(await guest(`${api}/courses`), "Restored price")).courses[0].priceMinor, courses[0].priceMinor);
console.log("PASS private bilingual CMS draft, concurrency, live publication, claim snapshot and rollback");

const learningPath = `${api}/learning`;
const teachingPath = `${api}/admin/learning`;
const bilingual = (en, ar) => ({ en, ar });
const notice = (await json(await teacher(`${teachingPath}/announcements`, { body: {
  year: 1, title: bilingual("First lesson opens today", "الدرس الأول يبدأ اليوم"),
  body: bilingual("Bring a notebook.", "أحضر دفتراً."), pinned: true,
} }), "Create announcement", [200, 201])).announcement;
assert(!notice.publishedAt, "Announcement initially remains a draft");
const assignment = (await json(await teacher(`${teachingPath}/assignments`, { body: {
  year: 1, kind: "quiz", title: bilingual("Studio vocabulary", "مفردات الاستوديو"),
  instructions: bilingual("Choose the correct word.", "اختر الكلمة الصحيحة."),
  dueAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
  marksRelease: "now", // round 4: new assessments are held by default; this block checks the results themselves
  questions: [
    { kind: "choice", prompt: bilingual("Select the noun.", "اختر الاسم."), options: [bilingual("Book", "كتاب"), bilingual("Read", "اقرأ")], correctOption: 0 },
    { kind: "text", prompt: bilingual("Write a sentence.", "اكتب جملة.") },
  ],
} }), "Create first-year quiz", [200, 201])).assignment;
const draftsHidden = await json(await student(learningPath), "Student learning before teacher publishes");
assert(!draftsHidden.announcements.some((entry) => entry.id === notice.id));
assert(!draftsHidden.assignments.some((entry) => entry.id === assignment.id));
await json(await teacher(`${teachingPath}/announcements/${notice.id}/publish`, { body: {} }), "Publish announcement");
await json(await teacher(`${teachingPath}/assignments/${assignment.id}/publish`, { body: {} }), "Publish quiz");
await json(await teacher(`${teachingPath}/announcements`, { body: {
  year: 2, title: bilingual("Another year", "سنة أخرى"),
  body: bilingual("This appears for second year only.", "هذا للصف الثاني فقط."), publish: true,
} }), "Create other-year announcement", [200, 201]);
const accessible = await json(await student(learningPath), "Enrolled student's learning workspace");
assert(accessible.announcements.some((entry) => entry.id === notice.id));
assert(!accessible.announcements.some((entry) => entry.year === 2));
assert.equal(accessible.assignments.find((entry) => entry.id === assignment.id)?.questions[0].correctOption, undefined, "Correct answers stay private");
const answer = { answers: [0, "The book is on my desk."] };
const submission = (await json(await student(`${learningPath}/assignments/${assignment.id}/submit`, { body: answer }),
  "Submit quiz", [200, 201])).submission;
assert.equal(submission.autoScore, 100);
assert.equal(submission.score, null, "Written question awaits teacher grading");
const attempts = await json(await teacher(`${teachingPath}/assignments/${assignment.id}/submissions`), "Teacher sees quiz submissions");
assert(attempts.submissions.some((entry) => entry.id === submission.id));
await json(await teacher(`${teachingPath}/submissions/${submission.id}/grade`, { body: { score: 94, feedback: "Good use of the target word." } }), "Grade quiz");
const graded = (await json(await student(learningPath), "Student sees final grade")).submissions.find((entry) => entry.id === submission.id);
assert.equal(graded.score, 94);
assert.equal(graded.feedback, "Good use of the target word.");
const ticket = (await json(await student(`${learningPath}/tickets`, { body: { subject: "Lesson help", body: "How do I revise this word?" } }),
  "Create support ticket", [200, 201])).ticket;
await json(await teacher(`${teachingPath}/tickets/${ticket.id}/messages`, { body: { body: "Use it in two new sentences." } }), "Teacher replies to ticket");
const thread = (await json(await student(`${learningPath}/tickets/${ticket.id}`), "Student sees the private reply")).ticket;
assert.equal(thread.messages.at(-1).body, "Use it in two new sentences.");
assert.equal((await guest(`${learningPath}/tickets/${ticket.id}`)).status, 401, "Guest cannot access the private support thread");
console.log("PASS year-scoped announcements, quiz submission, grading and private support");

// Exam builder: every question type, the server-side timer, answer-key privacy, exact auto-marking and marks-based grading.
const paper = () => [
  { kind: "mcq", section: "grammar", prompt: "She ____ to school every day.", options: ["go", "goes", "going"], correct: 1, marks: 1 },
  { kind: "complete", prompt: "Mona ____ English every day.", accepted: ["studies", "zz-accept-alt"], marks: 1 },
  { kind: "find_mistake", prompt: "He go to school early.", accepted: [{ wrong: "go", correction: "goes" }], marks: 2 },
  { kind: "punctuation", prompt: "where are you going", correct: "Where are you going?", marks: 1 },
  { kind: "translation", direction: "en-ar", source: "The book is on the desk.", model: "MODEL-TRANSLATION-KEY-7731", marks: 2 },
  { kind: "writing", writingKind: "paragraph", prompt: "Write about your day.", minWords: 5, maxWords: 80, marks: 5 },
  {
    kind: "reading", passage: "Mona studies English every day. She reads a story each night.",
    items: [
      { kind: "mcq", prompt: "When does Mona read?", options: ["Every night", "Never"], correct: 0, marks: 1 },
      { kind: "short", prompt: "What does she read?", model: "MODEL-SHORT-KEY-5512", marks: 2 },
    ],
  },
];
const paperKinds = ["mcq", "complete", "find_mistake", "punctuation", "translation", "writing", "reading"];
const makeAssessment = async (title, extra, questions = paper()) => (await json(await teacher(`${teachingPath}/assignments`, { body: {
  year: 1, kind: "exam", title: bilingual(title, title), instructions: bilingual("Answer every question.", "أجب عن كل الأسئلة."),
  questions, publish: true, marksRelease: "now", ...extra, // round 4: results held by default; the round 4 block below covers the held default
} }), `Create ${title}`, [201])).assignment;
const secrets = new Set(["correct", "correctOption", "accepted", "model", "correctAnswer"]);
const leakedText = (value) => /zz-accept-alt|MODEL-TRANSLATION|MODEL-SHORT/.test(JSON.stringify(value));
const startPath = (item) => `${learningPath}/assignments/${item.id}/start`;
const submitPath = (item) => `${learningPath}/assignments/${item.id}/submit`;
assert.equal((await student(`${teachingPath}/assignments`, { body: { year: 1 } })).status, 403, "Students cannot create assessments");

const timed = await makeAssessment("Timed grammar exam", { durationMinutes: 30 });
assert.equal(timed.durationMinutes, 30);
assert.deepEqual(timed.questions.map(({ kind }) => kind), paperKinds, "Every question type is stored");
const untimed = await makeAssessment("Untimed marking practice", { kind: "quiz" });
const guarded = await makeAssessment("Timed single question", { durationMinutes: 30 }, [paper()[0]]);
// The countdown test: a 1 minute exam whose due date falls 20 s from now. Submitting after due date + 30 s grace must fail.
const lastMoment = Date.now() + 20_000;
const expiring = await makeAssessment("Expiring exam", { durationMinutes: 1, dueAt: new Date(lastMoment).toISOString() }, [paper()[0]]);

const beforeStart = await json(await student(learningPath), "Learning payload before Start");
const hiddenPaper = beforeStart.assignments.find((entry) => entry.id === timed.id);
assert.equal(hiddenPaper.questionsHidden, true, "A timed paper stays sealed until Start");
assert.deepEqual(hiddenPaper.questions, []);
assert.equal(hiddenPaper.questionCount, 7);
assert.equal(hiddenPaper.totalMarks, 15);
assert.equal(hiddenPaper.durationMinutes, 30);
assert.equal(hiddenPaper.attempt, null);
assert.equal(beforeStart.assignments.find((entry) => entry.id === untimed.id).questionsHidden, false, "An untimed paper is open");
assert.deepEqual(keysFound(beforeStart.assignments, secrets), [], "No answer keys before Start");

assert.equal((await student(submitPath(guarded), { body: { answers: [1] } })).status, 409);
assert.equal((await (await student(submitPath(guarded), { body: { answers: [1] } })).json()).error.code, "attempt_not_started",
  "A timed assessment cannot be submitted without pressing Start");
const started = await json(await student(startPath(timed), { body: {} }), "Start the timed exam");
assert.equal(started.assignment.questionsHidden, false);
assert.deepEqual(started.assignment.questions.map(({ kind }) => kind), paperKinds, "Start releases the question paper");
assert.equal(started.assignment.questions[6].items.length, 2);
const startedAgain = await json(await student(startPath(timed), { body: {} }), "Start the timed exam again");
assert.equal(startedAgain.assignment.attempt.startedAt, started.assignment.attempt.startedAt, "Start is idempotent");
assert.equal(Date.parse(started.assignment.attempt.deadlineAt) - Date.parse(started.assignment.attempt.startedAt), 30 * 60_000,
  "The deadline is start plus the duration");
await json(await student(startPath(expiring), { body: {} }), "Start the expiring exam");
const afterStart = await json(await student(learningPath), "Learning payload after Start");
assert.deepEqual(keysFound(afterStart.assignments, secrets), [], "No answer keys in the student payload, recursively");
assert.deepEqual(keysFound(started, secrets), [], "No answer keys in the Start response");
assert(!leakedText(afterStart.assignments) && !leakedText(started), "No accepted or model answer text reaches the student");
assert.equal(afterStart.assignments.find((entry) => entry.id === timed.id).attempt.startedAt, started.assignment.attempt.startedAt);

const goodAnswers = [1, "STUDIES", { wrong: "go", correction: "goes" }, "Where are you going?", "الكتاب على المكتب.",
  "I wake up early. I study English. Then I go to school.", [0, "She reads a story."]];
const wrongAnswers = [0, "study", { wrong: "early", correction: "earlier" }, "where are you going", "x", "y", [1, "z"]];
assert.equal((await student(submitPath(untimed), { body: { answers: [...wrongAnswers.slice(0, 6), [1]] } })).status, 422,
  "A reading passage needs an answer for each item");
assert.equal((await (await student(submitPath(untimed), { body: { answers: ["0", ...wrongAnswers.slice(1)] } })).json()).error.code, "learning_answer_type");
const pasted = [0, 0, 3, 0, 0, 7, 0];
const examSheet = (await json(await student(submitPath(timed), { body: { answers: goodAnswers, pasteAttempts: pasted } }), "Submit the timed exam")).submission;
assert.equal(examSheet.autoMarks, 6, "Correct objective answers earn exactly the objective marks");
assert.equal(examSheet.autoMax, 6);
assert.equal(examSheet.totalMarks, 15);
assert.equal(examSheet.autoScore, 100);
assert.equal(examSheet.score, null, "Written parts wait for the teacher");
assert.equal(examSheet.earnedMarks, null);
assert.deepEqual(examSheet.autoDetail, [1, 1, 2, 1, null, null, [1, null]]);
assert.equal(examSheet.pasteAttempts, undefined, "Round 4: paste counts are an integrity signal, they reach the teacher only (checked below)");
assert.equal((await json(await student(submitPath(timed), { body: { answers: goodAnswers, pasteAttempts: pasted } }), "Identical resubmission")).submission.id, examSheet.id);
assert.equal((await student(submitPath(timed), { body: { answers: wrongAnswers } })).status, 409, "A submission cannot be changed");

const missed = (await json(await student(submitPath(untimed), { body: { answers: wrongAnswers } }), "Submit wrong answers")).submission;
assert.equal(missed.autoMarks, 0, "Wrong objective answers score zero");
assert.equal(missed.autoMax, 6);
assert.equal(missed.autoScore, 0);
assert.deepEqual(missed.autoDetail, [0, 0, 0, 0, null, null, [0, null]]);
assert.equal(missed.pasteAttempts, undefined, "Round 4: the student reply carries no integrity signals");
assert.deepEqual((await json(await teacher(`${teachingPath}/assignments/${untimed.id}/submissions`), "Teacher sees the untimed sheets")).submissions.find((entry) => entry.id === missed.id).pasteAttempts, [0, 0, 0, 0, 0, 0, 0], "No paste attempts are recorded as zero");

const seen = (await json(await teacher(`${teachingPath}/assignments/${timed.id}/submissions`), "Teacher sees the exam sheets")).submissions.find((entry) => entry.id === examSheet.id);
assert.deepEqual(seen.pasteAttempts, pasted, "Blocked paste attempts reach the teacher");
assert.deepEqual(seen.answers, goodAnswers);
assert(seen.startedAt, "The teacher sees when the student started");
const markUrl = `${teachingPath}/submissions/${examSheet.id}/grade`;
const mark = (marks, feedback = "Marked.") => teacher(markUrl, { body: { marks, feedback } });
for (const bad of [{ 0: 1 }, { 9: 1 }, { 4: 2.5 }, { "6.1": 2.5 }, { "6.0": 1 }]) {
  const refusal = await mark(bad);
  assert.equal(refusal.status, 422, `Marks ${JSON.stringify(bad)} are refused`);
  assert.equal((await refusal.json()).error.code, "learning_marks_invalid");
}
assert.equal((await mark({ abc: 1 })).status, 422, "A malformed mark key is refused");
assert.equal((await mark({ 4: 1.3 })).status, 422, "Marks go in half-mark steps");
assert.equal((await student(markUrl, { body: { marks: { 4: 1 }, feedback: "Self-graded" } })).status, 403, "Students cannot grade");
const marked = (await json(await mark({ 4: 1.5, 5: 4, "6.1": 1 }, "Good paragraph."), "Teacher marks the written parts")).submission;
assert.equal(marked.earnedMarks, 12.5, "Earned marks are auto marks plus manual marks");
assert.equal(marked.score, 83, "The score is earned over total, rounded");
assert.deepEqual(marked.manualMarks, { 4: 1.5, 5: 4, "6.1": 1 });
const finalPaper = (await json(await student(learningPath), "Student sees marks")).submissions.find((entry) => entry.id === examSheet.id);
assert.equal(finalPaper.earnedMarks, 12.5);
assert.equal(finalPaper.score, 83);
assert.equal(finalPaper.feedback, "Good paragraph.");
console.log("PASS exam builder: every question type, sealed timed paper, idempotent Start, no answer keys, exact auto marks, paste counts and marks-based grading");

// ---- Round 3 -------------------------------------------------------------------------------------------------------
// Rewrite and novel questions, dotted/underscore gaps, per-part teacher overrides, accept-for-everyone, soft delete and
// restore, publish/unpublish and create idempotency, then the student summary the teacher reads.
const round3 = {};
{
  const A3 = teachingPath, L3 = learningPath;
  const grantYear1 = async (person) => json(await teacher(`${api}/admin/payments/in-person`, { body: {
    publicId: person.publicId, courseId: courses[0].id, expectedPriceMinor: courses[0].priceMinor, reference: "round 3 smoke",
  }, headers: { "Idempotency-Key": randomUUID() } }), `Grant ${person.name}`, [200, 201]);
  const s1 = await enroll("Round Three One", courses[0]), s2 = await enroll("Round Three Two", courses[0]), s3 = await enroll("Round Three Three", courses[0]);
  for (const person of [s1, s2, s3]) await grantYear1(person);
  const head = { year: 1, kind: "quiz", marksRelease: "now", title: bilingual("Round 3 unit test", "اختبار الجولة الثالثة"), instructions: bilingual("Answer all.", "أجب عن الكل.") };
  const questions = [
    { kind: "complete", prompt: "She ...... to school every day.", accepted: ["goes"], marks: 1 },
    { kind: "rewrite", prompt: "It is a pity that he didn't come.", word: "regret", accepted: ["I regret that he didn't come"], marks: 2 },
    { kind: "novel", prompt: "Why does the hero leave the village?", novel: "The Pearl", model: "KEYPOINTS-R3-POVERTY-GREED", minWords: 5, marks: 3 },
    { kind: "mcq", prompt: "Pick one", options: ["a", "b", "c"], correct: 1, marks: 1 },
    { kind: "punctuation", prompt: "where is tom", correct: "Where is Tom?", marks: 1 },
    { kind: "reading", passage: "Tom has a dog.", items: [{ kind: "mcq", prompt: "Has Tom a dog?", options: ["yes", "no"], correct: 0, marks: 1 }, { kind: "short", prompt: "Name?", marks: 1 }] },
  ];
  const create = (body, key = randomUUID()) => teacher(`${A3}/assignments`, { body, headers: { "Idempotency-Key": key } });

  // Gap markers (decision 6): 4+ dots, the ellipsis character and 2+ underscores are accepted; 3 dots, no gap and two gaps are not.
  for (const [prompt, status] of [["She ...... to school", 201], ["She … to school", 201], ["She ____ to school", 201],
    ["She ... to school", 422], ["She to school", 422], ["She ...... to ...... school", 422]]) {
    const attempt = await create({ ...head, questions: [{ kind: "complete", prompt, accepted: ["goes"] }], publish: false });
    assert.equal(attempt.status, status, `gap marker '${prompt}' answered ${attempt.status}`);
    if (status === 201) await json(await teacher(`${A3}/assignments/${(await attempt.json()).assignment.id}/delete`, { body: {} }), "Remove the gap probe");
  }

  // Creation is idempotent: a replay returns the same row, parallel retries create one.
  const key = randomUUID();
  const first = await create({ ...head, questions, publish: true }, key);
  assert.equal(first.status, 201);
  const created = (await first.json()).assignment;
  const replay = await create({ ...head, questions, publish: true }, key);
  assert.equal(replay.status, 200, "An Idempotency-Key replay answers 200");
  const replayed = await replay.json();
  assert.equal(replayed.assignment.id, created.id); assert.equal(replayed.replayed, true);
  const racing = await Promise.all([1, 2, 3].map(() => create({ ...head, title: bilingual("Round 3 race", "سباق"), questions, publish: false }, "round3-race-key-1234")));
  const raceIds = new Set((await Promise.all(racing.map((reply) => reply.json()))).map((body) => body.assignment.id));
  assert.equal(raceIds.size, 1, "Three parallel creates with one key make one assessment");
  await json(await teacher(`${A3}/assignments/${[...raceIds][0]}/delete`, { body: {} }), "Remove the race probe");
  assert.equal((await create({ ...head, questions, publish: false }, "x")).status, 422, "A malformed Idempotency-Key is refused");
  const id = created.id;
  assert.deepEqual(created.questions.map(({ kind }) => kind), ["complete", "rewrite", "novel", "mcq", "punctuation", "reading"], "The new kinds are stored");

  // A student never receives keys, models, accepted answers or override history.
  const view = (await json(await s1.request(L3), "Student view")).assignments.find((item) => item.id === id);
  const raw = JSON.stringify(view);
  for (const forbidden of ['"accepted"', '"model"', '"correct"', '"overrides"', "KEYPOINTS-R3", "I regret that"]) assert(!raw.includes(forbidden), `The student payload leaks ${forbidden}`);
  assert.equal(view.questions[1].word, "regret"); assert.equal(view.questions[2].novel, "The Pearl");

  // Auto-marking: dotted gap, rewrite (curly quote, case, final stop, given word required), mcq, punctuation.
  const answers = (...parts) => ({ answers: parts });
  const sub1 = (await json(await s1.request(`${L3}/assignments/${id}/submit`, { body: answers("Goes", "I REGRET that he didn’t come.", "He is poor and wants wealth for his family.", 1, "Where is Tom?", [0, "Tom"]) } ), "First submission", [200, 201])).submission;
  const sub2 = (await json(await s2.request(`${L3}/assignments/${id}/submit`, { body: answers("walks", "I regret that he didn't come", "Because of greed.", 0, "where is Tom?", [0, "Tom"]) } ), "Second submission", [200, 201])).submission;
  const sub3 = (await json(await s3.request(`${L3}/assignments/${id}/submit`, { body: answers("  Walks ", "He regrets not coming.", "He wants to travel.", 2, "Where is Tom?", [1, "x"]) } ), "Third submission", [200, 201])).submission;
  assert.deepEqual(sub1.autoDetail.slice(0, 5), [1, 2, null, 1, 1], "Dots gap, rewrite, mcq and punctuation are auto-marked; the novel waits");
  assert.equal(sub2.autoDetail[0], 0); assert.equal(sub2.autoDetail[1], 2);
  assert.equal(sub3.autoDetail[1], 0, "A rewrite without the given word earns nothing");
  assert(!JSON.stringify(sub1).includes("overrides"), "The student's own submission shape carries no override history");
  const wordless = (await json(await create({ ...head, title: bilingual("Round 3 word rule", "قاعدة الكلمة"), questions: [{ kind: "rewrite", prompt: "He left.", word: "go", accepted: ["He went to go"] }], publish: true }), "Word rule quiz", [201])).assignment;
  const bypass = (await json(await s1.request(`${L3}/assignments/${wordless.id}/submit`, { body: answers("He went to goes") }), "Word rule submission", [200, 201])).submission;
  assert.equal(bypass.autoDetail[0], 0, "The given word must appear as a whole word");

  // Teacher override per part, validation, totals, history.
  const teacherRows = async () => (await json(await teacher(`${A3}/assignments/${id}/submissions`), "Teacher submissions")).submissions;
  const row3 = (await teacherRows()).find((item) => item.id === sub3.id);
  assert(Array.isArray(row3.rawAutoDetail)); assert.deepEqual(row3.overrides, {});
  const override = (submissionId, body, request = teacher) => request(`${A3}/submissions/${submissionId}/override`, { body });
  let changed = await json(await override(sub3.id, { key: "3", marks: 1 }), "Override the mcq part");
  assert.equal(changed.submission.autoDetail[3], 1); assert.equal(changed.submission.overrides["3"], 1);
  assert.equal(changed.submission.overrideLog.length, 1);
  assert.equal(changed.submission.overrideLog[0].from, 0); assert.equal(changed.submission.overrideLog[0].to, 1);
  assert(changed.submission.overrideLog[0].by, "The override records who made it");
  const seen3 = (await json(await s3.request(L3), "Student sees the override")).submissions.find((item) => item.id === sub3.id);
  assert.equal(seen3.autoDetail[3], 1, "The student sees the overridden mark"); assert.equal(seen3.overrides, undefined); assert.equal(seen3.rawAutoDetail, undefined);
  changed = await json(await override(sub3.id, { key: "5.0", marks: 1 }), "Override a reading item");
  assert.equal(changed.submission.autoDetail[5][0], 1);
  for (const bad of [{ key: "5.1", marks: 1 }, { key: "9", marks: 1 }, { key: "2", marks: 1 }, { key: "3", marks: 1.5 }, { key: "3", marks: 0.25 },
    { key: "x", marks: 1 }, { key: "0", marks: -1 }, { key: "0", marks: 99 }]) {
    const refused = await override(sub3.id, bad);
    assert([400, 422].includes(refused.status), `Override ${JSON.stringify(bad)} answered ${refused.status}`);
  }
  assert.equal((await override(sub3.id, { key: "3", marks: 1 }, s3.request)).status, 403, "A student cannot override marks");
  const graded3 = (await json(await teacher(`${A3}/submissions/${sub3.id}/grade`, { body: { marks: { 2: 2, "5.1": 1 }, feedback: "ok" } }), "Hand-mark the novel part")).submission;
  assert.equal(graded3.earnedMarks, 6); assert.equal(graded3.score, 60);
  assert.deepEqual(graded3.overrides, { 3: 1, "5.0": 1 }, "Hand-marking keeps the overrides");
  const lowered = await json(await override(sub3.id, { key: "3", marks: 0 }), "Override again");
  assert.equal(lowered.submission.earnedMarks, 5); assert.equal(lowered.submission.score, 50);
  assert.equal(lowered.submission.overrideLog.filter((entry) => entry.key === "3").length, 2, "History keeps old -> new for every change");
  const cleared = await json(await override(sub3.id, { key: "3", marks: null }), "Clear an override");
  assert.equal(cleared.submission.autoDetail[3], 0); assert.equal(cleared.submission.earnedMarks, 5);
  // The student sees each hand-marked part's marks (the novel answer and the reading short answer) after grading.
  const gradedView = (await json(await s3.request(L3), "Student result after grading")).submissions.find((item) => item.id === sub3.id);
  assert.equal(gradedView.manualMarks["2"], 2, "The student can read the marks for the novel part"); assert.equal(gradedView.manualMarks["5.1"], 1);
  await json(await teacher(`${A3}/submissions/${sub1.id}/grade`, { body: { marks: { 2: 3, "5.1": 1 }, feedback: "great" } }), "Hand-mark the first student");

  // Accept for everyone: the wording joins the accepted list and every submission is re-marked; overrides and hand marks survive.
  const before = await teacherRows();
  const b2 = before.find((item) => item.id === sub2.id), b3 = before.find((item) => item.id === sub3.id);
  assert.equal(b2.autoDetail[0], 0);
  const accepted = await json(await teacher(`${A3}/assignments/${id}/accept-answer`, { body: { submissionId: sub2.id, index: 0 } }), "Accept for everyone");
  assert.equal(accepted.changed, 2, "Both students who wrote the same wording were re-marked");
  const a3 = accepted.submissions.find((item) => item.id === sub3.id);
  assert.equal(accepted.submissions.find((item) => item.id === sub2.id).autoDetail[0], 1); assert.equal(a3.autoDetail[0], 1);
  assert.equal(a3.earnedMarks, b3.earnedMarks + 1);
  assert.deepEqual(a3.manualMarks, b3.manualMarks); assert.deepEqual(a3.overrides, b3.overrides);
  assert(accepted.assignment.questions[0].accepted.includes("walks"));
  assert.equal((await teacher(`${A3}/assignments/${id}/accept-answer`, { body: { submissionId: sub2.id, index: 0 } })).status, 409, "Accepting the same answer twice conflicts");
  assert.equal((await teacher(`${A3}/assignments/${id}/accept-answer`, { body: { submissionId: sub2.id, index: 3 } })).status, 422, "An mcq cannot be accepted for everyone");
  assert.equal((await s2.request(`${A3}/assignments/${id}/accept-answer`, { body: { submissionId: sub2.id, index: 0 } })).status, 403);
  const punctuation = (await json(await create({ ...head, title: bilingual("Round 3 accept", "قبول"), questions: [
    { kind: "punctuation", prompt: "where is tom", correct: "Where is Tom?" }, { kind: "rewrite", prompt: "He left.", word: "departed", accepted: ["He departed"] }], publish: true }), "Accept probe", [201])).assignment;
  const probe = (await json(await s1.request(`${L3}/assignments/${punctuation.id}/submit`, { body: answers("Where is Tom ?", "he DEPARTED early.") }), "Accept probe submission", [200, 201])).submission;
  assert.equal(probe.autoDetail[0], 0);
  assert.equal((await json(await teacher(`${A3}/assignments/${punctuation.id}/accept-answer`, { body: { submissionId: probe.id, index: 0 } }), "Accept punctuation")).changed, 1);
  assert.equal((await json(await teacher(`${A3}/assignments/${punctuation.id}/accept-answer`, { body: { submissionId: probe.id, index: 1 } }), "Accept rewrite")).submissions[0].score, 100);

  // Soft delete -> students lose it at once -> restore -> works again; submissions are kept.
  const temp = (await json(await create({ ...head, title: bilingual("Round 3 temporary", "مؤقت"), questions: [{ kind: "mcq", prompt: "q", options: ["a", "b"], correct: 0 }], publish: true }), "Temporary quiz", [201])).assignment;
  assert((await json(await s1.request(L3), "Before delete")).assignments.some((item) => item.id === temp.id));
  const deleted = (await json(await teacher(`${A3}/assignments/${temp.id}/delete`, { body: {} }), "Delete a published assessment")).assignment;
  assert(deleted.deletedAt && deleted.purgeAt, "The deleted assessment shows when it will be purged");
  assert(!(await json(await s1.request(L3), "After delete")).assignments.some((item) => item.id === temp.id), "Students stop seeing it at once");
  assert.equal((await s1.request(`${L3}/assignments/${temp.id}/start`, { body: {} })).status, 404);
  assert.equal((await s1.request(`${L3}/assignments/${temp.id}/submit`, { body: { answers: [0] } })).status, 404);
  assert((await json(await teacher(A3), "Teacher list")).assignments.find((item) => item.id === temp.id)?.deletedAt, "The teacher still lists it, marked deleted");
  assert.equal((await teacher(`${A3}/assignments/${temp.id}/publish`, { body: {} })).status, 404, "A deleted assessment cannot be edited");
  assert.equal((await json(await teacher(`${A3}/assignments/${temp.id}/restore`, { body: {} }), "Restore")).assignment.deletedAt, null);
  await json(await s1.request(`${L3}/assignments/${temp.id}/submit`, { body: { answers: [0] } }), "Submit after restore", [200, 201]);
  await json(await teacher(`${A3}/assignments/${temp.id}/delete`, { body: {} }), "Delete after a submission exists");
  if (sql) assert.equal(sql(`SELECT count(*) FROM learning_submission WHERE assignment_id='${temp.id}'`), "1", "Deleting keeps the submissions");

  // Publish confirmation flow: publish, undo, republish; undo is refused once a student has started.
  const undoable = (await json(await create({ ...head, title: bilingual("Round 3 undo", "تراجع"), questions: [{ kind: "mcq", prompt: "q", options: ["a", "b"], correct: 0 }], publish: false }), "Undoable quiz", [201])).assignment;
  assert(!(await json(await s1.request(L3), "Draft")).assignments.some((item) => item.id === undoable.id));
  await json(await teacher(`${A3}/assignments/${undoable.id}/publish`, { body: {} }), "Publish");
  assert((await json(await s1.request(L3), "Published")).assignments.some((item) => item.id === undoable.id));
  assert.equal((await json(await teacher(`${A3}/assignments/${undoable.id}/unpublish`, { body: {} }), "Undo publish")).assignment.publishedAt, null);
  assert(!(await json(await s1.request(L3), "Unpublished")).assignments.some((item) => item.id === undoable.id), "Students lose it again");
  await json(await teacher(`${A3}/assignments/${undoable.id}/publish`, { body: {} }), "Republish");
  await json(await s2.request(`${L3}/assignments/${undoable.id}/start`, { body: {} }), "A student starts it", [200, 201]);
  const stuck = await teacher(`${A3}/assignments/${undoable.id}/unpublish`, { body: {} });
  assert.equal(stuck.status, 409); assert.equal((await stuck.json()).error.code, "assignment_has_activity");
  assert.equal((await s1.request(`${A3}/assignments/${undoable.id}/unpublish`, { body: {} })).status, 403);
  Object.assign(round3, { s1, s2, s3, assignmentId: id, sub1, sub3 });
  console.log("PASS round 3 assessments: rewrite + novel + dotted gaps, idempotent create, overrides with history, accept-for-everyone, student sees hand-marked parts, soft delete/restore, publish undo until first activity");
}

// Round 3 summary: the teacher's detailed view of one student (decision 1). Progress, grades and tickets in one response, no payment secrets.
{
  const { s1 } = round3;
  const ticket = (await json(await s1.request(`${learningPath}/tickets`, { body: { subject: "Round 3 help", body: "Please explain the rewrite question." } }), "Summary ticket", [200, 201])).ticket;
  await json(await teacher(`${teachingPath}/tickets/${ticket.id}/messages`, { body: { body: "Use the given word once." } }), "Summary ticket reply");
  const summaryPath = (publicId) => `${api}/admin/students/${encodeURIComponent(publicId)}/summary`;
  const summary = await json(await teacher(summaryPath(s1.publicId)), "Student summary");
  assert.equal(summary.identity.publicId, s1.publicId); assert.equal(summary.identity.year, 1);
  assert.equal(summary.access.active, true);
  const row = summary.assessments.rows.find((item) => item.assignmentId === round3.assignmentId);
  assert(row, "The summary lists the round 3 test"); assert.equal(row.status, "graded"); assert.equal(row.totalMarks, 10);
  assert.equal(row.submissionId, round3.sub1.id);
  assert(row.earnedMarks > 0 && row.score === Math.round((row.earnedMarks / row.totalMarks) * 100), "Earned marks and score agree");
  assert(summary.assessments.gradedCount >= 1 && summary.assessments.averageScore !== null);
  const supportThread = summary.support.tickets.find((item) => item.id === ticket.id);
  assert.equal(supportThread.messages.length, 2); assert.equal(supportThread.messages.at(-1).sender, "teacher");
  assert(Array.isArray(summary.video.units) && summary.video.totalLessons >= 1, "Video progress lists the lessons");
  const flat = JSON.stringify(summary);
  for (const forbidden of ['"reference"', "round 3 smoke", "receiptBytes", "objectKey", "password", "totpSecret"]) assert(!flat.includes(forbidden), `The summary leaks ${forbidden}`);
  assert.equal((await student(summaryPath(s1.publicId))).status, 403, "Students cannot read a summary");
  assert.equal((await guest(summaryPath(s1.publicId))).status, 401);
  assert.equal((await teacher(summaryPath("STU-1999-000001"))).status, 404, "An unknown ID is a 404");
  assert.equal((await teacher(summaryPath("not-an-id"))).status, 404);
  assert.equal((await teacher(summaryPath(round3.s2.publicId))).status, 200);
  // The page the teacher opens is server-rendered behind the same guard.
  { const page = await guest(`/en/teacher/students/${s1.publicId}`); assert(page.status < 500 && !(await page.text()).includes(s1.name), "The summary page shell holds no student data for a guest"); }
  console.log("PASS student summary: progress, grades, tickets and access in one response; no payment reference or receipt data; students 403, guests 401, unknown ID 404");
}

// ---- Round 4 -------------------------------------------------------------------------------------------------------
// Results held until the teacher releases them (owner decision Q1), two independent switches with countdown (Q2), the review
// with or without the correct answers (Q3), classroom-style release to all marked / selected students / hide again,
// limited access + retake (Q4), exam-integrity counters that only the teacher receives (Q5) and removing an accepted wording.
{
  const A4 = teachingPath, L4 = learningPath;
  const { s1, s2, s3 } = round3;
  const s4 = await enroll("Round Four Four", courses[0]);
  const s5 = await enroll("Round Four Five", courses[1]);
  for (const [person, course] of [[s4, courses[0]], [s5, courses[1]]]) {
    await json(await teacher(`${api}/admin/payments/in-person`, { body: {
      publicId: person.publicId, courseId: course.id, expectedPriceMinor: course.priceMinor, reference: "round 4 smoke",
    }, headers: { "Idempotency-Key": randomUUID() } }), `Grant ${person.name}`, [200, 201]);
  }
  const pick = async (person, year) => (await json(await teacher(`${A4}/students?year=${year}&q=${encodeURIComponent(person.publicId)}`), `Picker ${person.name}`))
    .students.find((entry) => entry.publicId === person.publicId).userId;
  for (const [person, year] of [[s1, 1], [s2, 1], [s3, 1], [s4, 1], [s5, 2]]) person.userId = await pick(person, year);

  const RESULT_KEYS = new Set(["score", "autoScore", "autoMarks", "autoMax", "autoDetail", "manualMarks", "earnedMarks", "feedback", "gradedAt", "answers",
    "pasteAttempts", "focusLeaves", "focusAwayMs", "copyAttempts", "overrides", "rawAutoDetail", "marksReleasedAt", "reviewReleasedAt", "accepted", "model", "correct", "correctOption"]);
  const SECRET_TEXT = /R4KEYPOINTS|R4SHORTMODEL/;
  const HIDDEN_SHAPE = ["assignmentId", "id", "marksReleaseAt", "marksVisible", "reviewReleaseAt", "reviewVisible", "startedAt", "submittedAt"];
  const sortedKeys = (value) => Object.keys(value).sort();
  const head4 = { year: 1, kind: "quiz", title: bilingual("Round 4 unit test", "اختبار الجولة الرابعة"), instructions: bilingual("Answer all.", "أجب عن الكل.") };
  const paper4 = [
    { kind: "complete", prompt: "She ...... to school every day.", accepted: ["goes"], marks: 1 },
    { kind: "mcq", prompt: "Pick one", options: ["a", "b", "c"], correct: 1, marks: 1 },
    { kind: "novel", prompt: "Why does the hero leave the village?", novel: "The Pearl", model: "R4KEYPOINTS poverty, greed", marks: 3 },
    { kind: "reading", passage: "Tom has a dog.", items: [{ kind: "mcq", prompt: "Has Tom a dog?", options: ["yes", "no"], correct: 0, marks: 1 }, { kind: "short", prompt: "Name?", model: "R4SHORTMODEL", marks: 1 }] },
  ];
  const create4 = async (extra = {}, title = "Round 4 unit test", questions = paper4) => (await json(await teacher(`${A4}/assignments`, {
    body: { ...head4, title: bilingual(title, title), questions, publish: true, ...extra }, headers: { "Idempotency-Key": randomUUID() } }), `Create ${title}`, [201])).assignment;
  const mineOf = async (person, id) => (await json(await person.request(L4), "Student list")).submissions.find((entry) => entry.assignmentId === id);
  const submit4 = async (person, id, answers, extra = {}) => (await json(await person.request(`${L4}/assignments/${id}/submit`, { body: { answers, ...extra } }), "Submit", [200, 201])).submission;
  const teacherRows4 = async (id) => (await json(await teacher(`${A4}/assignments/${id}/submissions`), "Teacher rows")).submissions;
  const releaseCall = (id, what, action, target, submissionIds) => teacher(`${A4}/assignments/${id}/release`, { body: { what, action, target, ...(submissionIds ? { submissionIds } : {}) } });
  const settingsCall = (id, body) => teacher(`${A4}/assignments/${id}/settings`, { body });

  // 1. The default is "held": nothing but "Submitted" reaches a student, in any payload.
  const held = await create4();
  assert.equal(held.marksRelease, "manual"); assert.equal(held.reviewRelease, "manual"); assert.equal(held.reviewShowAnswers, true);
  assert.equal(held.audience, "everyone"); assert.equal(held.retakeOf, null);
  const answers1 = ["goes", 1, "He is poor.", [0, "Tom"]], answers2 = ["walks", 0, "greed", [1, "x"]], answers3 = ["goes", 1, "..", [0, ""]];
  const sub1 = await submit4(s1, held.id, answers1), sub2 = await submit4(s2, held.id, answers2), sub3 = await submit4(s3, held.id, answers3);
  assert.deepEqual(sortedKeys(sub1), HIDDEN_SHAPE, "The submit reply is a whitelist: only 'Submitted'");
  const heldList = await json(await s1.request(L4), "Student list while held");
  assert.deepEqual(sortedKeys(heldList.submissions.find((entry) => entry.assignmentId === held.id)), HIDDEN_SHAPE);
  assert.deepEqual(keysFound(heldList.submissions.filter((entry) => entry.assignmentId === held.id), RESULT_KEYS), [], "No score, mark, detail, feedback or key anywhere in the held submission");
  assert(!JSON.stringify(heldList).includes("R4KEYPOINTS"), "No model answer in the list");
  assert.equal((await s1.request(`${L4}/submissions/${sub1.id}/review`)).status, 403, "No review while held");
  await json(await teacher(`${A4}/submissions/${sub1.id}/grade`, { body: { marks: { 2: 3, "3.1": 1 }, feedback: "Well done" } }), "Grade the first student");
  assert.deepEqual(sortedKeys(await mineOf(s1, held.id)), HIDDEN_SHAPE, "Marking alone does not release anything");
  const item0 = (await json(await teacher(A4), "Teacher list")).assignments.find((entry) => entry.id === held.id);
  assert.deepEqual(item0.releaseStats, { total: 3, marked: 1, marksVisible: 0, reviewVisible: 0 });

  // 2. Classroom-style release: to everyone already marked, to selected students, then hide again.
  for (const bad of [["marks", "release", "all"], ["marks", "hide", "marked"], ["marks", "release", "selected", []], ["marks", "release", "selected", [randomUUID()]]]) {
    assert.equal((await releaseCall(held.id, ...bad)).status, 422, `Bad release ${JSON.stringify(bad)}`);
  }
  assert.equal((await s1.request(`${A4}/assignments/${held.id}/release`, { body: { what: "marks", action: "release", target: "marked" } })).status, 403);
  assert.equal((await json(await releaseCall(held.id, "marks", "release", "marked"), "Release to all marked")).changed, 1);
  const shown = await mineOf(s1, held.id);
  assert.equal(shown.marksVisible, true); assert.equal(shown.reviewVisible, false);
  assert.equal(shown.score, 100); assert.equal(shown.earnedMarks, 7); assert.equal(shown.feedback, "Well done");
  assert.deepEqual(sortedKeys(await mineOf(s2, held.id)), HIDDEN_SHAPE, "A student who is not marked stays hidden");
  await json(await teacher(`${A4}/submissions/${sub2.id}/grade`, { body: { marks: { 2: 1, "3.1": 0 }, feedback: "Try again" } }), "Grade the second student");
  assert.deepEqual(sortedKeys(await mineOf(s2, held.id)), HIDDEN_SHAPE, "Marked later under 'when I release' stays hidden");
  assert.equal((await json(await releaseCall(held.id, "marks", "release", "selected", [sub2.id]), "Release to selected")).changed, 1);
  assert.equal((await mineOf(s2, held.id)).score, 14); assert.equal((await mineOf(s3, held.id)).marksVisible, false);
  await json(await releaseCall(held.id, "marks", "hide", "selected", [sub2.id]), "Hide again for one student");
  assert.equal((await mineOf(s2, held.id)).marksVisible, false); assert.equal((await mineOf(s1, held.id)).marksVisible, true);

  // 3. The review: own submission only, never before everything is marked, correct answers only when the switch is on.
  assert.equal((await settingsCall(held.id, { marksRelease: "at", reviewRelease: "manual", reviewShowAnswers: true, audience: "everyone" })).status, 422, "'at' needs a date");
  await json(await settingsCall(held.id, { marksRelease: "now", reviewRelease: "now", reviewShowAnswers: true, audience: "everyone" }), "Open both switches");
  assert.equal((await mineOf(s3, held.id)).marksVisible, true); assert.equal((await mineOf(s3, held.id)).reviewVisible, false, "An unmarked hand-marked part blocks the review");
  assert.equal((await s3.request(`${L4}/submissions/${sub3.id}/review`)).status, 403);
  const review = await json(await s1.request(`${L4}/submissions/${sub1.id}/review`), "Review with answers");
  assert.equal(review.showAnswers, true);
  assert.deepEqual(review.questions[0].key.accepted, ["goes"]); assert.equal(review.questions[1].key.correct, 1);
  assert.equal(review.questions[2].key.model, "R4KEYPOINTS poverty, greed"); assert.equal(review.questions[3].parts[1].key.model, "R4SHORTMODEL");
  assert.equal(review.questions[2].earned, 3); assert.equal(review.submission.feedback, "Well done");
  assert.equal((await s2.request(`${L4}/submissions/${sub1.id}/review`)).status, 404, "Someone else's review");
  assert.equal((await s1.request(`${L4}/submissions/${randomUUID()}/review`)).status, 404);
  await json(await settingsCall(held.id, { marksRelease: "now", reviewRelease: "now", reviewShowAnswers: false, audience: "everyone" }), "Hide the correct answers");
  const bare = await json(await s1.request(`${L4}/submissions/${sub1.id}/review`), "Review without answers");
  assert.equal(bare.showAnswers, false);
  const bareText = JSON.stringify(bare);
  for (const leak of ['"key"', "R4KEYPOINTS", "R4SHORTMODEL", '"accepted"', '"correct"', '"model"']) assert(!bareText.includes(leak), `The review leaks ${leak}`);
  assert.equal(bare.questions[2].earned, 3);
  // The review can never be visible while the marks are hidden.
  const reviewFirst = await create4({ marksRelease: "manual", reviewRelease: "now" }, "Round 4 review first", [paper4[1]]);
  const rf = await submit4(s1, reviewFirst.id, [1]);
  assert.deepEqual(sortedKeys(rf), HIDDEN_SHAPE);
  assert.equal((await s1.request(`${L4}/submissions/${rf.id}/review`)).status, 403, "Review 'now' with marks held is still closed");
  await json(await releaseCall(reviewFirst.id, "marks", "hide", "all"), "Hide marks");
  assert.equal((await s1.request(`${L4}/submissions/${rf.id}/review`)).status, 403);

  // 4. A scheduled release shows a countdown to the student, then opens by itself.
  const soon = new Date(Date.now() + 6000).toISOString();
  const timedRelease = await create4({ marksRelease: "at", marksReleaseAt: soon }, "Round 4 scheduled", [paper4[1]]);
  const tr = await submit4(s1, timedRelease.id, [1]);
  assert.equal(tr.marksVisible, false); assert.equal(new Date(tr.marksReleaseAt).toISOString(), soon); assert.equal(tr.score, undefined);
  await delay(6600);
  assert.equal((await mineOf(s1, timedRelease.id)).marksVisible, true); assert.equal((await mineOf(s1, timedRelease.id)).score, 100);

  // 5. Limited access: only the chosen students see it; everyone else gets the 404 of a nonexistent item.
  const limited = await create4({ audience: "limited", audienceUserIds: [s1.userId, s2.userId], marksRelease: "now" }, "Round 4 limited", [paper4[1]]);
  const sees = async (person, id) => (await json(await person.request(L4), "List")).assignments.some((entry) => entry.id === id);
  assert(await sees(s1, limited.id)); assert(!(await sees(s3, limited.id)));
  const same = async (request) => `${request.status} ${await request.text()}`;
  const ghost = randomUUID();
  assert.equal(await same(await s3.request(`${L4}/assignments/${limited.id}/start`, { body: {} })), await same(await s3.request(`${L4}/assignments/${ghost}/start`, { body: {} })));
  assert.equal(await same(await s3.request(`${L4}/assignments/${limited.id}/submit`, { body: { answers: [1] } })), await same(await s3.request(`${L4}/assignments/${ghost}/submit`, { body: { answers: [1] } })));
  const limitedSub = await submit4(s1, limited.id, [1]);
  assert.equal(await same(await s3.request(`${L4}/submissions/${limitedSub.id}/review`)), await same(await s3.request(`${L4}/submissions/${ghost}/review`)));
  assert.equal((await teacher(`${A4}/assignments/${limited.id}/audience`, { body: { add: [s5.userId] } })).status, 422, "A second-year student cannot join a first-year assessment");
  await json(await teacher(`${A4}/assignments/${limited.id}/audience`, { body: { add: [s3.userId] } }), "Add a student");
  assert(await sees(s3, limited.id));
  await json(await teacher(`${A4}/assignments/${limited.id}/audience`, { body: { remove: [s3.userId] } }), "Remove the student again");
  assert(!(await sees(s3, limited.id)));
  assert.equal((await teacher(`${A4}/students?year=2&q=${encodeURIComponent(s1.publicId)}`)).status, 200);
  assert.deepEqual((await json(await teacher(`${A4}/students?year=2&q=${encodeURIComponent(s1.publicId)}`), "Picker, other year")).students, [], "The picker is filtered by year");
  assert.equal((await s1.request(`${A4}/students?year=1`)).status, 403, "Students cannot use the picker");
  // Retake: a limited copy with a new deadline, linked to the original; both attempts stay on the student summary.
  const due = new Date(Date.now() + 5 * 86_400_000).toISOString();
  assert.equal((await teacher(`${A4}/assignments/${held.id}/retake`, { body: { userIds: [s2.userId], dueAt: new Date(Date.now() - 1000).toISOString() } })).status, 422, "A retake deadline must be in the future");
  const retake = (await json(await teacher(`${A4}/assignments/${held.id}/retake`, { body: { userIds: [s2.userId, s3.userId], dueAt: due, durationMinutes: 20, publish: true } }), "Retake", [201])).assignment;
  assert.equal(retake.retakeOf, held.id); assert.equal(retake.audience, "limited"); assert.equal(retake.audienceCount, 2); assert.equal(retake.title.en, "Round 4 unit test (retake)");
  assert(await sees(s2, retake.id) && await sees(s3, retake.id) && !(await sees(s1, retake.id)));
  const summaryRows = (await json(await teacher(`${api}/admin/students/${encodeURIComponent(s2.publicId)}/summary`), "Summary")).assessments.rows;
  assert(summaryRows.some((entry) => entry.assignmentId === held.id) && summaryRows.some((entry) => entry.assignmentId === retake.id && entry.retakeOf === held.id), "Both attempts are on the student summary");

  // 6. Exam-integrity counters: stored (clamped, max kept) and delivered to the teacher only.
  const integrity = await create4({ marksRelease: "now" }, "Round 4 integrity", [paper4[1]]);
  const i1 = await submit4(s1, integrity.id, [1], { focusLeaves: 3, focusAwayMs: 80_000, copyAttempts: 2 });
  const i2 = await submit4(s2, integrity.id, [1], { focusLeaves: -5, focusAwayMs: 1e15, copyAttempts: 99_999 });
  assert.equal((await s3.request(`${L4}/assignments/${integrity.id}/submit`, { body: { answers: [1], focusLeaves: "many" } })).status, 422);
  const rows4 = await teacherRows4(integrity.id);
  const r1 = rows4.find((row) => row.id === i1.id), r2 = rows4.find((row) => row.id === i2.id);
  assert.deepEqual([r1.focusLeaves, r1.focusAwayMs, r1.copyAttempts], [3, 80_000, 2]);
  assert.equal(r2.focusLeaves, 0); assert(r2.focusAwayMs > 0 && r2.focusAwayMs <= 86_400_000); assert.equal(r2.copyAttempts, 1000);
  await submit4(s1, integrity.id, [1], { focusLeaves: 1, focusAwayMs: 5, copyAttempts: 0 });
  assert.deepEqual((({ focusLeaves, focusAwayMs, copyAttempts }) => [focusLeaves, focusAwayMs, copyAttempts])((await teacherRows4(integrity.id)).find((row) => row.id === i1.id)), [3, 80_000, 2], "A replay never lowers the counters");
  const studentText = JSON.stringify([await (await s1.request(L4)).json(), i1, review]);
  assert(!/focusLeaves|focusAwayMs|copyAttempts/.test(studentText), "The counters never reach a student");

  // 7. Accept for everyone, then take one wording back out: everybody is re-marked, overrides survive, the last wording stays.
  const qs = [{ kind: "complete", prompt: "She ...... to school.", accepted: ["goes", "go"], marks: 1 }, { kind: "novel", prompt: "Hero?", marks: 2 }];
  const unacc = await create4({ marksRelease: "now" }, "Round 4 unaccept", qs);
  const u1 = await submit4(s1, unacc.id, ["walks", "x"]), u2 = await submit4(s2, unacc.id, ["goes", "y"]);
  await json(await teacher(`${A4}/submissions/${u2.id}/override`, { body: { key: "0", marks: 0 } }), "Override the second student to 0");
  await json(await teacher(`${A4}/assignments/${unacc.id}/accept-answer`, { body: { submissionId: u1.id, index: 0 } }), "Accept 'walks'");
  const removal = (index, wording, dryRun = false) => teacher(`${A4}/assignments/${unacc.id}/unaccept-answer`, { body: { index, wording, dryRun } });
  assert.equal((await json(await removal(0, "walks", true), "Dry run")).changed, 1);
  assert((await json(await teacher(A4), "List")).assignments.find((entry) => entry.id === unacc.id).questions[0].accepted.includes("walks"), "A dry run writes nothing");
  const done = await json(await removal(0, "WALKS"), "Remove 'walks'");
  assert.deepEqual(done.assignment.questions[0].accepted, ["goes", "go"]);
  assert.equal(done.submissions.find((row) => row.id === u1.id).autoDetail[0], 0);
  assert.equal(done.submissions.find((row) => row.id === u2.id).autoDetail[0], 0, "The teacher's override of 0 is kept");
  assert.equal((await removal(0, "never accepted")).status, 404);
  assert.equal((await removal(1, "x")).status, 422, "A hand-marked question has nothing to take out");
  assert.equal((await removal(9, "x")).status, 422, "A question that does not exist");
  await json(await removal(0, "go"), "Remove 'go'");
  assert.equal((await removal(0, "goes")).status, 409, "The last accepted wording stays");
  assert.equal((await s1.request(`${A4}/assignments/${unacc.id}/unaccept-answer`, { body: { index: 0, wording: "goes", dryRun: true } })).status, 403);
  round3.s5 = s5;
  console.log("PASS round 4 results: held by default, release to marked / selected / hide, review with and without answers, countdown, limited access, retake, integrity counters, unaccept");
}

const teacherLessonsPath = `${api}/admin/media/lessons`;
const fixturePath = process.env.ZIAD_SMOKE_VIDEO;
const upload = fixturePath ? readFileSync(fixturePath) : null;
let uploadedLesson;
let uploadedLease;
const lessonDirectory = await json(await teacher(teacherLessonsPath), "Teacher lesson directory");
assert.deepEqual([...new Set(lessonDirectory.lessons.map(({ year }) => year))], [1, 2, 3]);
const secondYearLesson = lessonDirectory.lessons.find(({ year }) => year === 2);
const walkInLease = await json(await manualStudent(`${api}/playback/lease`, { body: { lessonId: secondYearLesson.id } }), "Walk-in student leases their second-year lesson");
assert.equal((await manualStudent(walkInLease.url)).status, 200);
assert.equal((await student(walkInLease.url)).status, 403, "A first-year session cannot borrow a second-year walk-in lease");
const differentYear = lessonDirectory.lessons.find(({ year }) => year === 3);
assert.equal((await student(`${api}/playback/lease`, { body: { lessonId: differentYear.id } })).status, 403,
  "First-year student cannot get a third-year lease");
if (upload) {
  const meta = {
    year: 1, position: 12,
    title: bilingual("Uploaded English lesson", "درس إنجليزي مرفوع"),
    description: bilingual("A synthetic lesson uploaded during a smoke run.", "درس نموذجي لاختبار الرفع."),
  };
  assert.equal((await student(teacherLessonsPath, { body: meta })).status, 403, "Student cannot create teacher lessons");
  uploadedLesson = (await json(await teacher(teacherLessonsPath, { body: meta }), "Teacher creates draft", [201])).lesson;
  const lessonUrl = `${teacherLessonsPath}/${uploadedLesson.id}`;
  assert.equal((await teacher(`${lessonUrl}/publish`, { body: {} })).status, 409, "Empty draft cannot be published");
  const uploadVideo = (video) => teacher(`${lessonUrl}/upload`, { method: "PUT", raw: true, body: video, headers: { "Content-Type": "video/mp4" } });
  assert.equal((await uploadVideo(Buffer.from("This payload has no MP4 header."))).status, 422, "Non-video upload is rejected");
  assert.equal((await student(`${lessonUrl}/upload`, { method: "PUT", raw: true, body: upload, headers: { "Content-Type": "video/mp4" } })).status, 403);
  await json(await uploadVideo(upload), "Upload original and enqueue", [202]);
  let latest;
  for (let attempt = 0; attempt < 180; attempt += 1) {
    const { lessons } = await json(await teacher(teacherLessonsPath), "Poll processing state");
    latest = lessons.find((item) => item.id === uploadedLesson.id);
    if (["ready", "failed"].includes(latest?.pendingAsset?.status)) break;
    await delay(750);
  }
  assert.equal(latest?.pendingAsset?.status, "ready", `Worker did not prepare the video (${latest?.pendingAsset?.errorCode ?? "pending"}).`);
  assert(latest.pendingAsset.durationMs > 1000);
  assert.equal((await student(`${api}/playback/lease`, { body: { lessonId: uploadedLesson.id } })).status, 403, "Ready draft stays private");
  await json(await teacher(`${lessonUrl}/publish`, { body: {} }), "Teacher publishes processed asset");
  uploadedLease = await json(await student(`${api}/playback/lease`, { body: { lessonId: uploadedLesson.id } }), "Student leases uploaded lesson");
  assert.equal((await guest(uploadedLease.url)).status, 401, "Uploaded master is private");
  assert.equal((await student(uploadedLease.url)).status, 200, "Student can fetch uploaded master");
  assert.equal((await student(uploadedLease.url.replace(/master\.m3u8$/, "original"))).status, 404, "Original is excluded from playback paths");
  const progressPath = `${api}/lessons/${uploadedLesson.id}/progress`;
  const seek = (await json(await student(progressPath, { body: {
    leaseId: uploadedLease.leaseId, positionSeconds: latest.pendingAsset.durationMs / 1000, ranges: [],
  } }), "Seek to end without playing")).progress;
  assert.equal(seek.completed, false);
  assert.equal(seek.watchedSeconds, 0);
  const progress = (await json(await student(progressPath, { body: {
    leaseId: uploadedLease.leaseId, positionSeconds: 4, ranges: [{ start: 0, end: 4 }, { start: 2, end: 5 }],
  } }), "Record and merge played ranges")).progress;
  assert.equal(progress.watchedSeconds, 5);
  console.log("PASS private upload, asynchronous FFmpeg, teacher publication, course scope and non-duplicating watch progress");
}
// Lesson deletion and teacher preview. Uses lessons of its own: the seeded lessons and the uploaded lesson above stay untouched.
const lessonPayload = (position, name) => ({
  year: 1, position, title: bilingual(name, `${name} (ar)`), description: bilingual("Synthetic lesson for the delete test.", "درس تجريبي لاختبار الحذف."),
});
const removeLesson = (request, id) => request(`${teacherLessonsPath}/${id}`, { method: "DELETE", body: {} });
const previewLesson = (request, id) => request(`${teacherLessonsPath}/${id}/preview`, { body: {} });
const draftLesson = (await json(await teacher(teacherLessonsPath, { body: lessonPayload(21, "Disposable draft") }), "Create a draft to delete", [201])).lesson;
assert.equal((await removeLesson(student, draftLesson.id)).status, 403, "Students cannot delete lessons");
assert.equal((await previewLesson(student, draftLesson.id)).status, 403, "Students cannot preview lessons");
assert.equal((await previewLesson(guest, draftLesson.id)).status, 401);
const noVideo = await json(await previewLesson(teacher, draftLesson.id), "Preview a lesson without a video", [409]);
assert.equal(noVideo.error.code, "lesson_media_not_ready", "A draft without a video has nothing to preview");
assert.deepEqual(await json(await removeLesson(teacher, draftLesson.id), "Teacher deletes a draft lesson"), { id: draftLesson.id, storage: "removed" });
assert(!(await json(await teacher(teacherLessonsPath), "Directory after delete")).lessons.some((item) => item.id === draftLesson.id));
assert.equal((await json(await removeLesson(teacher, draftLesson.id), "Delete a deleted lesson", [404])).error.code, "lesson_not_found");
assert.equal((await previewLesson(teacher, draftLesson.id)).status, 404);
if (upload) {
  const doomed = (await json(await teacher(teacherLessonsPath, { body: lessonPayload(22, "Doomed video lesson") }), "Create a lesson with a video to delete", [201])).lesson;
  await json(await teacher(`${teacherLessonsPath}/${doomed.id}/upload`, { method: "PUT", raw: true, body: upload, headers: { "Content-Type": "video/mp4" } }), "Upload the doomed video", [202]);
  // The upload response arrives while the conversion is still queued or running, so deletion must be refused.
  assert.equal((await json(await removeLesson(teacher, doomed.id), "Delete while processing", [409])).error.code, "lesson_media_busy");
  let doomedState;
  for (let attempt = 0; attempt < 180; attempt += 1) {
    doomedState = (await json(await teacher(teacherLessonsPath), "Poll the doomed video")).lessons.find((item) => item.id === doomed.id);
    if (["ready", "failed"].includes(doomedState?.pendingAsset?.status)) break;
    await delay(750);
  }
  assert.equal(doomedState?.pendingAsset?.status, "ready", `The doomed video was not prepared (${doomedState?.pendingAsset?.errorCode ?? "pending"}).`);

  const draftPreview = await json(await previewLesson(teacher, doomed.id), "Preview a ready, unpublished video");
  assert.match(draftPreview.url, /^\/api\/v1\/admin\/media\/lessons\/preview\/[0-9a-f-]{36}\/master\.m3u8$/);
  const previewMaster = await teacher(draftPreview.url);
  assert.equal(previewMaster.status, 200, "The teacher plays the draft with the admin session");
  assert.match(await previewMaster.text(), /^#EXTM3U/);
  assert.equal((await student(draftPreview.url)).status, 403, "A student session cannot use a preview URL");
  assert.equal((await guest(draftPreview.url)).status, 401);
  assert.equal((await student(`${api}/playback/lease`, { body: { lessonId: doomed.id } })).status, 403, "A draft has no student lease");

  await json(await teacher(`${teacherLessonsPath}/${doomed.id}/publish`, { body: {} }), "Publish the doomed lesson");
  const doomedLease = await json(await student(`${api}/playback/lease`, { body: { lessonId: doomed.id } }), "Student leases the doomed lesson");
  assert.equal((await student(doomedLease.url)).status, 200);
  assert((await json(await student(`${api}/lessons`), "Student lessons before delete")).lessons.some((item) => item.id === doomed.id));
  assert.deepEqual(await json(await removeLesson(teacher, doomed.id), "Teacher deletes a published lesson"), { id: doomed.id, storage: "removed" });
  assert([403, 404].includes((await student(doomedLease.url)).status), "The deleted lesson's lease stops working");
  assert([403, 404].includes((await student(new URL(doomedLease.url.replace(/master\.m3u8$/, "poster.jpg"), base))).status), "Nor does any of its assets");
  assert([403, 404].includes((await student(`${api}/playback/lease`, { body: { lessonId: doomed.id } })).status), "A deleted lesson cannot be leased again");
  assert([403, 404].includes((await teacher(draftPreview.url)).status), "The preview lease dies with the lesson");
  assert(!(await json(await student(`${api}/lessons`), "Student lessons after delete")).lessons.some((item) => item.id === doomed.id), "The lesson left the student list");
  const survivors = (await json(await teacher(teacherLessonsPath), "Directory after the second delete")).lessons;
  assert(!survivors.some((item) => item.id === doomed.id));
  assert([1, 2, 3].every((year) => survivors.some((item) => item.year === year)), "The seeded lessons remain");
  assert(!uploadedLesson || survivors.some((item) => item.id === uploadedLesson.id && item.status === "published"), "Other lessons are untouched");
  console.log("PASS lesson delete (student 403, draft, busy 409, published with lease revoked) and teacher preview over the admin session");
} else {
  console.log("SKIP processing-window delete and preview of a ready video: set ZIAD_SMOKE_VIDEO to run them");
}

// The expiring exam from the learning section: its due date has now passed (plus the 30 s network grace).
await delay(Math.max(0, lastMoment + 30_000 + 1500 - Date.now()));
const expiredTry = await student(submitPath(expiring), { body: { answers: [1] } });
assert.equal(expiredTry.status, 409);
assert.equal((await expiredTry.json()).error.code, "attempt_time_expired", "A timed attempt cannot be submitted after its deadline and grace");
assert.equal((await student(startPath(expiring), { body: {} })).status, 409, "Nor can it be started after the due date");
console.log("PASS server-enforced exam timer rejects a submission after the deadline");

const lease = await json(await student(`${api}/playback/lease`, { body: {} }), "Authorized HLS lease");
assert(lease.url, "Missing HLS manifest URL");
assert.equal(new URL(lease.url, base).origin, base.origin, "HLS uses the application origin");
const manifestResponse = await student(lease.url);
assert.equal(manifestResponse.status, 200, "Authorized HLS manifest");
const manifest = await manifestResponse.text();
assert.match(manifest, /^#EXTM3U/);
const variant = manifest.split(/\r?\n/).find((line) => line && !line.startsWith("#"));
assert(variant, "Master manifest references a rendition");
const variantUrl = new URL(variant, new URL(lease.url, base));
const playlistResponse = await student(variantUrl);
assert.equal(playlistResponse.status, 200, "Authorized HLS rendition");
const playlist = await playlistResponse.text();
const segment = playlist.split(/\r?\n/).find((line) => line && !line.startsWith("#"));
assert(segment, "Rendition references a segment");
const segmentUrl = new URL(segment, variantUrl);
const range = await student(segmentUrl, { headers: { Range: "bytes=0-127" } });
assert.equal(range.status, 206, "Authorized playback range");
assert.equal((await range.arrayBuffer()).byteLength, 128);
const head = await student(segmentUrl, { method: "HEAD" });
assert.equal(head.status, 200, "Authorized playback metadata");
assert(Number(head.headers.get("content-length")) > 128, "Playback HEAD returns segment length");
assert([401, 403, 404].includes((await guest(segmentUrl)).status), "Unauthenticated media request denied");
console.log("PASS bilingual HTML, OTP, payment race, TOTP approval and private HLS range");

if (browserPackage) {
  const browser = await launchSmokeBrowser();
  try {
    const mobile = await browser.newContext({ locale: "ar-EG", viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const publicPage = await mobile.newPage();
    await publicPage.goto(base.href);
    await publicPage.waitForURL("**/ar");
    assert.equal(await publicPage.locator("html").getAttribute("dir"), "rtl");
    assert(await publicPage.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), "Arabic mobile page fits viewport");

    const context = await browser.newContext({ locale: "en", viewport: { width: 1366, height: 900 } });
    await context.addCookies(student.browserCookies());
    const page = await context.newPage();
    // The lesson is a link on /learn/lessons; "Open lesson" is the player's button on the lesson page.
    await page.goto(new URL("/en/learn/lessons", base).href);
    await page.locator("ol.st-list a.st-row").first().click();
    await page.waitForURL("**/en/learn/lessons/*");
    await page.getByRole("button", { name: "Open lesson" }).click();
    await page.locator("video").waitFor();
    await page.locator("video").evaluate(async (video) => { await video.play(); });
    await page.waitForFunction(() => document.querySelector("video")?.currentTime > 1, undefined, { timeout: 15_000 });
    console.log("PASS mobile Arabic locale and real Chromium playback through student UI");
    if (uploadedLesson) {
      await page.goto(new URL("/en/learn/lessons", base).href);
      await page.getByRole("link", { name: /Uploaded English lesson/ }).click();
      await page.waitForURL(`**/en/learn/lessons/${uploadedLesson.id}`);
      await page.getByRole("button", { name: "Open lesson" }).click();
      await page.locator("video").evaluate(async (video) => { await video.play(); });
      await page.waitForFunction(() => document.querySelector("video")?.currentTime > 4.5, undefined, { timeout: 15_000 });
      console.log("PASS the uploaded and published video plays and resumes in Chromium");
    }

    const teacherContext = await browser.newContext({ locale: "en" });
    await teacherContext.addCookies(teacher.browserCookies());
    const queue = await teacherContext.newPage();
    await queue.goto(new URL("/en/teacher", base).href);
    await queue.getByRole("heading", { name: "Payment claims" }).waitFor();
    await queue.getByText("Smoke Student", { exact: true }).waitFor();
    console.log("PASS teacher console renders the persisted payment decision");

    await queue.getByRole("button", { name: "Website editor" }).click();
    await queue.getByLabel("Headline (English)", { exact: true }).fill("A new chapter starts here");
    await queue.getByLabel("Headline (Arabic)", { exact: true }).fill("هنا يبدأ فصل جديد");
    await queue.getByRole("button", { name: "Preview content" }).click();
    await queue.getByRole("heading", { name: "A new chapter starts here" }).waitFor();
    await queue.getByRole("button", { name: "Save draft" }).click();
    await queue.getByText("Draft saved.", { exact: true }).waitFor();
    await queue.getByRole("button", { name: "Publish draft" }).click();
    await queue.getByText("Published. Open the public site to review your changes.").waitFor();
    await publicPage.reload();
    await publicPage.getByRole("heading", { name: "هنا يبدأ فصل جديد", exact: true }).waitFor();
    console.log("PASS teacher edited and published both languages in the browser");
  } finally {
    await browser.close();
  }
}
if (uploadedLesson && uploadedLease) {
  await json(await teacher(`${teacherLessonsPath}/${uploadedLesson.id}/archive`, { body: {} }), "Teacher archives uploaded lesson");
  assert.equal((await student(uploadedLease.url)).status, 403, "Archiving invalidates an outstanding lease");
  console.log("PASS archiving revokes existing playback");
}

// ---------------------------------------------------------------------------------------------------------------------
// Accounts, units and materials, resumable video uploads. These groups use their own students, units and lessons.
// They add no payment approval and no access audit entry, so the persisted counts checked after the restart stay as they are.
const bilingualText = (name) => bilingual(name, `${name} (ar)`);
const makeLesson = async (name, extra = {}) => (await json(await teacher(teacherLessonsPath, { body: {
  year: 1, title: bilingualText(name), description: bilingual("Synthetic lesson.", "درس تجريبي."), ...extra,
} }), `Create ${name}`, [201])).lesson;
const lessonRows = async () => (await json(await teacher(teacherLessonsPath), "Teacher lesson directory")).lessons;
const lessonRow = async (id) => (await lessonRows()).find((item) => item.id === id);
const sendDelete = (request, path) => request(path, { method: "DELETE", body: {} });
const contiguous = (values, label) => assert.deepEqual(values, values.map((_, index) => index + 1), label);

// ---- A. Accounts ---------------------------------------------------------------------------------------------------
const resetStudent = await enroll("Reset Student", courses[0]);
const changedPassword = `${password}-changed`;
assert.equal((await patient(() => resetStudent.request(`${auth}/change-password`, { body: { currentPassword: password, newPassword: changedPassword } }))).status, 403,
  "A student cannot choose a new password through change-password");
assert([403, 404].includes((await patient(() => resetStudent.request(`${auth}/set-password`, { body: { newPassword: changedPassword } }))).status),
  "A student cannot call set-password");
for (const [path, payload] of [
  ["request-password-reset", { email: resetStudent.email }],
  ["forget-password", { email: resetStudent.email }],
  ["reset-password", { token: "x", newPassword: changedPassword }],
]) {
  const response = await patient(() => resetStudent.request(`${auth}/${path}`, { body: payload }));
  assert([400, 403, 404].includes(response.status), `Core Better Auth ${path} is closed: HTTP ${response.status}`);
}
// Same browser (cookie jar) as the enrollment: a second sign-in is allowed, and no device slot is spent on a new one.
assert.equal((await patient(() => signIn(resetStudent.request, { email: resetStudent.email, password }))).status, 200, "The refused calls changed no password");

const selfResetPath = `${api}/admin/settings/student-self-reset`;
const selfReset = (request, enabled) => request(selfResetPath, { method: "PUT", body: { enabled } });
const otpResetPaths = ["email-otp/request-password-reset", "forget-password/email-otp"];
const requestOtpReset = (path, address = resetStudent.email) => patient(() => guest(`${auth}/${path}`, { body: { email: address } }));
const otpReset = (address) => patient(() => guest(`${auth}/email-otp/reset-password`, { body: { email: address, otp: "123456", password: "Violet-harbor-lantern-7421" } })); // secretscan:ignore synthetic test value for an isolated stack
assert.deepEqual(await json(await guest(`${api}/auth-settings`), "Public auth settings"), { studentSelfReset: false }, "Student self-reset starts switched off");
freeIpLimits();
// A recipient may be sent 3 codes per 15 minutes (the sign-up code is the first), so each phase uses another address.
for (const path of otpResetPaths) assert.equal((await requestOtpReset(path)).status, 403, `${path} is refused while self-reset is off`);
assert.equal((await otpReset(resetStudent.email)).status, 403, "email-otp/reset-password is refused while self-reset is off");
assert.equal((await selfReset(guest, true)).status, 401, "Anonymous visitors cannot flip the reset switch");
assert.equal((await selfReset(student, true)).status, 403, "Students cannot flip the reset switch");
assert.equal((await student(`${api}/admin/settings`)).status, 403);
assert.equal((await guest(`${api}/admin/settings`)).status, 401);
assert.equal((await student(`${api}/admin/students/${resetStudent.publicId}/reset-password`, { body: {} })).status, 403, "Students cannot reset a password");
assert.equal((await guest(`${api}/admin/students/${resetStudent.publicId}/reset-password`, { body: {} })).status, 401);
assert.equal((await selfReset(teacher, "yes")).status, 422, "The switch takes a boolean");
assert.deepEqual(await json(await selfReset(teacher, true), "Teacher enables self-reset"), { studentSelfReset: true });
try {
  assert.deepEqual(await json(await guest(`${api}/auth-settings`), "Public auth settings (on)"), { studentSelfReset: true });
  assert.deepEqual(await json(await teacher(`${api}/admin/settings`), "Teacher settings"), { studentSelfReset: true });
  freeIpLimits();
  const sent = await requestOtpReset(otpResetPaths[0], planStudent.email);
  assert.notEqual(sent.status, 403, "The email-OTP reset path opens once the teacher enables it");
  assert.equal(sent.status, 200, "The email-OTP reset request is accepted");
  assert.equal((await requestOtpReset(otpResetPaths[0], admin.email)).status, 200, "The teacher's address answers like any other, so accounts cannot be probed");
  assert.equal((await otpReset(admin.email)).status, 400, "The teacher account can never be reset by email code");
} finally {
  assert.deepEqual(await json(await selfReset(teacher, false), "Teacher disables self-reset"), { studentSelfReset: false });
}
assert.deepEqual(await json(await guest(`${api}/auth-settings`), "Public auth settings (off again)"), { studentSelfReset: false });
freeIpLimits();
for (const path of otpResetPaths) assert.equal((await requestOtpReset(path, rejectedStudent.email)).status, 403, `${path} is refused again after the switch goes off`);
console.log("PASS accounts: students cannot change or set passwords, core reset paths are closed, email-OTP reset is gated by the teacher's switch");

// /me answers 200 with a null user for an ended session, so the session state is read from the body.
const sessionState = async (request) => ((await json(await request(`${api}/me`), "Session probe")).user ? 200 : 401);
const resetPath = `${api}/admin/students/${resetStudent.publicId}/reset-password`;
assert.equal((await sessionState(resetStudent.request)), 200, "The student has a live session before the reset");
assert.equal((await teacher(resetPath, { body: { unexpected: true } })).status, 422, "Reset takes an empty body");
assert.equal((await teacher(`${api}/admin/students/STU-1999-000001/reset-password`, { body: {} })).status, 404, "Unknown student ID");
assert.equal((await teacher(`${api}/admin/students/not-an-id/reset-password`, { body: {} })).status, 404, "Malformed student ID");
const issued = await json(await teacher(resetPath, { body: {} }), "Teacher issues a temporary password");
assert.match(issued.temporaryPassword, /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/, "Temporary password is three groups of four readable characters");
assert.equal(issued.student.publicId, resetStudent.publicId);
assert.equal(issued.student.email, resetStudent.email);
assert.equal((await sessionState(resetStudent.request)), 401, "Every old session ends");
assert.equal((await patient(() => signIn(client(), { email: resetStudent.email, password }))).status, 401, "The old password stops working");
const freshSession = client();
assert.equal((await patient(() => signIn(freshSession, { email: resetStudent.email, password: issued.temporaryPassword }))).status, 200, "The temporary password signs in");
assert.equal((await sessionState(freshSession)), 200);
const issuedAgain = await json(await teacher(resetPath, { body: {} }), "A second reset issues a different password");
assert.notEqual(issuedAgain.temporaryPassword, issued.temporaryPassword);
assert.equal((await sessionState(freshSession)), 401, "A repeat reset ends the newer session as well");
if (sql) {
  assert.equal(sql(`SELECT count(*) FROM admin_audit WHERE action='reset_student_password' AND student_id=(SELECT user_id FROM school_profile WHERE public_id='${resetStudent.publicId}')`), "2",
    "Each reset is recorded in the admin audit trail");
  assert.equal(sql("SELECT count(*) FROM admin_audit WHERE action='set_student_self_reset'"), "2", "Both switch changes are audited");
  assert(!sql("SELECT string_agg(detail::text, ' ') FROM admin_audit").includes(issued.temporaryPassword), "The audit trail never holds the password");
} else {
  console.log("SKIP admin_audit rows: ZIAD_SMOKE_COMPOSE is not set");
}
console.log("PASS teacher password reset: temporary password format, old sessions and password revoked, temporary password signs in, audited");
if (sql) {
  assert.equal(sql(`SELECT round(extract(epoch FROM (s."expiresAt"-s."createdAt"))/86400) FROM "session" s JOIN "user" u ON u.id=s."userId" WHERE u.email='${email}' ORDER BY s."createdAt" DESC LIMIT 1`), "30",
    "Student sessions last 30 days");
  assert.equal(sql(`SELECT count(*) FROM user_device d JOIN "user" u ON u.id=d.user_id WHERE u.email='${email}' AND d.removed_at IS NULL`), "1", "One browser holds one device slot");
}

// Renewal. planStudent has an approved yearly claim and no open claim.
const renewalBody = { method: "instapay", reference: "Synthetic renewal" };
const claimFor = async (request, id) => (await json(await request(claimsPath), "Claims")).claims.find((claim) => claim.id === id);
assert.equal((await claimFor(planStudent.request, yearlyClaim.id)).status, "approved");
assert.equal((await claimFor(planStudent.request, yearlyClaim.id)).nextEligibleAt, null, "An approved claim imposes no wait");
const renewal = await json(await planStudent.request(claimsPath, { body: renewalBody, headers: { "Idempotency-Key": randomUUID() } }),
  "Renewal claim right after an approval", [201]);
assert.equal(renewal.claim.status, "pending");
assert.equal((await claimFor(planStudent.request, yearlyClaim.id)).nextEligibleAt, null, "The approved claim still shows no wait");
const openSecond = await planStudent.request(claimsPath, { body: renewalBody, headers: { "Idempotency-Key": randomUUID() } });
const openSecondBody = await json(openSecond, "A second claim while one is open", [429]);
assert.equal(openSecondBody.error.code, "claim_cooldown");
const openWait = Date.parse(openSecondBody.nextEligibleAt) - Date.now();
assert(openWait > 0 && openWait <= 72 * 60 * 60 * 1000, "The open-claim wait is under 72 hours");
assert(Number(openSecond.headers.get("retry-after")) > 0, "A Retry-After header accompanies the cooldown");
const renewalDecision = await json(await teacher(decisionPathFor(renewal.claim), { body: { action: "reject", note: "Synthetic renewal rejection" } }), "Reject the renewal");
assert.equal(renewalDecision.claim.status, "rejected");
const afterRejection = await json(await planStudent.request(claimsPath, { body: renewalBody, headers: { "Idempotency-Key": randomUUID() } }),
  "A claim right after a rejection", [429]);
assert.equal(afterRejection.error.code, "claim_cooldown", "A rejection starts the wait");
const rejectedWait = Date.parse(afterRejection.nextEligibleAt) - Date.now();
assert(rejectedWait > 71 * 60 * 60 * 1000 && rejectedWait <= 72 * 60 * 60 * 1000, "The wait after a rejection is 72 hours");
assert.equal((await planStudent.request(`${api}/learning`)).status, 200, "The earlier approval still grants access");
console.log("PASS renewal: immediate after an approval with no wait, 429 with an open claim, 72 hour wait after a rejection");

// ---- B. Units and materials ----------------------------------------------------------------------------------------
const courseAdmin = `${api}/admin/course`;
const seedLessonId = lease.lessonId;
const outlineOf = async (year) => (await json(await teacher(`${courseAdmin}/units`), "Course outline")).years.find((entry) => entry.year === year);
const yearOne = await outlineOf(1);
const seedUnit = yearOne.units.find((unit) => unit.lessonIds.includes(seedLessonId));
assert(seedUnit, "The seeded lesson belongs to a unit");
contiguous(yearOne.units.map((unit) => unit.position), "Unit positions start contiguous");
const yearTwoUnit = (await outlineOf(2)).units[0];

for (const request of [guest, student]) {
  const expected = request === guest ? 401 : 403;
  assert.equal((await request(`${courseAdmin}/units`)).status, expected);
  assert.equal((await request(`${courseAdmin}/units`, { body: { year: 1, title: bilingualText("x") } })).status, expected);
  assert.equal((await request(`${courseAdmin}/units/move-lesson`, { body: { lessonId: randomUUID(), unitId: seedUnit.id, index: 0 } })).status, expected);
}
const createUnitCall = (body) => teacher(`${courseAdmin}/units`, { body });
const newUnit = async (name) => {
  const known = new Set((await outlineOf(1)).units.map((unit) => unit.id));
  const { outline: result } = await json(await createUnitCall({ year: 1, title: bilingualText(name) }), `Create unit ${name}`, [201]);
  return result.units.find((unit) => !known.has(unit.id));
};
const unitA = await newUnit("Smoke unit A");
const unitB = await newUnit("Smoke unit B");
const unitC = await newUnit("Smoke unit C");
const units = (await outlineOf(1)).units;
assert.deepEqual(units.slice(-3).map((unit) => unit.id), [unitA.id, unitB.id, unitC.id], "New units are appended in creation order");
assert.equal(units.at(-1).published, false, "A new unit starts hidden from students until it is published");
contiguous(units.map((unit) => unit.position), "Created units are numbered contiguously");
for (const bad of [
  { year: 0, title: bilingualText("x") }, { year: 4, title: bilingualText("x") }, { year: 1.5, title: bilingualText("x") },
  { year: 1, title: { en: "  ", ar: "x" } }, { year: 1, title: { en: "x" } }, { year: 1, title: { en: "x".repeat(121), ar: "x" } },
  { year: 1, title: bilingualText("x"), extra: true }, { title: bilingualText("x") },
]) assert.equal((await createUnitCall(bad)).status, 422, `Bad unit ${JSON.stringify(bad).slice(0, 60)} is refused`);
assert.equal((await teacher(`${courseAdmin}/units/${unitA.id}`, { method: "PUT", body: {} })).status, 422, "An empty update is refused");
assert.equal((await teacher(`${courseAdmin}/units/${unitA.id}`, { method: "PUT", body: { published: "yes" } })).status, 422);
assert.equal((await teacher(`${courseAdmin}/units/${randomUUID()}`, { method: "PUT", body: { published: true } })).status, 404);
assert.equal((await teacher(`${courseAdmin}/units/not-a-uuid`, { method: "PUT", body: { published: true } })).status, 404);
const renamed = await json(await teacher(`${courseAdmin}/units/${unitA.id}`, { method: "PUT", body: { title: bilingual("Renamed A", "أ جديد") } }), "Rename a unit");
assert.deepEqual(renamed.outline.units.find((unit) => unit.id === unitA.id).title, bilingual("Renamed A", "أ جديد"));

const reorderCall = (order, year = 1) => teacher(`${courseAdmin}/units/reorder`, { body: { year, order } });
const everyId = units.map((unit) => unit.id);
const wanted = [seedUnit.id, unitC.id, unitB.id, unitA.id, ...everyId.filter((id) => ![seedUnit.id, unitA.id, unitB.id, unitC.id].includes(id))];
const reordered = (await json(await reorderCall(wanted), "Reorder units")).outline.units;
assert.deepEqual(reordered.map((unit) => unit.id), wanted);
contiguous(reordered.map((unit) => unit.position), "Reordering renumbers 1..n");
assert.equal((await reorderCall(wanted.slice(1))).status, 409, "A reorder that omits a unit is stale");
assert.equal((await reorderCall([...wanted.slice(1), wanted[1]])).status, 409, "A reorder with a duplicate is stale");
assert.equal((await reorderCall([...wanted.slice(1), randomUUID()])).status, 409, "A reorder naming an unknown unit is stale");
assert.equal((await reorderCall(wanted, 2)).status, 409, "Another year's reorder cannot use these units");
assert.equal((await reorderCall(["nope"])).status, 422);
assert.equal((await reorderCall([])).status, 422);
assert.deepEqual((await outlineOf(1)).units.map((unit) => unit.id), wanted, "Refused reorders change nothing");
const blocked = await json(await sendDelete(teacher, `${courseAdmin}/units/${seedUnit.id}`), "Delete a unit that has lessons", [409]);
assert.equal(blocked.error.code, "unit_not_empty");
assert.equal((await sendDelete(teacher, `${courseAdmin}/units/${randomUUID()}`)).status, 404);
assert.equal((await sendDelete(student, `${courseAdmin}/units/${unitA.id}`)).status, 403);

// Lesson placement: six lessons in A, single moves, then five concurrent moves from a second batch.
const lessonsA = [];
for (let n = 1; n <= 6; n += 1) lessonsA.push(await makeLesson(`Move lesson ${n}`, { unitId: unitA.id }));
let rows = await lessonRows();
contiguous(rows.filter((row) => row.unitId === unitA.id).map((row) => row.position), "Lessons created into a unit append contiguously");
const moveCall = (request, lessonId, unitId, index) => request(`${courseAdmin}/units/move-lesson`, { body: { lessonId, unitId, index } });
const unitLessons = async (unitId) => (await outlineOf(1)).units.find((unit) => unit.id === unitId).lessonIds;
const moved = await json(await moveCall(teacher, lessonsA[2].id, unitB.id, 0), "Move into an empty unit");
assert.deepEqual(moved.outline.units.find((unit) => unit.id === unitB.id).lessonIds, [lessonsA[2].id]);
assert.deepEqual(await unitLessons(unitA.id), [0, 1, 3, 4, 5].map((n) => lessonsA[n].id), "The source unit closes the gap");
await json(await moveCall(teacher, lessonsA[0].id, unitB.id, 0), "Move to the front");
await json(await moveCall(teacher, lessonsA[5].id, unitB.id, 99), "A slot past the end appends");
assert.deepEqual(await unitLessons(unitB.id), [lessonsA[0].id, lessonsA[2].id, lessonsA[5].id]);
await json(await moveCall(teacher, lessonsA[4].id, unitA.id, 0), "Reorder within a unit");
assert.deepEqual(await unitLessons(unitA.id), [lessonsA[4].id, lessonsA[1].id, lessonsA[3].id]);
rows = await lessonRows();
for (const unit of [unitA, unitB, unitC]) contiguous(rows.filter((row) => row.unitId === unit.id).map((row) => row.position), `Positions in ${unit.id} stay contiguous`);
assert.equal(rows.find((row) => row.id === lessonsA[2].id).unitId, unitB.id);
assert.equal((await moveCall(teacher, lessonsA[0].id, yearTwoUnit.id, 0)).status, 422, "A lesson cannot move to another year's unit");
assert.equal((await moveCall(teacher, randomUUID(), unitA.id, 0)).status, 404);
assert.equal((await moveCall(teacher, lessonsA[0].id, randomUUID(), 0)).status, 404);
assert.equal((await moveCall(teacher, lessonsA[0].id, unitA.id, -1)).status, 422);
assert.equal((await teacher(`${courseAdmin}/units/move-lesson`, { body: { lessonId: lessonsA[0].id, unitId: unitA.id, index: 0, extra: 1 } })).status, 422);
assert.equal((await moveCall(student, lessonsA[0].id, unitA.id, 0)).status, 403);

const lessonsC = [];
for (let n = 1; n <= 5; n += 1) lessonsC.push(await makeLesson(`Concurrent lesson ${n}`, { unitId: unitC.id }));
const everyLesson = [...lessonsA, ...lessonsC].map((lesson) => lesson.id);
const contested = await Promise.all([
  moveCall(teacher, lessonsC[0].id, unitA.id, 0), moveCall(teacher, lessonsC[1].id, unitA.id, 0), moveCall(teacher, lessonsC[2].id, unitB.id, 1),
  moveCall(teacher, lessonsC[3].id, unitB.id, 0), moveCall(teacher, lessonsC[4].id, unitA.id, 2),
]);
assert.deepEqual(contested.map((response) => response.status), [200, 200, 200, 200, 200], "Concurrent moves all succeed");
rows = await lessonRows();
const mine = rows.filter((row) => everyLesson.includes(row.id));
assert.equal(mine.length, everyLesson.length, "No lesson was lost");
assert.equal(new Set(mine.map((row) => row.id)).size, mine.length, "No lesson appears twice");
const finalOutline = (await outlineOf(1)).units;
let placed = 0;
for (const unit of [unitA, unitB, unitC]) {
  const inUnit = rows.filter((row) => row.unitId === unit.id);
  contiguous(inUnit.map((row) => row.position), `Positions in a contended unit are gap-free with no duplicates (${inUnit.map((row) => row.position)})`);
  assert.deepEqual(finalOutline.find((entry) => entry.id === unit.id).lessonIds, inUnit.map((row) => row.id), "The outline matches the stored order");
  placed += inUnit.length;
}
assert.equal(placed, everyLesson.length, "Every lesson sits in exactly one of the three units");
console.log("PASS units: create, rename, reorder, stale-order and bad-input refusals, non-empty delete 409, lesson moves and five concurrent moves stay gap-free");

// Hidden units. The seeded lesson is the one the entitled students use, so the unit is restored straight away.
const studentLessonIds = async (request = student) => (await json(await request(`${api}/lessons`), "Student lessons")).lessons.map((item) => item.id);
assert((await studentLessonIds()).includes(seedLessonId), "The seeded lesson is visible before its unit is hidden");
const setPublished = (id, published) => teacher(`${courseAdmin}/units/${id}`, { method: "PUT", body: { published } });
await json(await setPublished(seedUnit.id, false), "Hide the seeded unit");
try {
  assert(!(await studentLessonIds()).includes(seedLessonId), "A hidden unit's lessons are not listed to students");
  assert.equal((await student(`${api}/course/lessons/${seedLessonId}/materials`)).status, 403, "Nor are its materials");
  assert([403, 404].includes((await student(`${api}/playback/lease`, { body: { lessonId: seedLessonId } })).status), "Nor can it be leased");
  assert((await lessonRows()).some((item) => item.id === seedLessonId), "The teacher still sees it");
} finally {
  await json(await setPublished(seedUnit.id, true), "Show the seeded unit again");
}
assert((await studentLessonIds()).includes(seedLessonId), "Publishing the unit brings the lesson back");
console.log("PASS hidden unit: its lessons and materials disappear for students and return when it is shown");

// Materials.
const lessonMaterialsPath = (id) => `${courseAdmin}/lessons/${id}/materials`;
const putFile = (request, lessonId, body, type, titles = "titleEn=Smoke%20file&titleAr=%D9%85%D9%84%D9%81") => request(`${lessonMaterialsPath(lessonId)}/file?${titles}`, {
  method: "PUT", raw: true, body, headers: { "Content-Type": type },
});
const crcTable = Array.from({ length: 256 }, (_, n) => {
  let value = n;
  for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value >>> 0;
});
const crc32 = (buffer) => {
  let value = 0xffffffff;
  for (const byte of buffer) value = crcTable[(value ^ byte) & 255] ^ (value >>> 8);
  return (value ^ 0xffffffff) >>> 0;
};
const pngChunk = (type, data) => {
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  body.copy(chunk, 4);
  chunk.writeUInt32BE(crc32(body), 8 + data.length);
  return chunk;
};
/** A small valid PNG that also carries an EXIF chunk and a text chunk with a marker, so stripping can be observed. */
function pngFixture() {
  const width = 64;
  const height = 48;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const stride = width * 3 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const at = y * stride + 1 + x * 3;
      raw[at] = x * 4; raw[at + 1] = y * 5; raw[at + 2] = 128;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", header),
    pngChunk("eXIf", Buffer.from("4d4d002a000000080000000000000000", "hex")),
    pngChunk("tEXt", Buffer.from("Comment\0SECRETGPS-48.8566N", "latin1")),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}
/** Text of a PDF including its deflated content streams, as latin1. */
const pdfText = (buffer) => {
  let text = buffer.toString("latin1");
  let from = 0;
  for (;;) {
    const start = buffer.indexOf("stream", from, "latin1");
    if (start < 0) break;
    let begin = start + 6;
    if (buffer[begin] === 13) begin += 1;
    if (buffer[begin] === 10) begin += 1;
    const end = buffer.indexOf("endstream", begin, "latin1");
    if (end < 0) break;
    try { text += inflateSync(buffer.subarray(begin, end)).toString("latin1"); } catch { /* not deflated */ }
    from = end + 9;
  }
  return text;
};
const hasStamp = (buffer, publicId) => {
  const text = pdfText(buffer);
  return text.includes(publicId) || text.toLowerCase().includes(Buffer.from(publicId, "latin1").toString("hex"));
};
const listMaterials = async (id) => (await json(await teacher(lessonMaterialsPath(id)), "Teacher materials")).materials;
const pdfOriginal = receiptFixture(300);
const pngOriginal = pngFixture();

assert.equal((await student(lessonMaterialsPath(seedLessonId))).status, 403, "Students cannot use the teacher materials list");
assert.equal((await guest(lessonMaterialsPath(seedLessonId))).status, 401);
assert.equal((await putFile(student, seedLessonId, pdfOriginal, "application/pdf")).status, 403);
assert.equal((await guest(`${lessonMaterialsPath(seedLessonId)}/note`, { body: {} })).status, 401);
const scriptBody = { en: "<script>alert(1)</script><img src=x onerror=alert(2)> & more", ar: "نص\u0000 عادي\u0007" };
const noteResponse = await teacher(`${lessonMaterialsPath(seedLessonId)}/note`, { body: { title: bilingual("<b>Bold</b> note", "ملاحظة"), body: scriptBody } });
assert.match(noteResponse.headers.get("content-type"), /^application\/json\b/, "Notes are served as JSON data, never as a page");
assert.equal(noteResponse.headers.get("x-content-type-options"), "nosniff");
const note = (await json(noteResponse, "Add a note", [201])).material;
assert.equal(note.kind, "note");
assert.equal(note.body.en, scriptBody.en, "Markup in a note is stored and returned as plain text, unchanged");
assert.equal(note.body.ar, "نص عادي", "Control characters are dropped from notes");
assert.equal(note.title.en, "<b>Bold</b> note");
for (const bad of [{ title: bilingual("", ""), body: scriptBody }, { title: bilingual("t", "t"), body: bilingual("", "") }, { title: bilingual("t", "t") },
  { title: bilingual("t", "t"), body: { en: "x".repeat(8001), ar: "" } }, { title: bilingual("t", "t"), body: scriptBody, extra: 1 }]) {
  assert.equal((await teacher(`${lessonMaterialsPath(seedLessonId)}/note`, { body: bad })).status, 422, "Bad notes are refused");
}
assert.equal((await teacher(`${lessonMaterialsPath(randomUUID())}/note`, { body: { title: bilingual("t", "t"), body: scriptBody } })).status, 404);

const pdfMaterial = (await json(await putFile(teacher, seedLessonId, pdfOriginal, "application/pdf"), "Upload a PDF", [201])).material;
assert.equal(pdfMaterial.kind, "pdf");
assert.equal(pdfMaterial.sizeBytes, pdfOriginal.byteLength);
const pngMaterial = (await json(await putFile(teacher, seedLessonId, pngOriginal, "image/png", "titleEn=Picture"), "Upload a PNG", [201])).material;
assert.equal(pngMaterial.kind, "image");
assert.equal(pngMaterial.mediaType, "image/png");
assert.deepEqual([note.position, pdfMaterial.position, pngMaterial.position], [1, 2, 3], "Materials append in order");
assert.equal((await lessonRow(seedLessonId)).materialCount, 3, "The lesson list counts its materials");
assert.equal((await putFile(teacher, seedLessonId, pdfOriginal, "text/plain")).status, 422, "A text file is the wrong type");
assert.equal((await putFile(teacher, seedLessonId, pdfOriginal, "application/zip")).status, 422);
assert.equal((await putFile(teacher, seedLessonId, pdfOriginal, "image/png")).status, 422, "A PDF declared as PNG is refused");
assert.equal((await putFile(teacher, seedLessonId, pngOriginal, "application/pdf")).status, 422, "A PNG declared as PDF is refused");
assert.equal((await putFile(teacher, seedLessonId, Buffer.from("%PDF-1.4\nnot really a pdf"), "application/pdf")).status, 422, "A truncated PDF is refused");
assert.equal((await putFile(teacher, seedLessonId, Buffer.from("MZ\u0090\u0000 executable"), "image/png")).status, 422);
assert.equal((await putFile(teacher, seedLessonId, pdfOriginal, "application/pdf", "titleEn=")).status, 422, "A file needs a title");
const oversizePdf = Buffer.alloc(25 * 1024 * 1024 + 1);
oversizePdf.write("%PDF-1.4\n");
assert.equal((await putFile(teacher, seedLessonId, oversizePdf, "application/pdf")).status, 413, "A PDF over 25 MiB is refused");
assert.equal((await putFile(teacher, seedLessonId, Buffer.alloc(15 * 1024 * 1024 + 1), "image/png")).status, 413, "An image over 15 MiB is refused");
assert.equal((await listMaterials(seedLessonId)).length, 3, "Refused uploads leave nothing behind");

const reorderMaterialsCall = (order) => teacher(`${lessonMaterialsPath(seedLessonId)}/reorder`, { body: { order } });
const reordered3 = await json(await reorderMaterialsCall([pngMaterial.id, note.id, pdfMaterial.id]), "Reorder materials");
assert.deepEqual(reordered3.materials.map((item) => item.id), [pngMaterial.id, note.id, pdfMaterial.id]);
contiguous(reordered3.materials.map((item) => item.position), "Material positions renumber");
assert.equal((await reorderMaterialsCall([pngMaterial.id, note.id])).status, 409, "A partial order is stale");
assert.equal((await reorderMaterialsCall([pngMaterial.id, pngMaterial.id, note.id])).status, 409);
const editedNote = (await json(await teacher(`${courseAdmin}/materials/${note.id}`, { method: "PUT", body: { title: bilingual("Edited", "معدل"), body: bilingual("New text", "نص جديد") } }), "Edit a note")).material;
assert.equal(editedNote.body.en, "New text");
assert.equal(editedNote.title.en, "Edited");
assert.equal((await teacher(`${courseAdmin}/materials/${note.id}`, { method: "PUT", body: { title: bilingual("Edited", "x") } })).status, 422, "A note edit needs its body");
assert.equal((await teacher(`${courseAdmin}/materials/${pdfMaterial.id}`, { method: "PUT", body: { title: bilingual("Edited", "x"), body: bilingual("a", "b") } })).status, 422, "A file has no body");
const retitled = (await json(await teacher(`${courseAdmin}/materials/${pdfMaterial.id}`, { method: "PUT", body: { title: bilingual("Worksheet", "ورقة") } }), "Retitle a PDF")).material;
assert.equal(retitled.title.en, "Worksheet");
assert.equal(retitled.sizeBytes, pdfOriginal.byteLength, "Retitling keeps the file");
assert.equal((await teacher(`${courseAdmin}/materials/${randomUUID()}`, { method: "PUT", body: { title: bilingual("x", "x") } })).status, 404);
console.log("PASS materials (teacher): plain-text notes, PDF and PNG upload, reorder, edit, wrong type and oversize refused");

// Round 3 (decision 8): the teacher's on-screen preview carries the same kind of stamp students get ("Teacher preview"),
// while the explicit download (?download=1) stays byte-identical to what was uploaded.
const teacherPdf = await teacher(`${courseAdmin}/materials/${pdfMaterial.id}/file`);
assert.equal(teacherPdf.status, 200);
const teacherPdfBytes = await bytes(teacherPdf);
assert(!teacherPdfBytes.equals(pdfOriginal), "The teacher's preview copy is stamped");
assert(pdfText(teacherPdfBytes).includes("Teacher preview") || pdfText(teacherPdfBytes).toLowerCase().includes(Buffer.from("Teacher preview").toString("hex")), "The teacher preview PDF carries the Teacher preview stamp");
assert.deepEqual(await bytes(await teacher(`${courseAdmin}/materials/${pdfMaterial.id}/file?download=1`)), pdfOriginal, "The teacher's download is byte-identical to the upload");
assert.deepEqual(await bytes(await teacher(`${courseAdmin}/materials/${pngMaterial.id}/file?download=1`)), pngOriginal);
const teacherPng = await bytes(await teacher(`${courseAdmin}/materials/${pngMaterial.id}/file`));
assert(!teacherPng.equals(pngOriginal) && teacherPng.subarray(0, 8).equals(pngOriginal.subarray(0, 8)), "The teacher's image preview is a stamped PNG");
assert(!(await bytes(await teacher(`${courseAdmin}/materials/${pdfMaterial.id}/file?stamped=1`))).equals(pdfOriginal), "?stamped=1 still shows what a student receives");
assert.equal((await student(`${courseAdmin}/materials/${pdfMaterial.id}/file`)).status, 403);
assert.equal((await guest(`${courseAdmin}/materials/${pdfMaterial.id}/file`)).status, 401);
const materialUrl = (lessonId, materialId, query = "") => `${api}/course/lessons/${lessonId}/materials/${materialId}/file${query}`;
const studentList = (await json(await student(`${api}/course/lessons/${seedLessonId}/materials`), "Student materials")).materials;
assert.deepEqual(studentList.map((item) => item.id), [pngMaterial.id, note.id, pdfMaterial.id], "An entitled student sees the teacher's order");
assert.equal(studentList.find((item) => item.id === note.id).body.en, "New text");
const stampedPdf = await student(materialUrl(seedLessonId, pdfMaterial.id, "?download=1"));
assert.equal(stampedPdf.status, 200);
assert.match(stampedPdf.headers.get("content-type"), /^application\/pdf\b/);
assert.match(stampedPdf.headers.get("content-disposition"), /^attachment\b/i);
assert.match(stampedPdf.headers.get("cache-control"), /no-store/i);
assert.equal(stampedPdf.headers.get("x-content-type-options"), "nosniff");
const stampedPdfBytes = await bytes(stampedPdf);
assert(!stampedPdfBytes.equals(pdfOriginal), "A student's PDF is re-serialized with a stamp");
assert.match(stampedPdfBytes.toString("latin1", 0, 8), /^%PDF-/);
assert(hasStamp(stampedPdfBytes, enrollment.user.publicId), "The PDF carries the student's public ID");
// Round 3 (decision 8): ID and date/time only. No email and no name anywhere in the student's copy.
{
  const stampedText = pdfText(stampedPdfBytes), local = email.split("@")[0];
  assert(!stampedText.includes(email) && !stampedText.includes(local), "The student's PDF stamp contains no email");
  assert(!stampedPdfBytes.includes(Buffer.from(local, "latin1").toString("hex")) && !stampedPdfBytes.includes(local), "No email local part hides in the PDF bytes");
  assert(stampedText.includes("UTC") || stampedText.toLowerCase().includes(Buffer.from("UTC").toString("hex")), "The PDF stamp carries a UTC time");
}
assert(!hasStamp(pdfOriginal, enrollment.user.publicId));
assert.match((await student(materialUrl(seedLessonId, pdfMaterial.id))).headers.get("content-disposition"), /^inline\b/i, "Viewing is inline");
const stampedPng = await student(materialUrl(seedLessonId, pngMaterial.id, "?download=1"));
assert.equal(stampedPng.status, 200);
assert.match(stampedPng.headers.get("content-security-policy"), /sandbox/);
const stampedPngBytes = await bytes(stampedPng);
assert(!stampedPngBytes.equals(pngOriginal), "A student's image is re-encoded with a stamp");
assert(stampedPngBytes.subarray(0, 8).equals(pngOriginal.subarray(0, 8)), "The copy is still a PNG");
assert(pngOriginal.includes("eXIf") && pngOriginal.includes("SECRETGPS"), "The fixture carries metadata");
assert(!stampedPngBytes.includes("eXIf") && !stampedPngBytes.includes("SECRETGPS"), "EXIF and text metadata are stripped from the student's copy");
assert.equal((await student(materialUrl(seedLessonId, pngMaterial.id, "?viewer=1"))).status, 200, "The viewer copy renders");
assert.equal((await student(materialUrl(seedLessonId, note.id))).status, 404, "A note has no file");
assert.equal((await student(materialUrl(seedLessonId, randomUUID()))).status, 404);
assert.equal((await student(materialUrl(seedLessonId, "not-a-uuid"))).status, 404);
assert.equal((await student(`${api}/course/lessons/${randomUUID()}/materials`)).status, 403, "An unknown lesson leaks nothing");
assert.equal((await guest(`${api}/course/lessons/${seedLessonId}/materials`)).status, 401, "Anonymous visitors get 401");
assert.equal((await guest(materialUrl(seedLessonId, pdfMaterial.id))).status, 401);
assert.equal((await manualStudent(`${api}/course/lessons/${seedLessonId}/materials`)).status, 403, "A second-year student cannot read first-year materials");
assert.equal((await manualStudent(materialUrl(seedLessonId, pdfMaterial.id))).status, 403);
const unpaid = await enroll("Unpaid Student", courses[0]);
assert.equal((await unpaid.request(`${api}/course/lessons/${seedLessonId}/materials`)).status, 403, "A student without access is refused");
assert.equal((await unpaid.request(materialUrl(seedLessonId, pdfMaterial.id))).status, 403);
const otherDraft = await makeLesson("Materials in a draft");
assert.equal((await student(`${api}/course/lessons/${otherDraft.id}/materials`)).status, 403, "A draft lesson's materials are private");
assert.equal((await student(materialUrl(otherDraft.id, pdfMaterial.id))).status, 403);
if (sql) {
  assert.equal(sql(`SELECT count(*) FROM lesson_material WHERE lesson_id='${seedLessonId}'`), "3");
}
// Deleting a material removes the row, closes the gap and removes the file.
const deleted = await json(await sendDelete(teacher, `${courseAdmin}/materials/${note.id}`), "Delete a note");
assert.deepEqual(deleted, { id: note.id, lessonId: seedLessonId });
assert.deepEqual((await listMaterials(seedLessonId)).map((item) => item.position), [1, 2], "Deleting renumbers the rest");
assert.equal((await sendDelete(teacher, `${courseAdmin}/materials/${note.id}`)).status, 404);
assert.equal((await sendDelete(student, `${courseAdmin}/materials/${pdfMaterial.id}`)).status, 403);
await json(await sendDelete(teacher, `${courseAdmin}/materials/${pdfMaterial.id}`), "Delete a PDF");
assert.equal((await student(materialUrl(seedLessonId, pdfMaterial.id))).status, 404, "A deleted file is gone for students");
assert.equal((await teacher(`${courseAdmin}/materials/${pdfMaterial.id}/file`)).status, 404);
await json(await sendDelete(teacher, `${courseAdmin}/materials/${pngMaterial.id}`), "Delete the image");
assert.equal((await listMaterials(seedLessonId)).length, 0);
assert.equal((await lessonRow(seedLessonId)).materialCount, 0);
console.log("PASS student materials: entitled access, stamped PDF and EXIF-free image, 401/403 for guests, other years and unpaid students, deletion");

// Deleting a lesson purges its materials.
const purged = await makeLesson("Lesson with materials");
const purgedNote = (await json(await teacher(`${lessonMaterialsPath(purged.id)}/note`, { body: { title: bilingual("n", "n"), body: bilingual("body", "body") } }), "Note on a doomed lesson", [201])).material;
const purgedPdf = (await json(await putFile(teacher, purged.id, pdfOriginal, "application/pdf"), "PDF on a doomed lesson", [201])).material;
assert.equal((await listMaterials(purged.id)).length, 2);
assert.deepEqual(await json(await removeLesson(teacher, purged.id), "Delete a lesson with materials"), { id: purged.id, storage: "removed" });
assert.equal((await teacher(lessonMaterialsPath(purged.id))).status, 404, "The lesson's material list is gone");
assert.equal((await teacher(`${courseAdmin}/materials/${purgedPdf.id}/file`)).status, 404, "Its file is gone");
assert.equal((await teacher(`${courseAdmin}/materials/${purgedNote.id}`, { method: "PUT", body: { title: bilingual("x", "x"), body: bilingual("x", "x") } })).status, 404);
if (sql) {
  assert.equal(sql(`SELECT count(*) FROM lesson_material WHERE id IN ('${purgedNote.id}','${purgedPdf.id}')`), "0", "No material row survives its lesson");
  assert.equal(sql(`SELECT count(*) FROM media_cleanup WHERE prefix='lessons/${purged.id}/'`), "0", "The storage purge finished");
}
console.log("PASS deleting a lesson purges its materials");

// Round 4 (decision Q6): a small picture is enlarged with a high-quality kernel to about 2000 px on the long side BEFORE the
// stamp is drawn, and the student's copy still carries no email. Metadata stays stripped.
{
  const gradient = (width, height) => {
    const header = Buffer.alloc(13);
    header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 2;
    const stride = width * 3 + 1, raw = Buffer.alloc(stride * height);
    for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) { const at = y * stride + 1 + x * 3; raw[at] = x % 256; raw[at + 1] = y % 256; raw[at + 2] = 128; }
    return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk("IHDR", header),
      pngChunk("tEXt", Buffer.from("Comment\0SECRETGPS-48.8566N", "latin1")), pngChunk("IDAT", deflateSync(raw)), pngChunk("IEND", Buffer.alloc(0))]);
  };
  const dimensions = (buffer) => ({ width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) });
  const small = gradient(400, 300);
  const picture = (await json(await putFile(teacher, seedLessonId, small, "image/png", "titleEn=Small%20picture"), "Upload a 400x300 picture", [201])).material;
  try {
    const copy = await bytes(await student(materialUrl(seedLessonId, picture.id, "?download=1")));
    assert.deepEqual(dimensions(copy), { width: 2000, height: 1500 }, "A 400x300 picture is enlarged to 2000 px on its long side, aspect kept");
    const viewer = await bytes(await student(materialUrl(seedLessonId, picture.id, "?viewer=1")));
    assert.deepEqual(dimensions(viewer), { width: 2000, height: 1500 }, "The viewer copy is enlarged too");
    const local = email.split("@")[0];
    assert(!copy.includes(Buffer.from(email)) && !copy.includes(Buffer.from(local)) && !copy.includes("SECRETGPS"), "The enlarged copy has no email and no metadata");
    assert(!copy.equals(small));
    const teacherView = await bytes(await teacher(`${courseAdmin}/materials/${picture.id}/file`));
    assert.deepEqual(dimensions(teacherView), { width: 2000, height: 1500 }, "The teacher preview is enlarged the same way");
    assert.deepEqual(dimensions(await bytes(await teacher(`${courseAdmin}/materials/${picture.id}/file?download=1`))), { width: 400, height: 300 }, "The teacher's download stays the original");
    console.log(`PASS image enlargement: 400x300 -> ${dimensions(copy).width}x${dimensions(copy).height} (${copy.byteLength} bytes), viewer and teacher preview alike, original download untouched, no email`);
  } finally {
    await sendDelete(teacher, `${courseAdmin}/materials/${picture.id}`);
  }
}

// Leave the temporary lessons and units behind in the state the seed had them.
for (const lessonId of [...everyLesson, otherDraft.id]) await json(await removeLesson(teacher, lessonId), "Delete a placement lesson");
for (const unit of [unitA, unitB, unitC]) await json(await sendDelete(teacher, `${courseAdmin}/units/${unit.id}`), "Delete an empty unit");
const settled = await outlineOf(1);
assert.deepEqual(settled.units.map((unit) => unit.id), yearOne.units.map((unit) => unit.id), "Deleting units restores the original list");
contiguous(settled.units.map((unit) => unit.position), "Positions close up after unit deletes");

// ---- C. Resumable video uploads ------------------------------------------------------------------------------------
const partSize = 32 * 1024 * 1024;
const uploadsFor = (lessonId) => `${teacherLessonsPath}/${lessonId}/uploads`;
const createUploadCall = (request, lessonId, body) => request(uploadsFor(lessonId), { body });
const putPart = async (url, data) => fetch(new URL(url, base), { method: "PUT", body: data, signal: AbortSignal.timeout(120_000) });
const urlsFor = async (lessonId, uploadId, partNumbers) => (await json(await teacher(`${uploadsFor(lessonId)}/${uploadId}/urls`, { body: { partNumbers } }), "Sign parts")).urls;
const uploadStatusOf = async (lessonId, uploadId) => json(await teacher(`${uploadsFor(lessonId)}/${uploadId}`), "Upload status");

const uploadLesson1 = await makeLesson("Resumable upload lesson");
const resumable = uploadsFor(uploadLesson1.id);
assert.equal((await createUploadCall(teacher, uploadLesson1.id, { size: 2 * 1024 ** 3 + 1, mime: "video/mp4" })).status, 422, "More than 2 GiB is refused");
assert.equal((await createUploadCall(teacher, uploadLesson1.id, { size: 11, mime: "video/mp4" })).status, 422, "A file too small to be a video is refused");
assert.equal((await createUploadCall(teacher, uploadLesson1.id, { size: 1.5, mime: "video/mp4" })).status, 422);
assert.equal((await createUploadCall(teacher, uploadLesson1.id, { size: 1000, mime: "image/png" })).status, 422, "A non-video type is refused");
assert.equal((await createUploadCall(teacher, uploadLesson1.id, { size: 1000, mime: "video/mp4", extra: 1 })).status, 422);
assert.equal((await createUploadCall(teacher, randomUUID(), { size: 1000, mime: "video/mp4" })).status, 404, "Unknown lesson");
assert.equal((await createUploadCall(student, uploadLesson1.id, { size: 1000, mime: "video/mp4" })).status, 403, "Students cannot start uploads");
assert.equal((await createUploadCall(guest, uploadLesson1.id, { size: 1000, mime: "video/mp4" })).status, 401);
const phantom = randomUUID();
for (const [request, expected] of [[student, 403], [guest, 401]]) {
  assert.equal((await request(`${resumable}/${phantom}`)).status, expected);
  assert.equal((await request(`${resumable}/${phantom}/urls`, { body: { partNumbers: [1] } })).status, expected);
  assert.equal((await request(`${resumable}/${phantom}/complete`, { body: {} })).status, expected);
  assert.equal((await sendDelete(request, `${resumable}/${phantom}`)).status, expected);
  assert.equal((await sendDelete(request, resumable)).status, expected);
}
assert.equal((await teacher(`${resumable}/${phantom}`)).status, 404, "Unknown upload");
assert.equal((await teacher(`${resumable}/not-a-uuid`)).status, 404);
assert.equal((await lessonRow(uploadLesson1.id)).pendingAsset, null, "Refused starts leave no asset");

// C3. A non-video body that is uploaded in full is refused on completion.
const junk = Buffer.from("This is plain text pretending to be a video, long enough to pass the size check.");
const junkUpload = await json(await createUploadCall(teacher, uploadLesson1.id, { size: junk.byteLength, mime: "video/mp4" }), "Start a junk upload", [201]);
assert.equal(junkUpload.partSize, partSize);
assert.equal(junkUpload.partCount, 1);
const junkUrls = await urlsFor(uploadLesson1.id, junkUpload.uploadId, [1]);
assert.match(junkUrls[1], /^\/media-upload\//, "Signed URLs are relative paths served by the proxy");
assert.equal((await putPart(junkUrls[1], junk)).status, 200);
const junkDone = await json(await teacher(`${resumable}/${junkUpload.uploadId}/complete`, { body: {} }), "Complete the junk upload", [422]);
assert.equal(junkDone.error.code, "upload_invalid_container");
const junkLesson = await lessonRow(uploadLesson1.id);
assert.equal(junkLesson.pendingAsset.status, "failed");
assert.equal(junkLesson.pendingAsset.errorCode, "upload_invalid_container");
assert.equal(junkLesson.pendingAsset.retryable, false, "A failed container check cannot be retried");
assert.equal((await teacher(`${resumable}/${junkUpload.uploadId}`)).status, 404, "The failed upload is closed");

// C5. Storage edges: a tampered signature, and paths the proxy never forwards.
const probe = await json(await createUploadCall(teacher, uploadLesson1.id, { size: junk.byteLength, mime: "video/mp4" }), "Start a probe upload", [201]);
const probeUrls = await urlsFor(uploadLesson1.id, probe.uploadId, [1]);
assert.equal((await json(await teacher(`${resumable}/${probe.uploadId}/urls`, { body: { partNumbers: [2] } }), "Part past the end", [422])).error.code, "upload_part_out_of_range");
for (const bad of [[], [0], [10001], Array.from({ length: 17 }, (_, i) => i + 1), ["1"]]) {
  assert.equal((await teacher(`${resumable}/${probe.uploadId}/urls`, { body: { partNumbers: bad } })).status, 422);
}
const tampered = probeUrls[1].replace(/(X-Amz-Signature=)([0-9a-f]+)/i, (_, key, value) => `${key}${value.slice(0, -1)}${value.endsWith("0") ? "1" : "0"}`);
assert.notEqual(tampered, probeUrls[1], "The signed URL carries a signature to tamper with");
assert.equal((await putPart(tampered, junk)).status, 403, "A tampered signature is refused by storage");
assert.equal((await putPart(probeUrls[1].replace("partNumber=1", "partNumber=2"), junk)).status, 403, "A different part number invalidates the signature");
assert.equal((await fetch(new URL("/media-upload/x", base))).status, 404, "GET /media-upload/x is not routed");
assert.equal((await fetch(new URL("/media-upload/x", base), { method: "PUT", body: junk })).status, 404, "PUT without partNumber and uploadId is not routed");
assert.equal((await fetch(new URL("/media-upload/x?partNumber=1", base), { method: "PUT", body: junk })).status, 404, "PUT without uploadId is not routed");
assert.equal((await fetch(new URL(`${probeUrls[1].split("?")[0]}?uploadId=x`, base), { method: "PUT", body: junk })).status, 404, "PUT without partNumber is not routed");
assert.equal((await fetch(new URL(probeUrls[1], base), { method: "DELETE" })).status, 404, "Only PUT reaches storage");
assert.equal((await fetch(new URL(probeUrls[1], base), { method: "GET" })).status, 404, "A signed URL cannot be read back through the proxy");

// C4. Abort and replacement.
assert.deepEqual(await json(await sendDelete(teacher, `${resumable}/${probe.uploadId}`), "Abort an upload"), { uploadId: probe.uploadId, aborted: true });
assert.equal((await lessonRow(uploadLesson1.id)).pendingAsset, null, "An aborted upload leaves no pending asset");
assert.equal((await teacher(`${resumable}/${probe.uploadId}`)).status, 404);
assert.deepEqual(await json(await sendDelete(teacher, `${resumable}/${probe.uploadId}`), "Abort again"), { uploadId: probe.uploadId, aborted: true }, "Aborting twice is harmless");
const first = await json(await createUploadCall(teacher, uploadLesson1.id, { size: junk.byteLength, mime: "video/mp4" }), "Start the first upload", [201]);
const firstAsset = (await lessonRow(uploadLesson1.id)).pendingAsset;
assert.equal(firstAsset.status, "uploading");
const second = await json(await createUploadCall(teacher, uploadLesson1.id, { size: junk.byteLength, mime: "video/mp4" }), "Start a second upload", [201]);
assert.notEqual(second.uploadId, first.uploadId);
assert.equal((await teacher(`${resumable}/${first.uploadId}`)).status, 404, "Starting again replaces the unfinished upload");
const secondAsset = (await lessonRow(uploadLesson1.id)).pendingAsset;
assert.notEqual(secondAsset.id, firstAsset.id, "The replacement has its own asset");
assert.equal(secondAsset.status, "uploading");
assert.equal((await uploadStatusOf(uploadLesson1.id, second.uploadId)).parts.length, 0);
assert.deepEqual(await json(await sendDelete(teacher, resumable), "Discard every upload of the lesson"), { aborted: 1 });
assert.equal((await lessonRow(uploadLesson1.id)).pendingAsset, null);
assert.deepEqual(await json(await sendDelete(teacher, resumable), "Discard with nothing pending"), { aborted: 0 });
console.log("PASS resumable upload edges: size, type and permission refusals, invalid container, tampered signature, unrouted storage paths, abort and replacement");

// C6. Expiry. Needs database access, which the launcher provides. The sweep is throttled to once a minute, so the
// outcome is verified at the end of the run rather than by waiting here.
const expiryLesson = await makeLesson("Expiring upload lesson");
let expiryChecked = false;
if (sql) {
  const stale = await json(await createUploadCall(teacher, expiryLesson.id, { size: junk.byteLength, mime: "video/mp4" }), "Start an upload that will expire", [201]);
  assert.equal(sql(`UPDATE media_upload SET expires_at=clock_timestamp()-interval '1 hour' WHERE id='${stale.uploadId}' RETURNING 1`).split("\n")[0], "1");
  assert.equal((await json(await teacher(`${uploadsFor(expiryLesson.id)}/${stale.uploadId}`), "An expired upload", [404])).error.code, "upload_expired");
  assert.equal((await json(await teacher(`${uploadsFor(expiryLesson.id)}/${stale.uploadId}/urls`, { body: { partNumbers: [1] } }), "Sign an expired upload", [404])).error.code, "upload_expired");
  assert.equal((await json(await teacher(`${uploadsFor(expiryLesson.id)}/${stale.uploadId}/complete`, { body: {} }), "Complete an expired upload", [404])).error.code, "upload_expired");
  expiryChecked = true;
} else {
  console.log("SKIP upload expiry sweep: ZIAD_SMOKE_COMPOSE is not set, so the database is out of reach");
}

// C2. A real video larger than one part, sent in two parts, converted by the worker and played through the gateway.
function bigVideo() {
  if (!composeBase) return null;
  for (const seconds of [30, 60]) {
    const result = spawnSync(composeBase[0], [...composeBase.slice(1), "exec", "-T", "media-worker", "ffmpeg", "-v", "error",
      "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=24", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100", "-t", String(seconds),
      "-vf", "noise=alls=60:allf=t", "-c:v", "libx264", "-preset", "ultrafast", "-b:v", "12M", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "64k",
      "-movflags", "frag_keyframe+empty_moov+default_base_moof", "-f", "mp4", "pipe:1"],
    { env: composeEnv, maxBuffer: 512 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
    assert.equal(result.status, 0, `ffmpeg in the media worker failed: ${result.stderr?.toString().slice(0, 300)}`);
    if (result.stdout.byteLength > partSize + 1024 * 1024) return result.stdout;
  }
  throw new Error("Could not generate a video larger than one upload part");
}
const large = bigVideo();
if (large) {
  assert(large.byteLength > partSize, "The test video needs at least two parts");
  const big = await json(await createUploadCall(teacher, uploadLesson1.id, { size: large.byteLength, mime: "video/mp4" }), "Start a two-part upload", [201]);
  assert.equal(big.partCount, Math.ceil(large.byteLength / partSize));
  assert(big.partCount >= 2);
  assert.equal(big.partSize, partSize);
  assert.equal((await uploadStatusOf(uploadLesson1.id, big.uploadId)).parts.length, 0);
  const firstUrl = (await urlsFor(uploadLesson1.id, big.uploadId, [1]))[1];
  assert.match(firstUrl, /^\/media-upload\/.+partNumber=1/);
  const sentFirst = await putPart(firstUrl, large.subarray(0, partSize));
  assert.equal(sentFirst.status, 200, "Part 1 reaches storage through the proxy");
  const partial = await uploadStatusOf(uploadLesson1.id, big.uploadId);
  assert.deepEqual(partial.parts.map((part) => [part.partNumber, part.size]), [[1, partSize]], "The status lists exactly part 1");
  const early = await json(await teacher(`${resumable}/${big.uploadId}/complete`, { body: {} }), "Complete too early", [422]);
  assert.equal(early.error.code, "upload_incomplete");
  assert.equal((await lessonRow(uploadLesson1.id)).pendingAsset.status, "uploading", "An early complete leaves the upload resumable");
  const restUrls = await urlsFor(uploadLesson1.id, big.uploadId, Array.from({ length: big.partCount - 1 }, (_, i) => i + 2));
  for (let part = 2; part <= big.partCount; part += 1) {
    const sent = await putPart(restUrls[part], large.subarray((part - 1) * partSize, Math.min(large.byteLength, part * partSize)));
    assert.equal(sent.status, 200, `Part ${part} reaches storage`);
  }
  const full = await uploadStatusOf(uploadLesson1.id, big.uploadId);
  assert.deepEqual(full.parts.map((part) => part.partNumber), Array.from({ length: big.partCount }, (_, i) => i + 1));
  const completing = await json(await teacher(`${resumable}/${big.uploadId}/complete`, { body: {} }), "Complete the upload", [202]);
  assert(["queued", "processing", "ready"].includes(completing.lesson.pendingAsset.status));
  assert.equal(completing.lesson.pendingAsset.sizeBytes, large.byteLength);
  assert.equal((await teacher(`${resumable}/${big.uploadId}`)).status, 404, "A completed upload is closed");
  const seenProgress = [];
  let converted;
  for (let attempt = 0; attempt < 600; attempt += 1) {
    converted = await lessonRow(uploadLesson1.id);
    const { status, progress } = converted.pendingAsset ?? {};
    if (typeof progress === "number" && seenProgress.at(-1) !== progress) seenProgress.push(progress);
    if (["ready", "failed"].includes(status)) break;
    await delay(300);
  }
  assert.equal(converted.pendingAsset?.status, "ready", `The worker did not prepare the multipart video (${converted.pendingAsset?.errorCode ?? converted.pendingAsset?.status})`);
  assert(seenProgress.every((value, index) => Number.isInteger(value) && value >= 0 && value <= 100 && (index === 0 || value >= seenProgress[index - 1])),
    `Progress never moves backwards (${seenProgress})`);
  assert(converted.pendingAsset.durationMs > 20_000, "The converted video keeps its length");
  assert.equal((await student(`${api}/playback/lease`, { body: { lessonId: uploadLesson1.id } })).status, 403, "A ready draft stays private");
  await json(await teacher(`${teacherLessonsPath}/${uploadLesson1.id}/publish`, { body: {} }), "Publish the multipart video");
  const bigLease = await json(await student(`${api}/playback/lease`, { body: { lessonId: uploadLesson1.id } }), "Lease the multipart lesson");
  const bigManifest = await student(bigLease.url);
  assert.equal(bigManifest.status, 200, "The gateway serves the playlist");
  assert.match(await bigManifest.text(), /^#EXTM3U/);
  assert.equal((await guest(bigLease.url)).status, 401);
  console.log(`PASS resumable video upload: ${(large.byteLength / 1048576).toFixed(1)} MiB in ${big.partCount} parts, early complete 422, resumed to 202, worker progress samples [${seenProgress}] then ready, gateway playlist served`);
  await json(await removeLesson(teacher, uploadLesson1.id), "Delete the multipart lesson");
} else {
  console.log("SKIP multipart video: ZIAD_SMOKE_COMPOSE is not set, so no test video can be generated");
  await json(await removeLesson(teacher, uploadLesson1.id), "Delete the upload lesson");
}
console.log("INFO legacy single-request upload of the fixture is covered above (private upload, FFmpeg, publication)");

const directoryPath = `${api}/admin/students`;
const profilePath = `${directoryPath}/${encodeURIComponent(enrollment.user.publicId)}/access`;
assert.equal((await guest(`${directoryPath}?q=Smoke`)).status, 401);
assert.equal((await student(profilePath)).status, 403);
assert.equal((await student(profilePath, { body: { action: "revoke", expectedVersion: "0" } })).status, 403);
for (const query of [enrollment.user.publicId, "Smoke Student", email.toUpperCase()]) {
  const found = (await json(await teacher(`${directoryPath}?${new URLSearchParams({ q: query })}`), "Find student in directory")).students;
  assert(found.some((item) => item.publicId === enrollment.user.publicId && item.email === email));
}
const secondYear = (await json(await teacher(`${directoryPath}?year=2&status=active`), "Filter directory by year and status")).students;
// Round 4 adds one paid second-year student (round3.s5, used to prove the picker and the audience are year-scoped).
assert.deepEqual(secondYear.map((item) => item.publicId).sort(), [manualId, round3.s5.publicId].sort());
const beforeAccess = await json(await teacher(profilePath), "Current student access");
assert.equal(beforeAccess.student.access, "active");
assert.equal(beforeAccess.history.length, 0, "Payment ledger and manual-access audit are independent");
// One stream at a time: later leases of this student superseded the first one, so a fresh lease (and its segment) is used here.
const liveLease = await json(await student(`${api}/playback/lease`, { body: { lessonId: lease.lessonId } }), "Fresh lease before revoking");
const liveVariant = new URL((await (await student(liveLease.url)).text()).split(/\r?\n/).find((line) => line && !line.startsWith("#")), new URL(liveLease.url, base));
const liveSegment = new URL((await (await student(liveVariant)).text()).split(/\r?\n/).find((line) => line && !line.startsWith("#")), liveVariant);
assert.equal((await student(liveSegment, { headers: { Range: "bytes=0-127" } })).status, 206);
const originalProgress = (await json(await student(`${api}/lessons/${lease.lessonId}/progress`, { body: {
  leaseId: liveLease.leaseId, positionSeconds: 3, ranges: [{ start: 0, end: 3 }],
} }), "Save seed lesson progress before revoking")).progress;
assert(originalProgress.watchedSeconds >= 3);

const revoke = { action: "revoke", expectedVersion: beforeAccess.student.version, reason: "Synthetic access review" };
let revokeKey = randomUUID();
let revoked;
if (browserPackage) {
  const browser = await launchSmokeBrowser();
  try {
    const context = await browser.newContext({ locale: "en", viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    await context.addCookies(teacher.browserCookies());
    const teacherPage = await context.newPage();
    await teacherPage.goto(new URL("/en/teacher", base).href);
    await teacherPage.getByRole("button", { name: "Students and access" }).tap();
    await teacherPage.getByRole("searchbox", { name: "Name, email or student ID" }).fill(enrollment.user.publicId);
    await teacherPage.getByRole("button", { name: "Search students" }).tap();
    await teacherPage.getByRole("button", { name: `Manage access for Smoke Student (${enrollment.user.publicId})` }).tap();
    await teacherPage.getByRole("combobox", { name: "Access action" }).selectOption("revoke");
    await teacherPage.getByLabel("Reason (optional)").fill(revoke.reason);
    await teacherPage.getByRole("button", { name: "Review change" }).tap();
    const changed = teacherPage.waitForResponse((response) => response.request().method() === "POST" && new URL(response.url()).pathname === profilePath);
    await teacherPage.getByRole("button", { name: "Confirm change" }).tap();
    const response = await changed;
    revokeKey = await response.request().headerValue("idempotency-key");
    assert.match(revokeKey, /^[0-9a-f-]{36}$/);
    assert.equal(response.status(), 201);
    revoked = await response.json();
    await teacherPage.getByRole("status").filter({ hasText: "Access change recorded." }).waitFor();
    assert(await teacherPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "Student access console fits a phone");
    mkdirSync(".artifacts", { recursive: true });
    await teacherPage.screenshot({ path: ".artifacts/student-access-mobile.png", fullPage: true, animations: "disabled" });
    const studentContext = await browser.newContext({ locale: "en" });
    await studentContext.addCookies(student.browserCookies());
    const studentPage = await studentContext.newPage();
    await studentPage.goto(new URL("/en/learn/account", base).href);
    await studentPage.getByText("Course access was revoked.", { exact: false }).waitFor();
    await studentPage.goto(new URL("/en/learn/lessons", base).href);
    await studentPage.getByRole("heading", { name: "Renew to watch", exact: true }).or(
      studentPage.getByRole("heading", { name: "Your lessons unlock after payment", exact: true })).waitFor();
    assert.equal(await studentPage.locator("ol.st-list a.st-row").count(), 0, "A revoked student sees no lesson links");
    assert.equal(await studentPage.getByRole("button", { name: "Open lesson" }).count(), 0);
    console.log("PASS teacher revoked an active student's access from the mobile-size Chromium UI");
  } finally {
    await browser.close();
  }
}

const mutateAccess = (body, key = randomUUID()) => teacher(profilePath, { body, headers: { "Idempotency-Key": key } });
revoked ??= await json(await mutateAccess(revoke, revokeKey), "Revoke current access", [201]);
assert.equal(revoked.student.access, "revoked");
assert.equal(revoked.history[0].before.access, "active");
const replayedRevoke = await json(await mutateAccess(revoke, revokeKey), "Replay identical revocation");
assert.equal(replayedRevoke.eventId, revoked.eventId);
assert.equal(replayedRevoke.history.length, 1, "Replay creates no duplicate audit row");
assert.equal((await mutateAccess({ ...revoke, reason: "Different reason" }, revokeKey)).status, 409);
const stale = await json(await mutateAccess({ action: "renew", expectedVersion: beforeAccess.student.version }), "Stale access update", [409]);
assert.equal(stale.error.code, "access_changed");
assert.equal((await student(learningPath)).status, 403);
assert.equal((await student(`${api}/lessons`)).status, 403);
assert.equal((await student(`${api}/playback/lease`, { body: {} })).status, 403);
assert.equal((await student(liveLease.url)).status, 403);
assert.equal((await student(`${api}/course/lessons/${lease.lessonId}/materials`)).status, 403, "Revocation also closes lesson materials");
assert.equal((await student(liveSegment, { headers: { Range: "bytes=0-127" } })).status, 403);
assert.equal((await json(await student(`${api}/me`), "Read revoked student account")).user.access, "revoked");
assert.equal((await manualStudent(walkInLease.url)).status, 200, "Revocation has no effect on another student's lease");

const granted = await json(await mutateAccess({ action: "grant", expectedVersion: revoked.student.version }), "Restore course access", [201]);
assert.equal(granted.student.access, "active");
const newLease = await json(await student(`${api}/playback/lease`, { body: {} }), "Mint a replacement lease");
assert.notEqual(newLease.leaseId, liveLease.leaseId);
assert.equal((await student(liveLease.url)).status, 403, "The former lease remains revoked after access returns");
assert.equal((await student(newLease.url)).status, 200);

const renewed = await json(await mutateAccess({ action: "renew", expectedVersion: granted.student.version }), "Renew existing access", [201]);
assert.equal(Date.parse(renewed.student.expiresAt) - Date.parse(granted.student.expiresAt), 30 * 86_400_000);
const extend = { action: "extend", days: 7, expectedVersion: renewed.student.version };
const [extensionA, extensionB] = await Promise.all([mutateAccess(extend), mutateAccess(extend)]);
assert.deepEqual([extensionA.status, extensionB.status].sort(), [201, 409], "Distinct concurrent changes cannot extend access twice");
const extended = await json(extensionA.status === 201 ? extensionA : extensionB, "Extend active access", [201]);
assert.equal(Date.parse(extended.student.expiresAt) - Date.parse(renewed.student.expiresAt), 7 * 86_400_000);

const suspended = await json(await mutateAccess({ action: "suspend", expectedVersion: extended.student.version }), "Suspend a student account", [201]);
assert.equal(suspended.student.status, "suspended");
const suspendedResults = (await json(await teacher(`${directoryPath}?year=1&status=suspended`), "Find the suspended first-year account")).students;
assert.deepEqual(suspendedResults.map((item) => item.publicId), [enrollment.user.publicId]);
assert.equal(suspended.student.expiresAt, extended.student.expiresAt, "Account restrictions preserve subscription history");
assert.equal((await student(`${api}/lessons`)).status, 401, "Suspension clears the student's active session");
assert.equal((await signIn(client(), { email, password })).status, 403, "Suspended student cannot open a new session");
const banned = await json(await mutateAccess({ action: "ban", expectedVersion: suspended.student.version }), "Ban a suspended student", [201]);
assert.equal(banned.student.status, "banned");
assert.equal((await signIn(client(), { email, password })).status, 403, "Banned student cannot open a new session");
const active = await json(await mutateAccess({ action: "reactivate", expectedVersion: banned.student.version }), "Reactivate a banned student", [201]);
assert.equal(active.student.status, "active");
assert.equal(active.history.length, 7);
assert.equal((await student(`${api}/lessons`)).status, 401, "Reactivation leaves the old session invalid");
await json(await signIn(student, { email, password }), "New session after reactivation");
assert.equal((await student(newLease.url)).status, 403, "An old session's playback URL stays invalid");
const preserved = await json(await student(learningPath), "Read learning history after reactivation");
assert(preserved.submissions.some((item) => item.id === submission.id && item.score === 94));
const lessonHistory = (await json(await student(`${api}/lessons`), "Read lesson progress after reactivation")).lessons;
assert(lessonHistory.some((item) => item.id === lease.lessonId && item.progress.watchedSeconds >= originalProgress.watchedSeconds));
console.log("PASS audited access grant, renewal, extension, revocation, suspension, ban and reactivation preserve grades and progress");

// The upload expiry sweep runs at most once a minute and only when the teacher lesson list is read. The upload was
// expired earlier in the run, so by now a sweep has normally happened; poll the list briefly in case it has not.
if (expiryChecked) {
  let swept;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    swept = (await lessonRow(expiryLesson.id)).pendingAsset;
    if (swept?.status === "failed") break;
    await delay(2000);
  }
  assert.equal(swept?.status, "failed", "The expiry sweep marks the abandoned upload failed");
  assert.equal(swept.errorCode, "upload_interrupted");
  assert.equal(sql(`SELECT count(*) FROM media_upload WHERE lesson_id='${expiryLesson.id}'`), "0", "The sweep removes the upload record");
  assert.equal(sql("SELECT count(*) FROM media_upload"), "0", "No upload record is left anywhere");
  console.log("PASS expired resumable upload is swept: asset failed with upload_interrupted");
}
await json(await removeLesson(teacher, expiryLesson.id), "Delete the expiry lesson");

// ---- Round 3: cancel a video upload at any stage (decision 7) --------------------------------------------------------
{
  const cancelPath = (lessonId) => `${teacherLessonsPath}/${lessonId}/cancel-upload`;
  const lesson = await makeLesson("Cancel while converting");
  const idle = await makeLesson("Cancel with nothing pending");
  assert.equal((await teacher(cancelPath(idle.id), { body: {} })).status, 409, "Nothing pending: nothing to cancel");
  assert.equal((await student(cancelPath(lesson.id), { body: {} })).status, 403, "Students cannot cancel an upload");
  assert.equal((await guest(cancelPath(lesson.id), { body: {} })).status, 401);
  assert.equal((await teacher(cancelPath(randomUUID()), { body: {} })).status, 404, "An unknown lesson is a 404");
  assert.equal((await teacher(cancelPath("not-a-uuid"), { body: {} })).status, 404);
  // 1) cancel during the upload itself
  const hold = await makeLesson("Cancel during upload");
  const partial = await json(await createUploadCall(teacher, hold.id, { size: junk.byteLength, mime: "video/mp4" }), "Start an upload to cancel", [201]);
  assert.equal((await lessonRow(hold.id)).pendingAsset.status, "uploading");
  const duringUpload = await json(await teacher(cancelPath(hold.id), { body: {} }), "Cancel while uploading");
  assert.equal(duringUpload.stage, "uploading"); assert.equal(duringUpload.hasVideo, false);
  assert.equal((await lessonRow(hold.id)).pendingAsset, null, "The lesson has no pending video after the cancel");
  assert.equal((await teacher(`${uploadsFor(hold.id)}/${partial.uploadId}`)).status, 404, "The upload session is closed");
  if (sql) assert.equal(sql(`SELECT count(*) FROM media_asset WHERE lesson_id='${hold.id}'`), "0");
  // 2) cancel after every byte arrived: queued or processing, the worker stops its FFmpeg
  if (large) {
    const big = await json(await createUploadCall(teacher, lesson.id, { size: large.byteLength, mime: "video/mp4" }), "Start the upload that will be canceled mid-conversion", [201]);
    const urls = await urlsFor(lesson.id, big.uploadId, Array.from({ length: big.partCount }, (_, i) => i + 1));
    for (let part = 1; part <= big.partCount; part += 1) {
      assert.equal((await putPart(urls[part], large.subarray((part - 1) * partSize, Math.min(large.byteLength, part * partSize)))).status, 200);
    }
    await json(await teacher(`${uploadsFor(lesson.id)}/${big.uploadId}/complete`, { body: {} }), "Complete before canceling", [202]);
    let stage = null;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      stage = (await lessonRow(lesson.id)).pendingAsset?.status;
      if (stage === "processing" || stage === "ready" || stage === "failed") break;
      await delay(150);
    }
    const slow = stage === "processing" ? 1 : 0;
    const canceled = await json(await teacher(cancelPath(lesson.id), { body: {} }), "Cancel while converting");
    assert(["queued", "processing", "ready"].includes(canceled.stage), `canceled at ${canceled.stage}`);
    assert.equal(canceled.hasVideo, false); assert.equal(canceled.storage, "removed");
    assert.equal((await lessonRow(lesson.id)).pendingAsset, null);
    assert.equal((await teacher(cancelPath(lesson.id), { body: {} })).status, 409, "A second cancel finds nothing");
    if (sql) {
      let left = "?";
      for (let attempt = 0; attempt < 30; attempt += 1) {
        left = sql(`SELECT (SELECT count(*) FROM media_asset WHERE lesson_id='${lesson.id}')||'/'||(SELECT count(*) FROM media_job j JOIN media_asset a ON a.id=j.asset_id WHERE a.lesson_id='${lesson.id}')||'/'||(SELECT count(*) FROM media_upload WHERE lesson_id='${lesson.id}')`);
        if (left === "0/0/0") break;
        await delay(1000);
      }
      assert.equal(left, "0/0/0", "No asset, job or upload row survives the cancel");
      // The worker must not resurrect it: it has had time to see the job disappear.
      await delay(6000);
      assert.equal(sql(`SELECT count(*) FROM media_asset WHERE lesson_id='${lesson.id}'`), "0", "The worker did not recreate the asset");
    }
    console.log(`PASS cancel upload: refused for students/guests/idle/unknown lessons, removed while uploading and while ${canceled.stage}${slow ? " (worker was converting)" : ""}, rows and storage gone, second cancel 409`);
  } else {
    console.log("SKIP cancel while converting: ZIAD_SMOKE_COMPOSE is not set, so no test video can be generated");
  }
  // 3) a published video is never touched by a cancel: a replacement can be canceled while the published one keeps playing
  assert.equal((await teacher(cancelPath(seedLessonId), { body: {} })).status, 409, "A lesson with only a published video has nothing to cancel");
  const stillPlays = await student(`${api}/playback/lease`, { body: { lessonId: seedLessonId } });
  assert([200, 403].includes(stillPlays.status), "The seeded lesson stays reachable after a refused cancel");
  for (const id of [lesson.id, idle.id, hold.id]) await json(await removeLesson(teacher, id), "Delete the cancel lesson", [200]);
  console.log("PASS cancel upload on a published-only lesson is refused (409) and the published video is untouched");
}

// ---- Round 3: the summary of a student with payments, receipts and watch progress ---------------------------------------------
{
  const publicId = enrollment.user.publicId;
  const summary = await json(await teacher(`${api}/admin/students/${encodeURIComponent(publicId)}/summary`), "Summary of the main student");
  const flat = JSON.stringify(summary);
  assert(!flat.includes("Synthetic smoke payment") && !flat.includes("Synthetic yearly payment"), "Payment references never reach the summary");
  assert(!flat.includes("%PDF") && !/"receipt"/.test(flat) && !flat.includes("receiptKey"), "No receipt bytes or storage keys in the summary");
  assert(summary.payments.length >= 1 && summary.payments.every((claim) => typeof claim.hasReceipt === "boolean" && !("reference" in claim) && !("receiptKey" in claim)), "Payments list shows facts only");
  assert(summary.payments.some((claim) => claim.hasReceipt), "The student's receipt is only flagged, never included");
  assert(summary.video.units.flatMap((unit) => unit.lessons).some((entry) => entry.started), "Watch progress appears");
  assert(summary.assessments.rows.some((entry) => entry.status === "graded"), "Graded work appears");
  assert(summary.support.tickets.some((entry) => entry.messages.length >= 2), "The private support thread appears");
  assert(Date.parse(summary.generatedAt) > Date.now() - 60_000);
  console.log("PASS summary of the paying student: progress, grades and tickets present; payment references and receipt bytes absent");
}
