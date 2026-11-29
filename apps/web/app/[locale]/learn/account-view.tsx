"use client";

import { CircleCheck, MonitorSmartphone, RefreshCw } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { ApiError, get, post, type Claim, type Course, type Method, type Plan } from "../../../lib/api";
import { localized } from "../../../lib/content";
import {
  AccessCountdown, currency, dateTime, methodLabel, methods, PlanPicker, ReceiptField, receiptIssue, statusLabel,
  StudentClaimTools, StudentPaymentStatus, uploadReceipt,
} from "../payments";
import { useConfirm } from "../confirm-dialog";
import "../confirm-dialog.css";
import { useStudent } from "./student-shell";

/** Payment and subscription: moved out of the old single-page portal, behaviour unchanged. */
export function AccountView({ selectedYear }: { selectedYear: number }) {
  const { locale, t, user, refreshUser, teacherName, courses, setCourses, claims, setClaims, refreshClaims, ready, dataError, course: current, active, remainingDays } = useStudent();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [method, setMethod] = useState<Method>("instapay");
  const [plan, setPlan] = useState<Plan>("monthly");
  const [renewOpen, setRenewOpen] = useState(false);
  const claimAttempt = useRef<{ payload: string; key: string } | null>(null);

  const course = current ?? courses.find((item) => item.year === selectedYear);
  const sortedClaims = claims.toSorted((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const isOpen = (claim: Claim) => claim.status === "pending" || claim.status === "clarification_requested";
  const openClaim = sortedClaims.find(isOpen);
  const lastApproved = sortedClaims.find((claim) => claim.status === "approved");
  // While a payment is waiting its status card replaces the form. Otherwise the latest decision is shown.
  const statusClaim = openClaim ?? (sortedClaims[0]?.status === "rejected" || (sortedClaims[0]?.status === "approved" && active) ? sortedClaims[0] : undefined);
  const otherClaims = sortedClaims.filter((claim) => claim.id !== statusClaim?.id);
  const nextEligible = sortedClaims.find((claim) => claim.source !== "teacher")?.nextEligibleAt;
  const cooldown = Boolean(nextEligible && Date.parse(nextEligible) > Date.now());
  const followups = otherClaims.filter(isOpen);
  const history = otherClaims.filter((claim) => !isOpen(claim));
  const canRenew = !openClaim && Boolean(course?.hasVideo);
  const showForm = canRenew && (!active || (remainingDays ?? 0) <= 14 || renewOpen);
  const yearlyPrice = course?.yearlyPriceMinor ?? null;
  const chosenPlan: Plan = plan === "yearly" && yearlyPrice !== null ? "yearly" : "monthly";

  async function refresh() {
    setBusy(true);
    setError("");
    try {
      await Promise.all([refreshUser(), refreshClaims()]);
    } catch {
      setError(t("The account status could not be refreshed.", "تعذّر تحديث حالة الحساب."));
    } finally {
      setBusy(false);
    }
  }

  async function sendClaim(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!course?.hasVideo) return;
    const element = event.currentTarget;
    const form = new FormData(element);
    const reference = String(form.get("reference") ?? "").trim();
    const file = form.get("receipt");
    const receipt = file instanceof File && file.name ? file : null;
    if (receipt) {
      const issue = receiptIssue(locale, receipt);
      if (issue) { setError(issue); return; }
    }
    const expectedPriceMinor = chosenPlan === "yearly" && yearlyPrice !== null ? yearlyPrice : course.priceMinor;
    const data = { method, ...(reference ? { reference } : {}), ...(chosenPlan === "yearly" ? { plan: chosenPlan } : {}), expectedPriceMinor };
    const payload = JSON.stringify({ ...data, courseId: course.id });
    if (claimAttempt.current?.payload !== payload) claimAttempt.current = { payload, key: crypto.randomUUID() };
    setBusy(true);
    setError("");
    try {
      if (!current) {
        await post("/api/v1/profile", { courseId: course.id });
        await refreshUser();
      }
      const { claim } = await post<{ claim: Claim }>("/api/v1/claims", data, { "Idempotency-Key": claimAttempt.current.key });
      claimAttempt.current = null;
      setRenewOpen(false);
      setClaims((currentClaims) => [claim, ...currentClaims.filter((item) => item.id !== claim.id)]);
      element.reset();
      if (receipt && !claim.hasReceipt) {
        try {
          await uploadReceipt(claim.id, receipt);
          setClaims((currentClaims) => currentClaims.map((item) => item.id === claim.id ? { ...item, hasReceipt: true } : item));
        } catch {
          setError(t("Your claim was sent. If it is still open, you can retry attaching the receipt.", "تم إرسال طلبك. لو الطلب لسه مفتوح، تقدر تحاول ترفق الإيصال مرة أخرى."));
        }
      }
      await refreshClaims().catch(() => undefined);
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 429) {
        await refreshClaims().catch(() => undefined);
        setError(t("Your earlier payment report is still within the 72-hour waiting period.", "ما زالت فترة الانتظار لمدة ٧٢ ساعة سارية على طلبك السابق."));
      } else if (cause instanceof ApiError && cause.code === "claim_open") {
        await refreshClaims().catch(() => undefined);
        setError(t("You already have a payment report waiting for review.", "عندك طلب دفع بانتظار المراجعة بالفعل."));
      } else if (cause instanceof ApiError && cause.code === "payment_price_changed") {
        claimAttempt.current = null;
        await get<{ courses: Course[] }>("/api/v1/courses").then((catalog) => setCourses(catalog.courses)).catch(() => undefined);
        setError(t("The price changed while you were on this page. Check the new price and send again.", "السعر اتغيّر وانت في الصفحة. راجع السعر الجديد وابعت تاني."));
      } else {
        setError(t("The claim could not be submitted. Check your details and try again.", "تعذّر إرسال الطلب. راجع البيانات وحاول مرة أخرى."));
      }
    } finally {
      setBusy(false);
    }
  }

  if (!ready) return <p role="status">{t("Loading your course…", "جاري تحميل الكورس…")}</p>;
  return (
    <>
    {dataError && <p className="error" role="alert">{dataError}</p>}
    <div className="student-grid">
      <div className="panel">
        <h2>{course ? localized(locale, course.titleEn, course.titleAr) : t("Course unavailable", "الكورس غير متاح")}</h2>
        {user.publicId && <p className="account-id">{t("Student ID", "رقم الطالب")} <bdi>{user.publicId}</bdi></p>}
        {!active && user.access === "revoked" && <p className="notice" role="status">{t("Course access was revoked. Contact the teacher if you need help.", "تم إلغاء صلاحية الكورس. تواصل مع المدرّس لو محتاج مساعدة.")}</p>}
        {!active && user.expiresAt && <p className="notice" role="status">{t("Course access expired. Submit a renewal payment to continue.", "مدة اشتراك الكورس انتهت. قدّم طلب دفع للتجديد.")}</p>}
        {active && course && (
          <div className="active-section">
            <p className="status approved"><CircleCheck size={16} aria-hidden />{t("Access active", "اشتراك مفعّل")}</p>
            {user.expiresAt && <AccessCountdown locale={locale} expiresAt={user.expiresAt} plan={lastApproved?.plan ?? null} />}
            <Link className="text-link" href={`/${locale}/learn/lessons`}>{t("Go to your lessons", "روح لدروسك")}</Link>
          </div>
        )}
        {!user.courseId && <CourseChoice selectedYear={selectedYear} />}
      </div>
      <div className="panel">
        <div className="split-title">
          <h2>{t("Payment", "الدفع")}</h2>
          <button type="button" className="button button-small button-outline" onClick={refresh} disabled={busy}><RefreshCw size={15} aria-hidden />{t("Refresh status", "تحديث الحالة")}</button>
        </div>
        {statusClaim && <StudentPaymentStatus key={statusClaim.id} locale={locale} claim={statusClaim} refresh={refreshClaims} disabled={busy} nextEligibleAt={nextEligible} cooldown={cooldown} teacherName={teacherName} />}
        {followups.map((claim) => <div className="claim-summary" key={claim.id}>
          <span className="status">{statusLabel(locale, claim.status)}</span>
          <p>{methodLabel(locale, claim.method)} · <bdi>{dateTime(locale, claim.createdAt)}</bdi></p>
          <StudentClaimTools locale={locale} claim={claim} refresh={refreshClaims} disabled={busy} />
        </div>)}
        {history.length > 0 && <details className="payment-history">
          <summary>{t("Payment history", "سجل المدفوعات")}</summary>
          <ul className="claim-list">
            {history.map((claim) => <li key={claim.id}>
              <span className={`status ${claim.status === "approved" ? "approved" : ""}`}>{statusLabel(locale, claim.status)}</span>
              <p>{methodLabel(locale, claim.method)} · <bdi>{currency(locale, claim.priceMinor)}</bdi> · <bdi>{dateTime(locale, claim.createdAt)}</bdi></p>
              <StudentClaimTools locale={locale} claim={claim} refresh={refreshClaims} disabled={busy} />
            </li>)}
          </ul>
        </details>}
        {error && <p className="error" role="alert">{error}</p>}
        {canRenew && active && !showForm && (
          <button type="button" className="button button-outline" onClick={() => setRenewOpen(true)} disabled={busy}>{t("Renew now", "جدّد الآن")}</button>
        )}
        {showForm && course && (
          <form className="form" onSubmit={sendClaim}>
            {active && <p className="notice">{t("Your new period starts when your current one ends, so you do not lose any days.", "المدة الجديدة بتبدأ بعد ما المدة الحالية تخلص، فمش هتخسر أي يوم.")}</p>}
            <PlanPicker locale={locale} monthly={course.priceMinor} yearly={yearlyPrice} value={chosenPlan} onChange={setPlan} disabled={busy || cooldown} />
            <p className="notice">{t("Local demo. Simulate your payment without transferring money.", "نسخة محلية تجريبية. جرّب الدفع بدون تحويل فلوس.")}</p>
            <label>{t("Payment method", "وسيلة الدفع")}<select value={method} onChange={(event) => setMethod(event.target.value as Method)} disabled={busy || cooldown}>{methods.map((item) => <option key={item.value} value={item.value}>{item[locale]}</option>)}</select></label>
            <label>{t("Transaction reference (optional)", "رقم العملية (اختياري)")}<input name="reference" maxLength={140} disabled={busy || cooldown} /></label>
            <ReceiptField locale={locale} disabled={busy || cooldown} />
            {cooldown && nextEligible && <p>{t("Next claim available ", "يمكنك تقديم الطلب القادم في ")}<bdi>{dateTime(locale, nextEligible)}</bdi></p>}
            <button type="submit" className="button button-primary" disabled={busy || cooldown}>{t("Payment done", "تم الدفع")}</button>
          </form>
        )}
      </div>
    </div>
    <YourDevices />
    </>
  );
}

