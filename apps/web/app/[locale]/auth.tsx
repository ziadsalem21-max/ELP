"use client";

import { ArrowUpRight, KeyRound, LogIn, MailCheck, ShieldCheck } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { ApiError, get, post } from "../../lib/api";
import { localized, type Locale } from "../../lib/content";

type Stage = "login" | "signup" | "verify" | "totp" | "request-reset" | "reset";

function otpValue(value: FormDataEntryValue | null) {
  return String(value ?? "").replace(/[٠-٩۰-۹]/g, (digit) => String(digit.charCodeAt(0) & 15));
}

function passwordMessage(code: string, t: (en: string, ar: string) => string) {
  switch (code) {
    case "PASSWORD_TOO_SHORT": return t("The password must be at least 12 characters.", "لازم كلمة المرور تكون 12 حرفاً على الأقل.");
    case "PASSWORD_TOO_LONG": return t("The password can be at most 128 characters.", "كلمة المرور لازم متزيدش عن 128 حرفاً.");
    case "PASSWORD_TOO_COMMON": return t("That password is too common or easy to guess. Choose a different one.", "كلمة المرور دي شائعة وسهل تخمينها. اختار كلمة مختلفة.");
    case "PASSWORD_MATCHES_EMAIL": return t("The password cannot be your email.", "كلمة المرور ما تكونش بريدك الإلكتروني.");
    case "PASSWORD_MATCHES_NAME": return t("The password cannot be your name.", "كلمة المرور ما تكونش اسمك.");
    case "NAME_INVALID": return t("Use 1 to 60 letters, spaces, dots, apostrophes or hyphens in your name.", "اكتب الاسم من 1 إلى 60 حرفاً، بحروف ومسافات ونقاط وشرطات فقط.");
    default: return "";
  }
}

