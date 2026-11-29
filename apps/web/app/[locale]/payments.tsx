"use client";

import { Check, Pencil, X } from "lucide-react";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { ApiError, get, patch, post, type Claim, type Method, type Plan } from "../../lib/api";
import { localized, type Locale } from "../../lib/content";
import { useConfirm } from "./confirm-dialog";
import "./payments-ui.css";

export const methods: { value: Method; en: string; ar: string }[] = [
  { value: "instapay", en: "InstaPay", ar: "إنستاباي" },
  { value: "vodafone_cash", en: "Vodafone Cash", ar: "فودافون كاش" },
  { value: "in_person", en: "Pay in person", ar: "الدفع في السنتر" },
];

export function methodLabel(locale: Locale, method: Method) {
  const option = methods.find((item) => item.value === method);
  return option?.[locale] ?? method;
}

export function statusLabel(locale: Locale, status: string) {
  const translation: Record<string, [string, string]> = {
    pending: ["Waiting for confirmation", "بانتظار التأكيد"],
    approved: ["Approved", "تم التأكيد"],
    rejected: ["Rejected", "مرفوض"],
    clarification: ["Clarification requested", "مطلوب توضيح"],
    needs_clarification: ["Clarification requested", "مطلوب توضيح"],
    clarification_requested: ["Clarification requested", "مطلوب توضيح"],
    clarified: ["Clarification requested", "مطلوب توضيح"],
  };
  const labels = translation[status];
  return labels ? localized(locale, ...labels) : status;
}

const receiptTypes = ["image/png", "image/jpeg", "image/webp", "application/pdf"];
const maxReceiptSize = 4 * 1024 * 1024;

export function currency(locale: Locale, minor: number) {
  return new Intl.NumberFormat(locale === "ar" ? "ar-EG" : "en-EG", { style: "currency", currency: "EGP", maximumFractionDigits: 2 }).format(minor / 100);
}

export function dateTime(locale: Locale, value: string) {
  return new Intl.DateTimeFormat(locale === "ar" ? "ar-EG" : "en-GB", {
    timeZone: "Africa/Cairo", dateStyle: "medium", timeStyle: "short",
  }).format(new Date(value));
}

const planHours: Record<Plan, number> = { monthly: 720, yearly: 8760 };

export function planName(locale: Locale, plan: Plan) {
  return plan === "yearly" ? localized(locale, "Yearly", "سنوي") : localized(locale, "Monthly", "شهري");
}

export function planLength(locale: Locale, plan: Plan) {
  return plan === "yearly" ? localized(locale, "365 days", "٣٦٥ يوم") : localized(locale, "30 days", "٣٠ يوم");
}

export function planLabel(locale: Locale, plan: Plan) {
  return `${planName(locale, plan)} · ${planLength(locale, plan)}`;
}

/** The access end date an approval will produce: it stacks on any access that is still running. */
export function projectedEnd(currentEnd: string | null, plan: Plan, now = Date.now()) {
  const running = currentEnd ? Date.parse(currentEnd) : 0;
  return new Date(Math.max(now, Number.isFinite(running) ? running : 0) + planHours[plan] * 3_600_000).toISOString();
}

export function daysLeft(expiresAt: string, now = Date.now()) {
  return Math.max(0, Math.ceil((Date.parse(expiresAt) - now) / 86_400_000));
}

export function daysText(locale: Locale, days: number) {
  const n = new Intl.NumberFormat(locale === "ar" ? "ar-EG" : "en-GB").format(days);
  if (locale === "en") return `${n} ${days === 1 ? "day" : "days"}`;
  if (days === 1) return "يوم واحد";
  if (days === 2) return "يومين";
  return `${n} ${days >= 3 && days <= 10 ? "أيام" : "يوم"}`;
}

function claimPath(claimId: string, teacher = false) {
  return `/api/v1/${teacher ? "admin/" : ""}claims/${encodeURIComponent(claimId)}`;
}

export function uploadReceipt(claimId: string, file: File) {
  return get(`${claimPath(claimId)}/receipt`, {
    method: "PUT", headers: { "Content-Type": file.type }, body: file,
  });
}