type DeviceList = {
  limit: number;
  devices: { id: string; label: string; firstSeen: string; lastSeen: string; current: boolean }[];
  nextRemovalAt: string | null;
};

/** The student's signed-in browsers (max 2). One old device may be removed every 30 days. */
function YourDevices() {
  const { locale, t } = useStudent();
  const [confirm, dialog] = useConfirm();
  const [list, setList] = useState<DeviceList | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const load = useCallback(() => {
    get<DeviceList>("/api/v1/devices").then(setList).catch(() => setError(t("Your devices could not be loaded.", "تعذّر تحميل أجهزتك.")));
  }, [t]);
  useEffect(load, [load]);

  async function remove(device: DeviceList["devices"][number]) {
    const ok = await confirm({
      title: t("Remove this device?", "تحذف الجهاز ده؟"),
      body: t("It will be signed out right away. You can remove only one device every 30 days.", "هيتسجّل خروجه فوراً. تقدر تحذف جهاز واحد بس كل ٣٠ يوم."),
      details: [{ label: t("Device", "الجهاز"), value: <bdi>{device.label}</bdi> }],
      confirmLabel: t("Remove device", "احذف الجهاز"),
      cancelLabel: t("Cancel", "إلغاء"),
      tone: "danger",
    });
    if (!ok) return;
    setBusy(true);
    setError("");
    try {
      setList(await post<DeviceList>(`/api/v1/devices/${encodeURIComponent(device.id)}/remove`, {}));
    } catch (cause) {
      if (cause instanceof ApiError && cause.code === "device_removal_cooldown") {
        setError(t("You already removed a device in the last 30 days. Ask your teacher to reset your devices.", "حذفت جهاز خلال آخر ٣٠ يوم. اطلب من المدرّس إعادة ضبط أجهزتك."));
      } else {
        setError(t("The device could not be removed. Try again.", "تعذّر حذف الجهاز. جرّب مرة أخرى."));
      }
      load();
    } finally {
      setBusy(false);
    }
  }

  const blocked = Boolean(list?.nextRemovalAt && Date.parse(list.nextRemovalAt) > Date.now());
  return <div className="panel">
    <h2><MonitorSmartphone size={20} aria-hidden /> {t("Your devices", "أجهزتك")}{list && <> (<bdi>{list.devices.length}/{list.limit}</bdi>)</>}</h2>
    <p className="notice">{t("You can be signed in on 2 devices. Private/incognito browsing uses one slot.", "تقدر تسجّل الدخول على جهازين. التصفح الخاص (incognito) بيستهلك خانة.")}</p>
    {list && <ul className="claim-list">
      {list.devices.map((device) => <li key={device.id}>
        <p><strong><bdi>{device.label}</bdi></strong>{device.current && <span className="status approved"> {t("This device", "الجهاز ده")}</span>}</p>
        <p className="claim-meta">{t("Last used", "آخر استخدام")} <bdi>{dateTime(locale, device.lastSeen)}</bdi></p>
        {!device.current && <button type="button" className="button button-small button-outline" disabled={busy || blocked} onClick={() => void remove(device)}>{t("Remove", "احذف")}</button>}
      </li>)}
    </ul>}
    {blocked && list?.nextRemovalAt && <p className="claim-meta">{t("You can remove another device after ", "تقدر تحذف جهاز تاني بعد ")}<bdi>{dateTime(locale, list.nextRemovalAt)}</bdi></p>}
    {error && <p className="error" role="alert">{error}</p>}
    {dialog}
  </div>;
}

