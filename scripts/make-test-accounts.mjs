// Creates 15 verified synthetic student accounts on the local stack and writes .local/TEST-ACCOUNTS.md.
// Usage: node scripts/make-test-accounts.mjs   (stack must be running; uses Mailpit for the email codes)
import { randomInt, randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const base = `http://localhost:${process.env.ZIAD_PORT ?? 8088}`;
const mail = `http://localhost:${process.env.ZIAD_MAIL_PORT ?? 8025}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
const chunk = () => Array.from({ length: 4 }, () => alphabet[randomInt(alphabet.length)]).join("");
const password = () => `Room-${chunk()}-${chunk()}`;

// year: 1-3 or null (account chooses later); pay: claim method or null; plan
const people = [
  ["Omar Hassan", 1, "instapay", "monthly"], ["Mariam Adel", 1, "vodafone_cash", "monthly"], ["Youssef Kamal", 1, "instapay", "yearly"],
  ["Salma Farouk", 1, "vodafone_cash", "monthly"], ["Karim Nabil", 1, null],
  ["Nour Ibrahim", 2, "instapay", "monthly"], ["Hana Mostafa", 2, "vodafone_cash", "yearly"], ["Ali Sherif", 2, "instapay", "monthly"],
  ["Farida Samir", 2, "instapay", "monthly"], ["Ziad Tarek", 2, null],
  ["Laila Mahmoud", 3, "vodafone_cash", "monthly"], ["Adham Reda", 3, "instapay", "monthly"], ["Jana Wael", 3, null],
  ["Seif Ayman", null, null], ["Malak Hany", null, null],
];

async function call(path, { body, cookie, headers = {} } = {}) {
  for (;;) {
    const r = await fetch(base + path, {
      method: body ? "POST" : "GET",
      headers: { Origin: base, "Content-Type": "application/json", ...(cookie?.value ? { Cookie: cookie.value } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (r.status === 429 && path.startsWith("/api/auth")) {
      const wait = Number(r.headers.get("retry-after") ?? 30);
      console.log(`  rate limit: waiting ${wait} s`);
      await sleep((wait + 1) * 1000);
      continue;
    }
    if (cookie) {
      const jar = new Map((cookie.value ?? "").split("; ").filter(Boolean).map((c) => [c.split("=")[0], c]));
      for (const c of r.headers.getSetCookie()) { const v = c.split(";")[0]; v.endsWith("=") ? jar.delete(v.split("=")[0]) : jar.set(v.split("=")[0], v); }
      cookie.value = [...jar.values()].join("; ");
    }
    const text = await r.text(); let json; try { json = JSON.parse(text); } catch { json = text; }
    return { status: r.status, json };
  }
}

async function otpFor(email) {
  for (let i = 0; i < 40; i++) {
    const { messages } = await (await fetch(`${mail}/api/v1/messages`)).json();
    const m = (messages ?? []).find((x) => x.To.some((a) => a.Address === email));
    if (m) return (await (await fetch(`${mail}/api/v1/message/${m.ID}`)).json()).Text.match(/Verification code:\s*(\d{6})/)[1];
    await sleep(500);
  }
  throw new Error(`no verification email for ${email}`);
}

const courses = (await call("/api/v1/courses")).json;
const list = Array.isArray(courses) ? courses : courses.courses;
const stamp = new Date().toISOString().slice(0, 10).replaceAll("-", "");
const rows = [];
for (const [index, [name, year, method, plan]] of people.entries()) {
  const n = String(index + 1).padStart(2, "0");
  const email = `test${n}.${stamp}@ziad.test`;
  const pass = password();
  const cookie = { value: "" };
  const up = await call("/api/auth/sign-up/email", { body: { name: `${name} Test`, email, password: pass }, cookie });
  if (up.status >= 400) throw new Error(`${email} sign-up ${up.status} ${JSON.stringify(up.json)}`);
  const v = await call("/api/auth/email-otp/verify-email", { body: { email, otp: await otpFor(email) }, cookie });
  if (v.status >= 400) throw new Error(`${email} verify ${v.status}`);
  const s = await call("/api/auth/sign-in/email", { body: { email, password: pass }, cookie });
  if (s.status >= 400) throw new Error(`${email} sign-in ${s.status}`);
  let publicId = "—", state = "No year chosen yet";
  const course = year ? list.find((c) => c.year === year) : null;
  if (course) {
    const p = await call("/api/v1/profile", { body: { courseId: course.id }, cookie });
    if (p.status >= 400) throw new Error(`${email} profile ${p.status}`);
    publicId = p.json.user.publicId;
    state = "Unpaid";
    if (method) {
      const claim = { method, reference: `TEST ${n} demo payment`, ...(plan === "yearly" ? { plan, expectedPriceMinor: course.yearlyPriceMinor } : {}) };
      const c = await call("/api/v1/claims", { body: claim, cookie, headers: { "Idempotency-Key": randomUUID() } });
      if (c.status >= 400) throw new Error(`${email} claim ${c.status} ${JSON.stringify(c.json)}`);
      state = `Payment pending (${plan}, ${method === "instapay" ? "InstaPay" : "Vodafone Cash"})`;
    }
  } else {
    const me = await call("/api/v1/me", { cookie });
    publicId = me.json?.user?.publicId ?? "—";
  }
  rows.push({ n, name, email, pass, year: year ?? "—", publicId, state });
  console.log(`${n} ${publicId} year ${year ?? "-"} · ${state}`);
}

const out = resolve(root, ".local/TEST-ACCOUNTS.md");
const lines = [
  "# Test student accounts", "",
  `Created ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC on ${base}. Synthetic people, \`@ziad.test\` addresses (no real inbox; codes arrive in Mailpit at ${mail}).`,
  "Keep this file private. Sign in at " + `${base}/en/learn` + ". Students cannot change these passwords; the teacher can reset them in Students and access.", "",
  "To activate a pending student: Teacher console → Payments → approve the claim. To activate an unpaid one: Payments → Record an in-person payment → enter the Student ID.", "",
  "| # | Name | Email | Password | Year | Student ID | State at creation |", "|---|---|---|---|---|---|---|",
  ...rows.map((r) => `| ${r.n} | ${r.name} | ${r.email} | \`${r.pass}\` | ${r.year} | ${r.publicId} | ${r.state} |`), "",
];
writeFileSync(out, lines.join("\n"), { mode: 0o600 });
console.log(`\nWrote ${out}`);