export function receiptIssue(locale: Locale, file: File) {
  if (!file.size || !receiptTypes.includes(file.type)) {
    return localized(locale, "Choose a PNG, JPEG, WebP or PDF receipt.", "اختار إيصال بصيغة PNG أو JPEG أو WebP أو PDF.");
  }
  if (file.size > maxReceiptSize) return localized(locale, "The receipt must be 4 MB or smaller.", "حجم الإيصال لازم يكون ٤ ميجابايت أو أقل.");
  return "";
}

export function ReceiptField({ locale, required = false, disabled = false, label }: { locale: Locale; required?: boolean; disabled?: boolean; label?: string }) {
  const helpId = useId();
  const t = (en: string, ar: string) => localized(locale, en, ar);
  return <div>
    <label>
      {label ?? (required ? t("Receipt", "الإيصال") : t("Receipt (optional)", "الإيصال (اختياري)"))}
      <input type="file" name="receipt" accept={receiptTypes.join(",")} aria-describedby={helpId} required={required} disabled={disabled} />
    </label>
    <small id={helpId} className="form-help">{t("PNG, JPEG, WebP or PDF · up to 4 MB", "PNG أو JPEG أو WebP أو PDF · حتى ٤ ميجابايت")}</small>
  </div>;
}

export function DuplicateBadge({ locale, claim }: { locale: Locale; claim: Claim }) {
  const t = (en: string, ar: string) => localized(locale, en, ar);
  if (!claim.duplicateOf?.length) return null;
  return <div className="dup-badge" role="note">
    <strong>{t("Possible duplicate receipt", "إيصال مكرر محتمل")}</strong>
    <span>{t("The same receipt picture was used on:", "نفس صورة الإيصال استُخدمت في:")}</span>
    <ul>{claim.duplicateOf.map((other) => <li key={other.claimId}>
      <a className="text-link" href={`#claim-${other.claimId}`}><bdi>{other.studentPublicId}</bdi></a> · <bdi>{other.studentName}</bdi> · {statusLabel(locale, other.status)} · <bdi>{dateTime(locale, other.createdAt)}</bdi>
    </li>)}</ul>
    <small>{t("Warning only. You decide whether to approve.", "تنبيه فقط. القرار ليك في القبول.")}</small>
  </div>;
}

export function ClaimDetails({ locale, claim, teacher = false }: { locale: Locale; claim: Claim; teacher?: boolean }) {
  const t = (en: string, ar: string) => localized(locale, en, ar);
  return <>
    {teacher && <DuplicateBadge locale={locale} claim={claim} />}
    {claim.reference && <p>{t("Reference", "رقم العملية")} <bdi>{claim.reference}</bdi></p>}
    {claim.hasReceipt && <a className="text-link" href={`${claimPath(claim.id, teacher)}/receipt`} target="_blank" rel="noreferrer">{t("View receipt", "اعرض الإيصال")}</a>}
    {claim.editedAt && <p className="claim-edited">{teacher ? t("Edited by student", "عدّله الطالب") : t("You edited the details", "عدّلت البيانات")} · <bdi>{dateTime(locale, claim.editedAt)}</bdi></p>}
    {claim.status === "rejected" && claim.rejectionReason && <p className="pay-reason"><strong>{t("Reason", "السبب")}</strong><bdi>{claim.rejectionReason}</bdi></p>}
    {(claim.note || claim.response) && <div className="claim-exchange">
      {claim.note && <p><strong>{t("Teacher’s request", "طلب المدرّس")}</strong><bdi>{claim.note}</bdi></p>}
      {claim.response && <p><strong>{teacher ? t("Student’s response", "رد الطالب") : t("Your response", "ردّك")}</strong><bdi>{claim.response}</bdi></p>}
    </div>}
  </>;
}

