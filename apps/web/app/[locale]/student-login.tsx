"use client";

import { Check, Copy, KeyRound, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { ApiError, get, post } from "../../lib/api";
import { localized, type Locale } from "../../lib/content";
import { useConfirm } from "./confirm-dialog";
import "./confirm-dialog.css";

type Reset = { temporaryPassword: string; student: { publicId: string; name: string; email: string } };

function explain(locale: Locale, cause: unknown) {
  const t = (en: string, ar: string) => localized(locale, en, ar);
  return cause instanceof ApiError && [401, 403].includes(cause.status)
    ? t("Sign in with your authenticator again.", "سجّل الدخول مرة أخرى بكود المصادقة.")
    : t("The request could not be completed. Try again.", "تعذّر تنفيذ الطلب. جرّب مرة أخرى.");
}

/**
 * Teacher action: issue a temporary password for a student. The password exists only in this component's state while
 * the result dialog is open. It is never written to storage, the URL or the console.
 */
export function ResetPassword({ locale, student, disabled = false }: {
  locale: Locale;
  student: { publicId: string; name: string; email: string };
  disabled?: boolean;
}) {
  const t = (en: string, ar: string) => localized(locale, en, ar);
  const [confirm, dialog] = useConfirm();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<Reset | null>(null);

  async function reset() {
    if (busy) return;
    const ok = await confirm({
      title: t("Reset this student’s password?", "تعيد تعيين كلمة مرور الطالب؟"),
      body: t("A new temporary password is created and the student is signed out everywhere. The old password stops working immediately.",
        "هيتعمل كلمة مرور مؤقتة جديدة والطالب هيتسجّل خروجه من كل الأجهزة. كلمة المرور القديمة بتتوقف فوراً."),
      details: [
        { label: t("Student", "الطالب"), value: <bdi>{student.name}</bdi> },
        { label: t("Email", "البريد الإلكتروني"), value: <bdi>{student.email}</bdi> },
        { label: t("Student ID", "رقم الطالب"), value: <bdi>{student.publicId}</bdi> },
      ],
      confirmLabel: t("Reset password", "أعد تعيين كلمة المرور"),
      cancelLabel: t("Cancel", "إلغاء"),
      tone: "danger",
    });
    if (!ok) return;
    setBusy(true);
    setError("");
    try {
      setResult(await post<Reset>(`/api/v1/admin/students/${encodeURIComponent(student.publicId)}/reset-password`, {}));
    } catch (cause) {
      setError(explain(locale, cause));
    } finally {
      setBusy(false);
    }
  }

  return <>
    <button type="button" className="button button-outline" disabled={disabled || busy} onClick={() => void reset()}>
      <KeyRound size={16} aria-hidden />{t("Reset password", "إعادة تعيين كلمة المرور")}
    </button>
    {error && <p className="error" role="alert">{error}</p>}
    {dialog}
    {result && <PasswordResult locale={locale} result={result} onClose={() => setResult(null)} />}
  </>;
}

function PasswordResult({ locale, result, onClose }: { locale: Locale; result: Reset; onClose: () => void }) {
  const t = (en: string, ar: string) => localized(locale, en, ar);
  const ref = useRef<HTMLDialogElement>(null);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);

  async function copy() {
    try {
      await navigator.clipboard.writeText(result.temporaryPassword);
      setCopied(true);
    } catch {
      // Clipboard blocked: select the text so the teacher can copy it by hand.
      const node = document.getElementById("temporary-password");
      const selection = getSelection();
      if (node && selection) {
        const range = document.createRange();
        range.selectNodeContents(node);
        selection.removeAllRanges();
        selection.addRange(range);
      }
    }
  }

  return <dialog ref={ref} className="confirm-dialog confirm-default" aria-labelledby="password-result-title"
    onCancel={(event) => { event.preventDefault(); onClose(); }}>
    <div className="confirm-card">
      <header className="confirm-head">
        <span className="confirm-icon" aria-hidden><KeyRound size={22} /></span>
        <h2 id="password-result-title">{t("Temporary password", "كلمة المرور المؤقتة")}</h2>
        <button type="button" className="confirm-close" onClick={onClose} aria-label={t("Close", "إغلاق")}><X size={18} aria-hidden /></button>
      </header>
      <div className="confirm-body">
        <p><bdi>{result.student.name}</bdi> · <bdi>{result.student.email}</bdi></p>
        <p role="status"><strong>{t("This is shown only once.", "ده بيظهر مرة واحدة بس.")}</strong>{" "}
          {t("Copy it and give it to the student now. It cannot be viewed again. Reset again if it is lost.",
            "انسخها وادّيها للطالب دلوقتي. مش هتتعرض تاني، ولو ضاعت أعد التعيين.")}</p>
      </div>
      <p className="temp-password"><code id="temporary-password" dir="ltr">{result.temporaryPassword}</code></p>
      <footer className="confirm-actions">
        <button type="button" className="button button-outline" onClick={() => void copy()}>
          {copied ? <Check size={16} aria-hidden /> : <Copy size={16} aria-hidden />}{copied ? t("Copied", "تم النسخ") : t("Copy", "انسخ")}
        </button>
        <button type="button" className="button button-primary" onClick={onClose} autoFocus>{t("Done", "تم")}</button>
      </footer>
    </div>
  </dialog>;
}