/** For a student with no course yet: the three years, each a link that selects it (?year=N). */
function CourseChoice({ selectedYear }: { selectedYear: number }) {
  const { locale, t, courses } = useStudent();
  const number = new Intl.NumberFormat(locale === "ar" ? "ar-EG" : "en");
  if (courses.length === 0) return <Link className="text-link" href={`/${locale}/courses/1`}>{t("Open First Secondary enrollment", "افتح التسجيل للصف الأول الثانوي")}</Link>;
  return <nav className="st-years" aria-label={t("Choose your year", "اختار سنتك")}>
    <h3>{t("Choose your year", "اختار سنتك")}</h3>
    <ul>
      {courses.toSorted((a, b) => a.year - b.year).map((item) => <li key={item.id}>
        <Link className="st-year" href={`/${locale}/learn/account?year=${item.year}`} aria-current={item.year === selectedYear ? "true" : undefined}>
          <span className="st-year-num" aria-hidden>{number.format(item.year)}</span>
          <span><strong>{localized(locale, item.titleEn, item.titleAr)}</strong>
            <small>{item.hasVideo ? <bdi>{currency(locale, item.priceMinor)}</bdi> : t("Not open yet", "لسه مش متاح")}</small></span>
        </Link>
      </li>)}
    </ul>
  </nav>;
}