export function StudentClaimTools({ locale, claim, refresh, disabled = false }: { locale: Locale; claim: Claim; refresh: () => Promise<void>; disabled?: boolean }) {
  const t = (en: string, ar: string) => localized(locale, en, ar);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [feedback, setFeedback] = useState("");
  const awaitingReview = claim.status === "pending" || claim.status === "clarification_requested";

  async function attach(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const file = new FormData(form).get("receipt");
    if (!(file instanceof File)) return;
    const issue = receiptIssue(locale, file);
    if (issue) { setError(issue); return; }
    setBusy(true);
    setFeedback("");
    setError("");
    try {
      await uploadReceipt(claim.id, file);
      form.reset();
      setFeedback(t("Receipt attached.", "تم إرفاق الإيصال."));
      await refresh().catch(() => undefined);
    } catch (cause) {
      setError(cause instanceof ApiError && cause.status === 429
        ? t("Too many receipt uploads today. Try again tomorrow.", "رفعت إيصالات كتير النهارده. حاول بكرة.")
        : cause instanceof ApiError && cause.status === 409
        ? t("This claim has changed. Refresh its status before trying again.", "حالة الطلب اتغيّرت. حدّث الحالة قبل المحاولة مرة أخرى.")
        : t("The receipt could not be attached. Check the file and try again.", "تعذّر إرفاق الإيصال. راجع الملف وحاول مرة أخرى."));
    } finally {
      setBusy(false);
    }
  }

  async function respond(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const message = String(new FormData(form).get("message") ?? "").trim();
    if (!claim.clarificationId) return;
    if (!message) {
      setError(t("Enter your response before sending it.", "اكتب ردّك قبل الإرسال."));
      return;
    }
    setBusy(true);
    setFeedback("");
    setError("");
    try {
      await post(`${claimPath(claim.id)}/clarification`, { requestId: claim.clarificationId, message });
      form.reset();
      setFeedback(t("Response sent for review.", "تم إرسال الرد للمراجعة."));
      await refresh().catch(() => undefined);
    } catch (cause) {
      setError(cause instanceof ApiError && cause.status === 409
        ? t("The teacher’s request has changed. Refresh its status before replying.", "طلب المدرّس اتغيّر. حدّث الحالة قبل الرد.")
        : t("The response could not be sent. Try again.", "تعذّر إرسال الرد. حاول مرة أخرى."));
    } finally {
      setBusy(false);
    }
  }

  return <>
    <ClaimDetails locale={locale} claim={claim} />
    {awaitingReview && !claim.hasReceipt && <form className="form claim-followup" onSubmit={attach}>
      <ReceiptField locale={locale} required disabled={busy || disabled} />
      <button type="submit" className="button button-small button-outline" disabled={busy || disabled}>{t("Attach receipt", "أرفق الإيصال")}</button>
    </form>}
    {claim.status === "clarification_requested" && claim.clarificationId && <form className="form claim-followup" onSubmit={respond}>
      <label>{t("Your response", "ردّك")}<textarea name="message" rows={3} maxLength={1200} required disabled={busy || disabled} /></label>
      <button type="submit" className="button button-primary" disabled={busy || disabled}>{t("Send response", "أرسل الرد")}</button>
    </form>}
    {feedback && <p role="status" className="notice">{feedback}</p>}
    {error && <p role="alert" className="error">{error}</p>}
  </>;
}

type PaymentStudent = {
  publicId: string;
  name: string;
  courseId: string | null;
  courseTitleEn: string | null;
  courseTitleAr: string | null;
  priceMinor: number | null;
  yearlyPriceMinor: number | null;
  status: string;
  expiresAt: string | null;
};