/** Teacher setting: may students reset their own password by email? Default off. */
export function StudentLoginSettings({ locale }: { locale: Locale }): ReactNode {
  const t = (en: string, ar: string) => localized(locale, en, ar);
  const [value, setValue] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(() => {
    get<{ studentSelfReset: boolean }>("/api/v1/admin/settings")
      .then((settings) => setValue(settings.studentSelfReset))
      .catch((cause) => setError(explain(locale, cause)));
  }, [locale]);
  useEffect(load, [load]);

  async function change(next: boolean) {
    setBusy(true);
    setError("");
    try {
      const settings = await get<{ studentSelfReset: boolean }>("/api/v1/admin/settings/student-self-reset", {
        method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enabled: next }),
      });
      setValue(settings.studentSelfReset);
    } catch (cause) {
      setError(explain(locale, cause));
    } finally {
      setBusy(false);
    }
  }

  return <div className="login-settings">
    <label className="check-label">
      <input type="checkbox" checked={value === true} disabled={busy || value === null} onChange={(event) => void change(event.target.checked)} />
      {t("Allow students to reset their own password by email", "السماح للطلاب بإعادة تعيين كلمة المرور بأنفسهم عن طريق البريد")}
    </label>
    <p className="claim-meta">{t("Off by default. While it is off, students ask you to reset their password.", "مغلق افتراضياً. وهو مغلق الطلاب بيطلبوا منك إعادة التعيين.")}</p>
    {error && <p className="error" role="alert">{error}</p>}
  </div>;
}

/** Teacher action: correct a student’s name (students cannot rename themselves). Audited on the server. */
export function CorrectName({ locale, student, disabled = false }: {
  locale: Locale;
  student: { publicId: string; name: string };
  disabled?: boolean;
}) {
  const t = (en: string, ar: string) => localized(locale, en, ar);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState("");

  async function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = String(new FormData(event.currentTarget).get("name") ?? "");
    setBusy(true);
    setError("");
    try {
      const result = await post<{ student: { name: string } }>(`/api/v1/admin/students/${encodeURIComponent(student.publicId)}/name`, { name });
      setSaved(result.student.name);
      setOpen(false);
    } catch (cause) {
      setError(cause instanceof ApiError && cause.code === "invalid_name"
        ? t("Use 1 to 60 letters, spaces, dots, apostrophes or hyphens.", "اكتب من 1 إلى 60 حرفاً، بحروف ومسافات ونقاط وشرطات فقط.")
        : explain(locale, cause));
    } finally {
      setBusy(false);
    }
  }

  return <>
    <button type="button" className="button button-outline" disabled={disabled || busy} onClick={() => setOpen(!open)}>
      {t("Correct name", "تصحيح الاسم")}
    </button>
    {open && <form className="form" onSubmit={(event) => void save(event)}>
      <label>{t("Correct name", "تصحيح الاسم")}
        <input name="name" defaultValue={saved || student.name} maxLength={60} required />
      </label>
      <button className="button button-primary" disabled={busy}>{t("Save name", "احفظ الاسم")}</button>
    </form>}
    {saved && <p className="notice" role="status">{t("Name saved: ", "تم حفظ الاسم: ")}<bdi>{saved}</bdi></p>}
    {error && <p className="error" role="alert">{error}</p>}
  </>;
}
