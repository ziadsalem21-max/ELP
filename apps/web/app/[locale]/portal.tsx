"use client";

import { LogOut, RefreshCw, ShieldCheck } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { ApiError, get, post, type Claim, type User } from "../../lib/api";
import { localized, type Locale } from "../../lib/content";
import { AuthForm } from "./auth";
import { CmsEditor } from "./cms-editor";
import { LearningPanel, Tickets } from "./learning";
import { MediaStudio } from "./media-studio";
import { useConfirm } from "./confirm-dialog";
import { approvalDetails, ClaimDetails, currency, dateTime, InPersonPayment, methodLabel, planLabel, ReceiptPreview, RejectReason, statusLabel } from "./payments";
import { announceSession } from "./session-event";
import "./payments-ui.css";
import { StudentAccess } from "./student-access";

const loadUser = () => get<{ user: User | null }>("/api/v1/me").then((data) => data.user);

/** The teacher console shell. The student area now lives in app/[locale]/learn (see student-shell.tsx). */
export function Portal({ locale, teacher = false }: { locale: Locale; teacher?: boolean }) {
  const t = (en: string, ar: string) => localized(locale, en, ar);
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [checking, setChecking] = useState(false);

  useEffect(() => {
    let stale = false;
    loadUser().then((current) => { if (!stale) setUser(current); })
      .catch(() => { if (!stale) setFailed(true); })
      .finally(() => { if (!stale) setLoading(false); });
    return () => { stale = true; };
  }, []);

  async function refreshUser() {
    try {
      const current = await loadUser();
      setUser(current);
      setFailed(false);
      announceSession();
      return Boolean(current);
    } catch {
      setFailed(true);
      return false;
    }
  }

  async function signOut() {
    setChecking(true);
    try {
      await post("/api/auth/sign-out", {});
      setUser(null);
      announceSession();
      setFailed(false);
    } catch {
      setFailed(true);
    } finally {
      setChecking(false);
    }
  }

  return (
    <main id="main" className="frame workspace">
      <div className="workspace-head">
        <div><span className="eyebrow">{teacher ? t("Administration", "إدارة المنصة") : t("Your account", "حسابك")}</span><h1>{teacher ? t("Teacher console", "لوحة المدرّس") : t("Student area", "منصة الطالب")}</h1></div>
        {user && <button type="button" className="button button-outline" onClick={signOut} disabled={checking}><LogOut size={17} aria-hidden />{t("Sign out", "تسجيل الخروج")}</button>}
      </div>
      {failed && (
        <div className="panel" role="alert">
          <p>{t("The service could not be reached.", "تعذّر الاتصال بالخدمة.")}</p>
          <button type="button" className="button button-outline" onClick={refreshUser}>{t("Try again", "حاول مرة أخرى")}</button>
        </div>
      )}
      {!failed && loading && <p role="status">{t("Loading your account…", "جاري تحميل حسابك…")}</p>}
      {!failed && !loading && !user && <AuthForm locale={locale} teacher={teacher} onSession={refreshUser} />}
      {!failed && user && (teacher ? (
        user.role === "admin" ? <TeacherPanel locale={locale} verified={user.totpConfigured} refreshUser={refreshUser} />
          : <p className="notice">{t("Sign in with the teacher account to review payments.", "سجّل الدخول بحساب المدرّس لمراجعة المدفوعات.")}</p>
      ) : (
        <Link className="button button-primary" href={`/${locale}/${user.role === "student" ? "learn" : "teacher"}`}>{user.role === "student" ? t("Open student area", "افتح منصة الطالب") : t("Open teacher console", "افتح لوحة المدرّس")}</Link>
      ))}
    </main>
  );
}