export function InPersonPayment({ locale, onRecorded }: { locale: Locale; onRecorded: () => Promise<void> }) {
  const t = (en: string, ar: string) => localized(locale, en, ar);
  const [student, setStudent] = useState<PaymentStudent | null>(null);
  const [publicId, setPublicId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [feedback, setFeedback] = useState("");
  const [plan, setPlan] = useState<Plan>("monthly");
  const [confirm, dialog] = useConfirm();
  const attempt = useRef<{ payload: string; key: string } | null>(null);

  async function find(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const id = publicId.trim().toUpperCase();
    if (!id) return;
    setBusy(true);
    setStudent(null);
    setPlan("monthly");
    setError("");
    setFeedback("");
    try {
      const result = await get<{ student: PaymentStudent | null }>(`/api/v1/admin/payments/students?publicId=${encodeURIComponent(id)}`);
      setStudent(result.student);
      if (!result.student) setError(t("No student has that ID.", "مفيش طالب بالرقم ده."));
    } catch (cause) {
      setError(cause instanceof ApiError && cause.status === 404
        ? t("No student has that ID.", "مفيش طالب بالرقم ده.")
        : t("The student lookup could not be completed. Try again.", "تعذّر البحث عن الطالب. حاول مرة أخرى."));
    } finally {
      setBusy(false);
    }
  }

  async function record(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!student?.courseId || student.status !== "active" || student.priceMinor === null) return;
    const chosen: Plan = plan === "yearly" && student.yearlyPriceMinor !== null ? "yearly" : "monthly";
    const price = chosen === "yearly" ? student.yearlyPriceMinor ?? student.priceMinor : student.priceMinor;
    const form = new FormData(event.currentTarget);
    const payload = {
      publicId: student.publicId, courseId: student.courseId, expectedPriceMinor: price,
      ...(chosen === "yearly" ? { plan: chosen } : {}),
      reference: String(form.get("reference") ?? "").trim() || undefined,
      note: String(form.get("note") ?? "").trim() || undefined,
    };
    const amount = currency(locale, price);
    const confirmed = await confirm({
      title: t("Confirm in-person payment", "أكّد الدفع في السنتر"),
      body: t(`Confirm that you received ${amount} in person. Access is added right away.`, `أكّد إنك استلمت ${amount} في السنتر. الاشتراك هيتضاف فوراً.`),
      details: [
        { label: t("Student", "الطالب"), value: <><bdi>{student.name}</bdi> · <bdi>{student.publicId}</bdi></> },
        ...(student.courseTitleEn && student.courseTitleAr ? [{ label: t("Course", "الكورس"), value: localized(locale, student.courseTitleEn, student.courseTitleAr) }] : []),
        { label: t("Plan", "الباقة"), value: planLabel(locale, chosen) },
        { label: t("Amount", "المبلغ"), value: <bdi>{amount}</bdi> },
        { label: t("Access will end", "الاشتراك هينتهي"), value: <bdi>{dateTime(locale, projectedEnd(student.expiresAt, chosen))}</bdi> },
      ],
      confirmLabel: t("Record payment and grant access", "سجّل الدفع وفعّل الاشتراك"),
      cancelLabel: t("Not yet", "مش دلوقتي"),
    });
    if (!confirmed) return;
    const serialized = JSON.stringify(payload);
    if (attempt.current?.payload !== serialized) attempt.current = { payload: serialized, key: crypto.randomUUID() };
    setBusy(true);
    setError("");
    setFeedback("");
    try {
      await post("/api/v1/admin/payments/in-person", payload, { "Idempotency-Key": attempt.current.key });
      attempt.current = null;
      setStudent(null);
      setPlan("monthly");
      setPublicId("");
      setFeedback(t("In-person payment recorded. Course access was updated.", "تم تسجيل الدفع في السنتر وتحديث الاشتراك."));
      await onRecorded().catch(() => undefined);
    } catch (cause) {
      const code = cause instanceof ApiError ? cause.code : "";
      if (code === "payment_price_changed" || code === "student_course_unavailable") {
        setStudent(null);
        setError(t("The course or its price changed. Find the student again to check the current amount.", "الكورس أو سعره اتغيّر. ابحث عن الطالب مرة أخرى وراجع المبلغ الحالي."));
      } else if (code === "in_person_unresolved_claim") {
        setError(t("This student has an open claim. Review it in the payment queue first.", "الطالب عنده طلب دفع مفتوح. راجع الطلب الأول في قائمة المدفوعات."));
      } else {
        setError(t("The payment could not be recorded. Try again.", "تعذّر تسجيل الدفع. حاول مرة أخرى."));
      }
    } finally {
      setBusy(false);
    }
  }

  return <section className="payment-entry" aria-label={t("In-person payments", "الدفع في السنتر")}>
    <h3>{t("Record an in-person payment", "سجّل دفعة في السنتر")}</h3>
    <form className="form payment-lookup" onSubmit={find}>
      <label>{t("Student ID", "رقم الطالب")}<input name="publicId" dir="ltr" value={publicId} onChange={(event) => { setPublicId(event.target.value); setStudent(null); setError(""); setFeedback(""); }} maxLength={80} autoComplete="off" required disabled={busy} /></label>
      <button type="submit" className="button button-outline" disabled={busy}>{t("Find student", "ابحث عن الطالب")}</button>
    </form>
    {dialog}
    {student && <div className="payment-lookup-result">
      <strong><bdi>{student.name}</bdi></strong> <small><bdi>{student.publicId}</bdi></small>
      {student.courseId && <p>{localized(locale, student.courseTitleEn ?? "", student.courseTitleAr ?? "")} {student.priceMinor !== null && <> · <bdi>{currency(locale, student.priceMinor)}</bdi></>}{student.yearlyPriceMinor !== null && <> · <bdi>{currency(locale, student.yearlyPriceMinor)}</bdi> {t("yearly", "سنوي")}</>}</p>}
      {student.expiresAt && <p>{t("Access ends", "ينتهي الاشتراك")} <bdi>{dateTime(locale, student.expiresAt)}</bdi></p>}
      {student.status !== "active" ? <p className="notice">{t("This student account is inactive.", "حساب الطالب غير نشط.")}</p> :
        student.courseId && student.priceMinor !== null ? <form className="decision-form" onSubmit={record}>
          <PlanPicker locale={locale} monthly={student.priceMinor} yearly={student.yearlyPriceMinor} value={plan} onChange={setPlan} disabled={busy} />
          <label>{t("Transaction reference (optional)", "رقم العملية (اختياري)")}<input name="reference" maxLength={140} disabled={busy} /></label>
          <label>{t("Internal note (optional)", "ملاحظة داخلية (اختيارية)")}<input name="note" maxLength={1200} disabled={busy} /></label>
          <button type="submit" className="button button-primary" disabled={busy}>{t("Confirm in-person payment", "أكّد الدفع في السنتر")}</button>
        </form> : <p className="notice">{t("The student must select an available course first.", "لازم الطالب يختار كورس متاح الأول.")}</p>}
    </div>}
    {feedback && <p role="status" className="notice">{feedback}</p>}
    {error && <p role="alert" className="error">{error}</p>}
  </section>;
}