export function AuthForm({ locale, teacher, onSession, teacherName = "" }: {
  locale: Locale;
  teacher: boolean;
  /** Teacher's name from the CMS; used in the "ask your teacher" note. */
  teacherName?: string;
  onSession: () => Promise<boolean>;
}) {
  const t = (en: string, ar: string) => localized(locale, en, ar);
  const [stage, setStage] = useState<Stage>("login");
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [info, setInfo] = useState("");
  /** Whether students may reset their own password by email. Off until the teacher turns it on. */
  const [selfReset, setSelfReset] = useState(false);
  useEffect(() => {
    if (teacher) return;
    let stale = false;
    get<{ studentSelfReset: boolean }>("/api/v1/auth-settings")
      .then((settings) => { if (!stale) setSelfReset(settings.studentSelfReset === true); })
      .catch(() => { if (!stale) setSelfReset(false); });
    return () => { stale = true; };
  }, [teacher]);
  const signup = stage === "signup";
  const verify = stage === "verify";
  const totp = stage === "totp";
  const requestingReset = stage === "request-reset";
  const resetting = stage === "reset";
  const requiresCode = verify || totp || resetting;
  const requiresPassword = stage === "login" || signup || resetting;
  const recoveryNotice = t(
    "If a student account matches this email, you'll receive a reset code shortly.",
    "لو البريد مرتبط بحساب طالب، هيصلك كود لتغيير كلمة المرور قريباً.",
  );

  function transition(next: Stage, message = "") {
    setStage(next);
    setError("");
    setInfo(message);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const address = email.trim();
    setBusy(true);
    setError("");
    setInfo("");
    try {
      if (signup) {
        await post("/api/auth/sign-up/email", { name: fields.get("name"), email: address, password: fields.get("password") });
        transition("verify", t("Enter the verification code sent to your email.", "اكتب كود التأكيد المرسل إلى بريدك الإلكتروني."));
      } else if (verify) {
        await post("/api/auth/email-otp/verify-email", { email: address, otp: otpValue(fields.get("code")) });
        transition("login", t("Email confirmed. Sign in to continue.", "تم تأكيد البريد. سجّل الدخول للمتابعة."));
      } else if (totp) {
        await post("/api/auth/two-factor/verify-totp", { code: otpValue(fields.get("code")) });
        if (!(await onSession())) throw new Error("missing-session");
      } else if (requestingReset && !teacher) {
        await post("/api/auth/email-otp/request-password-reset", { email: address });
        transition("reset", recoveryNotice);
      } else if (resetting && !teacher) {
        const password = fields.get("password");
        if (password !== fields.get("confirmPassword")) {
          setError(t("The passwords must match.", "لازم كلمتا المرور يكونوا متطابقتين."));
          return;
        }
        await post("/api/auth/email-otp/reset-password", { email: address, otp: otpValue(fields.get("code")), password });
        transition("login", t("Password updated. Sign in with your new password.", "تم تغيير كلمة المرور. سجّل الدخول بكلمة المرور الجديدة."));
      } else {
        const response = await post<{ twoFactorRedirect?: boolean }>("/api/auth/sign-in/email", { email: address, password: fields.get("password") });
        if (response.twoFactorRedirect) transition("totp");
        else if (!(await onSession())) throw new Error("missing-session");
      }
    } catch (cause) {
      if (!teacher && stage === "login" && cause instanceof ApiError && cause.code === "EMAIL_NOT_VERIFIED") {
        transition("verify", t("Confirm your email to continue. You can request a new code.", "أكّد بريدك للمتابعة. يمكنك طلب كود جديد."));
      } else if (cause instanceof ApiError && cause.code === "device_limit") {
        const who = teacherName || "Mr. Salem";
        setError(t(
          `You are already signed in on 2 devices. Ask ${who} to reset your devices, or remove an old device from your Account page.`,
          `أنت مسجّل الدخول بالفعل على جهازين. اطلب من ${who} إعادة ضبط أجهزتك، أو احذف جهازاً قديماً من صفحة حسابك.`,
        ));
      } else if (cause instanceof ApiError && passwordMessage(cause.code, t)) {
        setError(passwordMessage(cause.code, t));
      } else if (cause instanceof ApiError && cause.code === "OTP_SEND_LIMIT") {
        setError(t("A code was requested too many times. Wait a few minutes and try again.", "اتطلب كود مرات كتير. انتظر دقائق وجرّب تاني."));
      } else if (cause instanceof ApiError && cause.status === 429) {
        setError(t("Too many attempts. Wait a little (each failed try makes the wait longer) and try again.", "محاولات كثيرة. انتظر قليلاً (كل محاولة فاشلة بتزوّد وقت الانتظار) ثم جرّب مرة أخرى."));
      } else if (resetting) {
        setError(t("The password could not be reset. Check the code or request a new one.", "تعذّر تغيير كلمة المرور. راجع الكود أو اطلب كود جديد."));
      } else {
        setError(t("That did not work. Check your details and try again.", "تعذّرت المتابعة. راجع البيانات وحاول مرة أخرى."));
      }
    } finally {
      setBusy(false);
    }
  }

  async function resend() {
    if (!email.trim()) return;
    setBusy(true);
    setError("");
    setInfo("");
    try {
      if (resetting && !teacher) {
        await post("/api/auth/email-otp/request-password-reset", { email: email.trim() });
        transition("reset", recoveryNotice);
      } else {
        await post("/api/auth/email-otp/send-verification-otp", { email: email.trim(), type: "email-verification" });
        setInfo(t("If the account is awaiting verification, a new code will arrive shortly.", "لو الحساب بانتظار التأكيد، سيصلك كود جديد قريباً."));
      }
    } catch {
      setError(t("A new code could not be sent. Try again later.", "تعذّر إرسال كود جديد. جرّب لاحقاً."));
    } finally {
      setBusy(false);
    }
  }

  const title = signup ? t("Create your account", "اعمل حسابك")
    : verify ? t("Verify your email", "أكّد بريدك الإلكتروني")
    : totp ? t("Enter your authenticator code", "اكتب كود تطبيق المصادقة")
    : requestingReset ? t("Recover your account", "استرجع حسابك")
    : resetting ? t("Set a new password", "اختار كلمة مرور جديدة")
    : t("Sign in", "تسجيل الدخول");
  const Icon = totp ? ShieldCheck : verify ? MailCheck : requestingReset || resetting ? KeyRound : LogIn;

  return (
    <div className="panel auth-panel">
      <span className="form-icon"><Icon size={23} aria-hidden /></span>
      <h2>{title}</h2>
      {!teacher && (stage === "login" || signup) && (
        <p>{signup ? t("Use an email account you can access.", "استخدم بريداً تقدر تفتحه.") : t("Sign in to enroll or open your lesson.", "سجّل الدخول للتسجيل في الكورس أو فتح الدرس.")}</p>
      )}
      <form className="form" key={stage} onSubmit={submit}>
        {signup && <label>{t("Full name", "الاسم الكامل")}<input name="name" autoComplete="name" maxLength={60} required /></label>}
        {!totp && <label>{t("Email", "البريد الإلكتروني")}<input name="email" type="email" autoComplete="email" dir="ltr" value={email} onChange={(event) => setEmail(event.target.value)} maxLength={254} readOnly={resetting || busy} required /></label>}
        {requiresCode && <label>{t("Six-digit code", "الكود المكوّن من ستة أرقام")}<input name="code" inputMode="numeric" autoComplete="one-time-code" dir="ltr" pattern="[0-9٠-٩۰-۹]{6}" maxLength={6} required /></label>}
        {requiresPassword && <label>{resetting ? t("New password", "كلمة المرور الجديدة") : t("Password", "كلمة المرور")}<input name="password" type="password" autoComplete={signup || resetting ? "new-password" : "current-password"} minLength={signup || resetting ? 12 : undefined} maxLength={128} required />{signup && <small className="claim-meta">{t("At least 12 characters. Not a common password, and not your name or email.", "12 حرفاً على الأقل. مش كلمة شائعة، ومش اسمك أو بريدك.")}</small>}</label>}
        {resetting && <label>{t("Confirm new password", "أكّد كلمة المرور الجديدة")}<input name="confirmPassword" type="password" autoComplete="new-password" minLength={12} maxLength={128} required /></label>}
        {signup && <label className="check-label"><input type="checkbox" required />{t("I will use synthetic data for this local demonstration.", "سأستخدم بيانات وهمية في النسخة التجريبية المحلية.")}</label>}
        {!teacher && stage === "login" && <p className="notice">{t("Private/incognito browsing uses one of your 2 device slots.", "التصفح الخاص (incognito) بيستهلك واحد من خانتين الأجهزة بتاعتك.")}</p>}
        {error && <p className="error" role="alert">{error}</p>}
        {info && <p className="notice" role="status">{info}</p>}
        <button className="button button-primary" disabled={busy}>{busy ? t("Please wait…", "لحظة من فضلك…") : requestingReset ? t("Send reset code", "ابعت كود تغيير كلمة المرور") : title} <ArrowUpRight size={17} aria-hidden /></button>
      </form>
      {!teacher && stage === "login" && <button type="button" className="text-link" disabled={busy} onClick={() => transition("signup")}>{t("Create an account", "اعمل حساب")}</button>}
      {!teacher && stage === "login" && (selfReset
        ? <button type="button" className="text-link" disabled={busy} onClick={() => transition("request-reset")}>{t("Forgot your password?", "نسيت كلمة المرور؟")}</button>
        : <p className="notice">{teacherName
          ? t(`Forgot your password? Ask ${teacherName} to reset it.`, `نسيت كلمة المرور؟ اطلب من ${teacherName} إعادة تعيينها.`)
          : t("Forgot your password? Ask your teacher to reset it.", "نسيت كلمة المرور؟ اطلب من المدرّس إعادة تعيينها.")}</p>)}
      {(verify || resetting) && <button type="button" className="text-link" disabled={busy || !email.trim()} onClick={resend}>{t("Send a new code", "ابعت كود جديد")}</button>}
      {resetting && <button type="button" className="text-link" disabled={busy} onClick={() => transition("request-reset")}>{t("Use a different email", "استخدم بريد إلكتروني تاني")}</button>}
      {stage !== "login" && <button type="button" className="text-link" disabled={busy} onClick={() => transition("login")}>{t("Back to sign in", "العودة لتسجيل الدخول")}</button>}
    </div>
  );
}