function TeacherPanel({ locale, verified, refreshUser }: { locale: Locale; verified: boolean; refreshUser: () => Promise<boolean> }) {
  const t = (en: string, ar: string) => localized(locale, en, ar);
  const [claims, setClaims] = useState<Claim[]>([]);
  const [loading, setLoading] = useState(verified);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [feedback, setFeedback] = useState("");
  const [setupKey, setSetupKey] = useState("");
  const [decision, setDecision] = useState<Record<string, string>>({});
  const [confirm, dialog] = useConfirm();
  const rejectReason = useRef("");
  const [area, setArea] = useState<"payments" | "students" | "website" | "learning" | "support" | "media">("payments");
  // Deep link back from other teacher pages, e.g. /teacher?area=students.
  useEffect(() => {
    const wanted = new URLSearchParams(window.location.search).get("area");
    if (wanted === "students") setArea("students");
    else if (wanted === "learning") { setArea("learning"); setOpenedLearning(true); }
  }, []);
  const [openedEditor, setOpenedEditor] = useState(false);
  const [openedLearning, setOpenedLearning] = useState(false);
  const [openedSupport, setOpenedSupport] = useState(false);
  const [openedMedia, setOpenedMedia] = useState(false);

  useEffect(() => {
    if (!verified) return;
    let stale = false;
    get<{ claims: Claim[] }>("/api/v1/admin/claims")
      .then((data) => { if (!stale) setClaims(data.claims); })
      .catch((cause) => {
        if (stale) return;
        const isFactorRequired = cause instanceof ApiError && cause.code === "admin_totp_required";
        setError(isFactorRequired
          ? localized(locale, "Sign out and sign in again with your authenticator to review payments.", "سجّل الخروج ثم ادخل مرة أخرى بكود المصادقة لمراجعة المدفوعات.")
          : localized(locale, "The payment queue could not be loaded.", "تعذّر تحميل طلبات الدفع."));
      })
      .finally(() => { if (!stale) setLoading(false); });
    return () => { stale = true; };
  }, [locale, verified]);

  async function refresh() {
    setBusy(true);
    setError("");
    try {
      const data = await get<{ claims: Claim[] }>("/api/v1/admin/claims");
      setClaims(data.claims);
    } catch (cause) {
      setError(cause instanceof ApiError && cause.code === "admin_totp_required"
        ? t("Sign out and sign in again with your authenticator to review payments.", "سجّل الخروج ثم ادخل مرة أخرى بكود المصادقة لمراجعة المدفوعات.")
        : t("The payment queue could not be loaded.", "تعذّر تحميل طلبات الدفع."));
    } finally {
      setBusy(false);
    }
  }

  async function setup(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError("");
    const form = new FormData(event.currentTarget);
    try {
      if (!setupKey) {
        const result = await post<{ totpURI: string }>("/api/auth/two-factor/enable", { password: form.get("password") }, form.get("enrollmentToken") ? { "X-Enrollment-Token": String(form.get("enrollmentToken")).trim() } : undefined);
        const secret = new URL(result.totpURI).searchParams.get("secret");
        if (!secret) throw new Error("missing-totp");
        setSetupKey(secret);
      } else {
        await post("/api/auth/two-factor/verify-totp", { code: form.get("code") });
        setSetupKey("");
        await refreshUser();
      }
    } catch {
      setError(t("Could not verify these details. Try again.", "تعذّر تأكيد البيانات. حاول مرة أخرى."));
    } finally {
      setBusy(false);
    }
  }

  async function decide(event: FormEvent<HTMLFormElement>, claim: Claim) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const action = String(data.get("action"));
    let note = String(data.get("note") ?? "").trim();
    if (action === "approve") {
      const approved = await confirm({
        title: t("Approve this payment?", "تأكد الدفع؟"),
        body: t("Access is added as soon as you confirm. Check the receipt and the details first.", "الاشتراك هيتضاف أول ما تأكد. راجع الإيصال والبيانات الأول."),
        details: approvalDetails(locale, claim, methodLabel(locale, claim.method)),
        extra: <ReceiptPreview locale={locale} claim={claim} />,
        confirmLabel: t("Approve and grant access", "أكّد وفعّل الاشتراك"),
        cancelLabel: t("Not yet", "مش دلوقتي"),
      });
      if (!approved) return;
    } else if (action === "reject") {
      rejectReason.current = note;
      const rejected = await confirm({
        title: t("Reject this payment?", "ترفض الدفع؟"),
        body: t("The student is told the payment was not accepted. No access is added.", "الطالب هيعرف إن الدفع ماتقبلش. مفيش اشتراك هيتضاف."),
        details: approvalDetails(locale, claim, methodLabel(locale, claim.method)).slice(0, -1),
        extra: <><RejectReason locale={locale} initial={note} onChange={(value) => { rejectReason.current = value; }} /><ReceiptPreview locale={locale} claim={claim} /></>,
        confirmLabel: t("Reject payment", "ارفض الدفع"),
        cancelLabel: t("Keep it open", "سيبه مفتوح"),
        tone: "danger",
      });
      if (!rejected) return;
      note = rejectReason.current.trim();
    }
    setBusy(true);
    setError("");
    setFeedback("");
    try {
      await post(`/api/v1/admin/claims/${encodeURIComponent(claim.id)}/decision`, { action, note: note || undefined });
      setFeedback(t("Decision saved.", "تم حفظ القرار."));
      const next = await get<{ claims: Claim[] }>("/api/v1/admin/claims");
      setClaims(next.claims);
    } catch {
      setError(t("The action could not be completed. Refresh the queue before retrying.", "تعذّر تنفيذ الإجراء. حدّث الطلبات قبل إعادة المحاولة."));
    } finally {
      setBusy(false);
    }
  }

  if (!verified) {
    return (
      <div className="panel auth-panel">
        <span className="form-icon"><ShieldCheck size={23} aria-hidden /></span>
        <h2>{t("Set up your authenticator", "إعداد تطبيق المصادقة")}</h2>
        <form className="form" onSubmit={setup}>
          {setupKey ? (
            <>
              <p>{t("Add this key to your authenticator as a time-based code, then enter the code it generates.", "أضف المفتاح لتطبيق المصادقة ككود يعتمد على الوقت، ثم اكتب الكود الظاهر.")}</p>
              <bdi className="auth-key">{setupKey}</bdi>
              <label>{t("Authenticator code", "كود المصادقة")}<input name="code" dir="ltr" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} required /></label>
            </>
          ) : (
            <>
              <label>{t("Confirm your password", "أكّد كلمة المرور")}<input type="password" name="password" autoComplete="current-password" required /></label>
              <label>{t("Enrollment token (live site only)", "رمز التسجيل (للموقع الفعلي فقط)")}<input name="enrollmentToken" dir="ltr" autoComplete="off" maxLength={128} /></label>
            </>
          )}
          {error && <p className="error" role="alert">{error}</p>}
          <button type="submit" disabled={busy} className="button button-primary">{setupKey ? t("Verify code", "تأكيد الكود") : t("Generate setup key", "إنشاء مفتاح الإعداد")}</button>
        </form>
      </div>
    );
  }

  return (
    <>
    <nav className="teacher-areas" aria-label={t("Teacher tools", "أدوات المدرّس")}>
      <button type="button" className={`button ${area === "payments" ? "button-primary" : "button-outline"}`}
        aria-pressed={area === "payments"} onClick={() => setArea("payments")}>{t("Payments", "المدفوعات")}</button>
      <button type="button" className={`button ${area === "students" ? "button-primary" : "button-outline"}`}
        aria-pressed={area === "students"} onClick={() => setArea("students")}>{t("Students and access", "الطلاب والصلاحيات")}</button>
      <button type="button" className={`button ${area === "website" ? "button-primary" : "button-outline"}`}
        aria-pressed={area === "website"} onClick={() => { setArea("website"); setOpenedEditor(true); }}>{t("Website editor", "محرر الموقع")}</button>
      <button type="button" className={`button ${area === "learning" ? "button-primary" : "button-outline"}`}
        aria-pressed={area === "learning"} onClick={() => { setArea("learning"); setOpenedLearning(true); }}>{t("Learning", "الدراسة")}</button>
      <button type="button" className={`button ${area === "support" ? "button-primary" : "button-outline"}`}
        aria-pressed={area === "support"} onClick={() => { setArea("support"); setOpenedSupport(true); }}>{t("Support", "المساعدة")}</button>
      <button type="button" className={`button ${area === "media" ? "button-primary" : "button-outline"}`}
        aria-pressed={area === "media"} onClick={() => { setArea("media"); setOpenedMedia(true); }}>{t("Lessons and videos", "الدروس والفيديو")}</button>
    </nav>
    {area === "students" && <StudentAccess locale={locale} />}
    {openedEditor && <div hidden={area !== "website"}><CmsEditor locale={locale} /></div>}
    {openedLearning && <div hidden={area !== "learning"}><LearningPanel locale={locale} teacher /></div>}
    {openedSupport && <div hidden={area !== "support"}><Tickets locale={locale} teacher /></div>}
    {openedMedia && <div hidden={area !== "media"}><MediaStudio locale={locale} visible={area === "media"} /></div>}
    {dialog}
    <section className="panel teacher-queue" hidden={area !== "payments"}>
      <div className="split-title">
        <h2>{t("Payment claims", "طلبات الدفع")}</h2>
        <button type="button" className="button button-small button-outline" onClick={refresh} disabled={busy}><RefreshCw size={16} aria-hidden />{t("Refresh queue", "تحديث الطلبات")}</button>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      {feedback && <p className="notice" role="status">{feedback}</p>}
      <InPersonPayment locale={locale} onRecorded={refresh} />
      {loading ? <p role="status">{t("Loading payments…", "جاري تحميل المدفوعات…")}</p> : (
        !claims.length && <p>{t("No payment claims.", "لا توجد طلبات دفع.")}</p>
      )}
      <ul className="claim-list">
        {claims.map((claim) => (
          <li key={claim.id} id={`claim-${claim.id}`}>
            <div className="split-title"><div><strong><bdi>{claim.studentName}</bdi></strong> <small><bdi>{claim.studentPublicId}</bdi></small></div><span className={`status ${claim.status === "approved" ? "approved" : ""}`}>{statusLabel(locale, claim.status)}</span></div>
            <div className="claim-meta">
              {claim.courseTitleEn && claim.courseTitleAr && <>{localized(locale, claim.courseTitleEn, claim.courseTitleAr)} · </>}
              {methodLabel(locale, claim.method)} · <span className="claim-plan">{planLabel(locale, claim.plan)}</span> · <bdi>{currency(locale, claim.priceMinor)}</bdi> · <bdi>{dateTime(locale, claim.createdAt)}</bdi>
            </div>
            <ClaimDetails locale={locale} claim={claim} teacher />
            {(claim.status === "pending" || claim.status === "clarification_requested") && (
              <form className="decision-form" onSubmit={(event) => decide(event, claim)}>
                <label>{t("Decision", "القرار")}<select name="action" value={decision[claim.id] ?? "approve"} onChange={(event) => setDecision((current) => ({ ...current, [claim.id]: event.target.value }))}><option value="approve">{t("Approve payment", "تأكيد الدفع")}</option><option value="reject">{t("Reject claim", "رفض الطلب")}</option><option value="clarify">{t("Request clarification", "طلب توضيح")}</option></select></label>
                <label>{decision[claim.id] === "clarify" ? t("Message to student", "رسالة للطالب") : decision[claim.id] === "reject" ? t("Reason shown to the student (optional)", "السبب اللي هيظهر للطالب (اختياري)") : t("Internal note (optional)", "ملاحظة داخلية (اختيارية)")}<input maxLength={1200} name="note" required={decision[claim.id] === "clarify"} /></label>
                <button type="submit" className="button button-primary" disabled={busy}>{t("Save decision", "احفظ القرار")}</button>
              </form>
            )}
          </li>
        ))}
      </ul>
    </section>
    </>
  );
}