/* ---------- Plans ---------- */

export function PlanPicker({ locale, monthly, yearly, value, onChange, disabled = false }: {
  locale: Locale;
  monthly: number;
  yearly: number | null;
  value: Plan;
  onChange: (plan: Plan) => void;
  disabled?: boolean;
}) {
  const t = (en: string, ar: string) => localized(locale, en, ar);
  const name = useId();
  const options: { plan: Plan; price: number }[] = [{ plan: "monthly", price: monthly }];
  if (yearly !== null) options.push({ plan: "yearly", price: yearly });
  const saving = yearly !== null ? monthly * 12 - yearly : 0;
  return <fieldset className="plan-picker">
    <legend>{t("Choose your plan", "اختار الباقة")}</legend>
    <div className="plan-options">
      {options.map(({ plan, price }) => <label key={plan} className="plan-option">
        <input type="radio" name={name} value={plan} checked={value === plan} onChange={() => onChange(plan)} disabled={disabled} />
        <span className="plan-name">{planName(locale, plan)}</span>
        <span className="plan-price"><bdi>{currency(locale, price)}</bdi></span>
        <span className="plan-length">{t("for ", "لمدة ")}{planLength(locale, plan)}</span>
        {plan === "yearly" && saving > 0 && <span className="plan-saving">{t("Saves ", "وفّر ")}<bdi>{currency(locale, saving)}</bdi>{t(" vs 12 monthly payments", " مقارنة بـ ١٢ دفعة شهرية")}</span>}
      </label>)}
    </div>
  </fieldset>;
}

/** Read-only price comparison for the public course page. */
export function PlanPrices({ locale, monthly, yearly }: { locale: Locale; monthly?: number; yearly?: number }) {
  const t = (en: string, ar: string) => localized(locale, en, ar);
  if (monthly === undefined && yearly === undefined) return null;
  return <div className="plan-compare">
    {monthly !== undefined && <div>
      <span className="plan-name">{planName(locale, "monthly")}</span>
      <p className="price"><bdi>{currency(locale, monthly)}</bdi> <small>{t("for 30 days", "لمدة ٣٠ يوماً")}</small></p>
    </div>}
    {yearly !== undefined && <div>
      <span className="plan-name">{planName(locale, "yearly")}</span>
      <p className="price"><bdi>{currency(locale, yearly)}</bdi> <small>{t("for 365 days", "لمدة ٣٦٥ يوماً")}</small></p>
      {monthly !== undefined && monthly * 12 > yearly && <span className="plan-saving">{t("Saves ", "وفّر ")}<bdi>{currency(locale, monthly * 12 - yearly)}</bdi>{t(" vs 12 monthly payments", " مقارنة بـ ١٢ دفعة شهرية")}</span>}
    </div>}
  </div>;
}

/* ---------- Status card ---------- */

type Tone = "waiting" | "clarification" | "approved" | "rejected";

function StatusClock({ tone }: { tone: Tone }) {
  const badge = { waiting: "badge-wait", clarification: "badge-ask", approved: "badge-ok", rejected: "badge-no" }[tone];
  return <svg className="pay-clock" viewBox="0 0 120 120" aria-hidden="true" focusable="false">
    <circle className="clock-face" cx="60" cy="60" r="50" />
    {Array.from({ length: 12 }, (_, index) => {
      const angle = (index * Math.PI) / 6;
      const inner = index % 3 === 0 ? 38 : 42;
      return <line key={index} className="clock-tick" x1={60 + Math.sin(angle) * inner} y1={60 - Math.cos(angle) * inner} x2={60 + Math.sin(angle) * 46} y2={60 - Math.cos(angle) * 46} />;
    })}
    <line className="hand hand-hour" x1="60" y1="60" x2="60" y2="38" />
    <line className="hand hand-min" x1="60" y1="60" x2="60" y2="24" />
    <circle className="clock-pin" cx="60" cy="60" r="4" />
    <g>
      <circle className={`badge-bg ${badge}`} cx="96" cy="96" r="17" />
      {tone === "approved" && <path className="badge-mark" d="M88 96.5l5.5 5.5L105 90" />}
      {tone === "rejected" && <path className="badge-mark" d="M89 89l14 14M103 89l-14 14" />}
      {tone === "clarification" && <path className="badge-mark" d="M91.5 91.5a5 5 0 1 1 7 4.5c-1.5.8-2.5 1.8-2.5 3.5M96 104.5v.5" />}
      {tone === "waiting" && <path className="badge-mark" d="M96 88v9l5 3" />}
    </g>
  </svg>;
}

function claimTone(claim: Claim): Tone {
  if (claim.status === "approved") return "approved";
  if (claim.status === "rejected") return "rejected";
  return claim.status === "clarification_requested" ? "clarification" : "waiting";
}

export function StudentPaymentStatus({ locale, claim, refresh, disabled = false, nextEligibleAt, cooldown = false, teacherName = "" }: {
  locale: Locale;
  claim: Claim;
  refresh: () => Promise<void>;
  disabled?: boolean;
  nextEligibleAt?: string | null;
  cooldown?: boolean;
  /** Teacher's name from the CMS. Empty falls back to a neutral "your teacher". */
  teacherName?: string;
}) {
  const t = (en: string, ar: string) => localized(locale, en, ar);
  const [editing, setEditing] = useState(false);
  const tone = claimTone(claim);
  const open = tone === "waiting" || tone === "clarification";
  const copy = {
    waiting: [t("Waiting for approval", "بانتظار الموافقة"),
      teacherName
        ? t(`${teacherName} checks payments and confirms them. You’ll get access as soon as it’s approved.`, `${teacherName} بيراجع المدفوعات ويأكدها. هتاخد الاشتراك أول ما الدفع يتقبل.`)
        : t("Your teacher checks payments and confirms them. You’ll get access as soon as it’s approved.", "المدرّس بيراجع المدفوعات ويأكدها. هتاخد الاشتراك أول ما الدفع يتقبل.")],
    clarification: [t("The teacher needs a quick answer", "المدرّس محتاج توضيح"),
      t("Read the teacher’s question below and reply. Your payment goes back to review as soon as you send your answer.", "اقرأ سؤال المدرّس تحت واكتب ردّك. الدفع هيرجع للمراجعة أول ما تبعت الرد.")],
    approved: [t("Approved", "تم القبول"),
      t("Your payment was approved and your access is active.", "تم قبول الدفع واشتراكك شغّال.")],
    rejected: [t("Rejected", "مرفوض"),
      t("This payment report was not accepted, so no access was added.", "طلب الدفع ده ماتقبلش، فمفيش اشتراك اتضاف.")],
  }[tone];
  const waitingForNext = cooldown && Boolean(nextEligibleAt);
  return <section className={`pay-status pay-${tone}`} aria-label={t("Payment status", "حالة الدفع")}>
    <StatusClock tone={tone} />
    <div className="pay-body">
      <div role="status" aria-live="polite" aria-atomic="true">
        <h3>{copy[0]}</h3>
        <p>{copy[1]}</p>
        {tone === "approved" && claim.accessEndsAt && <p>{t("Access runs until ", "الاشتراك ساري لحد ")}<bdi>{dateTime(locale, claim.accessEndsAt)}</bdi></p>}
        {tone === "rejected" && (waitingForNext && nextEligibleAt
          ? <p>{t("You can send a new payment report on ", "تقدر تبعت طلب دفع جديد في ")}<bdi>{dateTime(locale, nextEligibleAt)}</bdi></p>
          : <p>{t("You can send a new payment report now.", "تقدر تبعت طلب دفع جديد دلوقتي.")}</p>)}
      </div>
      <dl className="pay-facts">
        <div><dt>{t("Plan", "الباقة")}</dt><dd>{planLabel(locale, claim.plan)}</dd></div>
        <div><dt>{t("Amount", "المبلغ")}</dt><dd><bdi>{currency(locale, claim.priceMinor)}</bdi></dd></div>
        <div><dt>{t("Sent", "وقت الإرسال")}</dt><dd><bdi>{dateTime(locale, claim.createdAt)}</bdi></dd></div>
      </dl>
      {open ? <StudentClaimTools locale={locale} claim={claim} refresh={refresh} disabled={disabled} /> : <ClaimDetails locale={locale} claim={claim} />}
      {open && !editing && <div className="pay-actions">
        <button type="button" className="button button-small button-outline" onClick={() => setEditing(true)} disabled={disabled}>
          <Pencil size={15} aria-hidden />{t("Edit payment details", "عدّل بيانات الدفع")}
        </button>
      </div>}
      {open && editing && <EditPaymentDetails locale={locale} claim={claim} refresh={refresh} onClose={() => setEditing(false)} disabled={disabled} />}
    </div>
  </section>;
}

function EditPaymentDetails({ locale, claim, refresh, onClose, disabled }: {
  locale: Locale;
  claim: Claim;
  refresh: () => Promise<void>;
  onClose: () => void;
  disabled: boolean;
}) {
  const t = (en: string, ar: string) => localized(locale, en, ar);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const referenceId = useId();

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const reference = String(data.get("reference") ?? "").trim();
    const picked = data.get("receipt");
    const file = picked instanceof File && picked.name ? picked : null;
    const referenceChanged = reference !== (claim.reference ?? "");
    if (!referenceChanged && !file) {
      setError(t("Change the reference or choose a new receipt first.", "غيّر رقم العملية أو اختار إيصال جديد الأول."));
      return;
    }
    if (file) {
      const issue = receiptIssue(locale, file);
      if (issue) { setError(issue); return; }
    }
    setBusy(true);
    setError("");
    try {
      if (file) await get(`${claimPath(claim.id)}/receipt?replace=1`, { method: "PUT", headers: { "Content-Type": file.type }, body: file });
      if (referenceChanged) await patch(claimPath(claim.id), { reference });
      await refresh().catch(() => undefined);
      onClose();
    } catch (cause) {
      await refresh().catch(() => undefined);
      setError(cause instanceof ApiError && cause.status === 429
        ? t("Too many edits today. Try again later.", "عدّلت كتير النهارده. حاول بعدين.")
        : cause instanceof ApiError && cause.status === 409
        ? t("This payment was already reviewed, so it can’t be edited. Refresh the status.", "الدفع اتراجع خلاص فمش هينفع يتعدّل. حدّث الحالة.")
        : t("The changes could not be saved. Check the file and try again.", "تعذّر حفظ التعديلات. راجع الملف وحاول مرة أخرى."));
    } finally {
      setBusy(false);
    }
  }

  return <form className="claim-editor" onSubmit={save} aria-label={t("Edit payment details", "عدّل بيانات الدفع")}>
    <label htmlFor={referenceId}>{t("Transaction reference", "رقم العملية")}</label>
    <input id={referenceId} type="text" name="reference" maxLength={140} defaultValue={claim.reference ?? ""} disabled={busy || disabled} />
    <ReceiptField locale={locale} label={claim.hasReceipt ? t("Replace the receipt (optional)", "استبدل الإيصال (اختياري)") : t("Attach a receipt", "أرفق إيصال")} disabled={busy || disabled} />
    <p className="form-help">{t("Sent the wrong picture? Choose the right one. The teacher only sees the latest version.", "بعتّ صورة غلط؟ اختار الصورة الصح. المدرّس بيشوف آخر نسخة بس.")}</p>
    {error && <p role="alert" className="error">{error}</p>}
    <div className="editor-actions">
      <button type="submit" className="button button-primary" disabled={busy || disabled}><Check size={16} aria-hidden />{t("Save changes", "احفظ التعديلات")}</button>
      <button type="button" className="button button-outline" onClick={onClose} disabled={busy}><X size={16} aria-hidden />{t("Cancel", "إلغاء")}</button>
    </div>
  </form>;
}

/* ---------- Subscription countdown ---------- */

export function AccessCountdown({ locale, expiresAt, plan }: { locale: Locale; expiresAt: string; plan: Plan | null }) {
  const t = (en: string, ar: string) => localized(locale, en, ar);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  const days = daysLeft(expiresAt, now);
  const number = new Intl.NumberFormat(locale === "ar" ? "ar-EG" : "en-GB").format(days);
  return <div className={`sub-days${days <= 7 ? " sub-days-low" : ""}`}>
    <span className="sub-days-number" aria-hidden="true"><span>{number}<small>{days === 1 ? t("day left", "يوم متبقي") : t("days left", "يوم متبقي")}</small></span></span>
    <p role="status"><strong>{days === 0 ? t("Less than a day left", "باقي أقل من يوم") : t(`${daysText(locale, days)} left`, `باقي ${daysText(locale, days)}`)}</strong></p>
    <p>{t("Access ends ", "ينتهي الاشتراك ")}<bdi>{dateTime(locale, expiresAt)}</bdi>{plan && <> · {planLabel(locale, plan)}</>}</p>
  </div>;
}

/* ---------- Teacher: approval dialog content ---------- */

export function ReceiptPreview({ locale, claim }: { locale: Locale; claim: Claim }) {
  const t = (en: string, ar: string) => localized(locale, en, ar);
  const href = `${claimPath(claim.id, true)}/receipt`;
  if (!claim.hasReceipt) return <p className="notice">{t("No receipt was attached.", "مفيش إيصال مرفق.")}</p>;
  return <div className="receipt-preview">
    <DuplicateBadge locale={locale} claim={claim} />
    <strong>{t("Receipt", "الإيصال")}{claim.editedAt && <> · {t("edited by the student", "عدّله الطالب")}</>}</strong>
    {claim.receiptType === "application/pdf"
      ? <a className="text-link" href={href} target="_blank" rel="noreferrer">{t("Open the PDF receipt", "افتح الإيصال (PDF)")}</a>
      : <img src={href} alt={t("Payment receipt", "إيصال الدفع")} />}
  </div>;
}

export function RejectReason({ locale, initial, onChange }: { locale: Locale; initial: string; onChange: (value: string) => void }) {
  const t = (en: string, ar: string) => localized(locale, en, ar);
  return <label className="reject-reason">{t("Reason shown to the student (optional)", "السبب اللي هيظهر للطالب (اختياري)")}
    <textarea rows={3} maxLength={1200} defaultValue={initial} onChange={(event) => onChange(event.target.value)} />
  </label>;
}

export function approvalDetails(locale: Locale, claim: Claim, methodName: string) {
  const t = (en: string, ar: string) => localized(locale, en, ar);
  return [
    { label: t("Student", "الطالب"), value: <><bdi>{claim.studentName}</bdi> · <bdi>{claim.studentPublicId}</bdi></> },
    ...(claim.courseTitleEn && claim.courseTitleAr ? [{ label: t("Course", "الكورس"), value: localized(locale, claim.courseTitleEn, claim.courseTitleAr) }] : []),
    { label: t("Plan", "الباقة"), value: planLabel(locale, claim.plan) },
    { label: t("Amount", "المبلغ"), value: <bdi>{currency(locale, claim.priceMinor)}</bdi> },
    { label: t("Method", "وسيلة الدفع"), value: methodName },
    { label: t("Access will end", "الاشتراك هينتهي"), value: <bdi>{dateTime(locale, projectedEnd(claim.currentAccessEndsAt, claim.plan))}</bdi> },
  ];
}
