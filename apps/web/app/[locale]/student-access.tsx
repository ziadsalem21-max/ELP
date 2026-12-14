"use client";

import { Search } from "lucide-react";
import Link from "next/link";
import { useState, type FormEvent } from "react";
import { ApiError, get, post } from "../../lib/api";
import { localized, type Locale } from "../../lib/content";
import { dateTime } from "./payments";
import { StudentDevices } from "./student-devices";
import { CorrectName, ResetPassword, StudentLoginSettings } from "./student-login";
import "./student-access.css";

const directory = "/api/v1/admin/students";
const actions = {
  grant: ["Grant 30 days", "امنح اشتراك ٣٠ يوم"],
  renew: ["Renew for 30 days", "جدّد الاشتراك ٣٠ يوم"],
  extend: ["Extend access", "مدّد الاشتراك"],
  revoke: ["Revoke access", "ألغِ الاشتراك"],
  suspend: ["Suspend account", "أوقف الحساب مؤقتًا"],
  ban: ["Ban account", "احظر الحساب"],
  reactivate: ["Reactivate account", "أعد تفعيل الحساب"],
} as const;
const states = {
  active: ["Active", "نشط"], suspended: ["Suspended", "موقوف مؤقتًا"], banned: ["Banned", "محظور"],
  none: ["No subscription", "بدون اشتراك"], expired: ["Expired", "منتهي"], revoked: ["Revoked", "تم الإلغاء"],
} as const;
type Action = keyof typeof actions;
type AccessState = {
  status: "active" | "suspended" | "banned";
  access: "none" | "active" | "expired" | "revoked";
  expiresAt: string | null;
};
type AccessStudent = AccessState & {
  publicId: string; name: string; email: string; courseId: string | null;
  courseTitleEn: string | null; courseTitleAr: string | null; version: string;
};
type AccessEvent = {
  id: string; actorName: string; action: Action; reason: string | null; days: number | null;
  before: AccessState; after: AccessState; createdAt: string;
};
type Detail = { student: AccessStudent; history: AccessEvent[] };
type Change = { key: string; action: Action; expectedVersion: string; days?: number; reason?: string };

function actionsFor(student: AccessStudent): Action[] {
  if (student.status === "banned") return ["reactivate"];
  if (student.status === "suspended") return ["reactivate", "ban"];
  const account: Action[] = ["suspend", "ban"];
  if (!student.courseId) return account;
  switch (student.access) {
    case "active": return ["renew", "extend", "revoke", ...account];
    case "expired": return ["renew", "grant", ...account];
    default: return ["grant", ...account];
  }
}

export function StudentAccess({ locale }: { locale: Locale }) {
  const t = (en: string, ar: string) => localized(locale, en, ar);
  const label = ([en, ar]: readonly [string, string]) => t(en, ar);
  const [results, setResults] = useState<AccessStudent[] | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [action, setAction] = useState<Action | "">("");
  const [review, setReview] = useState<Change | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  function setCurrent(next: Detail) {
    setDetail(next);
    setAction("");
    setReview(null);
    setResults((current) => current?.map((item) => item.publicId === next.student.publicId ? next.student : item) ?? null);
  }

  function explain(cause: unknown) {
    if (cause instanceof ApiError && [401, 403].includes(cause.status)) {
      return t("Sign in with your authenticator again.", "سجّل الدخول مرة أخرى بكود المصادقة.");
    }
    return t("The request could not be completed. Try again.", "تعذّر تنفيذ الطلب. جرّب مرة أخرى.");
  }

  async function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const filters = new URLSearchParams();
    for (const [key, value] of new FormData(event.currentTarget)) {
      const term = String(value).trim();
      if (term) filters.set(key, term);
    }
    setBusy(true);
    setError("");
    setNotice("");
    setDetail(null);
    setReview(null);
    setResults(null);
    try {
      const found = await get<{ students: AccessStudent[] }>(`${directory}?${filters}`);
      setResults(found.students);
    } catch (cause) {
      setError(explain(cause));
    } finally {
      setBusy(false);
    }
  }

  async function select(publicId: string) {
    if (busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    setDetail(null);
    setReview(null);
    try {
      setCurrent(await get<Detail>(`${directory}/${encodeURIComponent(publicId)}/access`));
    } catch (cause) {
      setError(explain(cause));
    } finally {
      setBusy(false);
    }
  }

  function prepare(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!detail || !action || busy) return;
    const data = new FormData(event.currentTarget);
    setReview({ key: crypto.randomUUID(), expectedVersion: detail.student.version, action,
      days: action === "extend" ? Number(data.get("days")) : undefined,
      reason: String(data.get("reason") ?? "").trim() || undefined });
    setNotice("");
    setError("");
  }

  async function confirm() {
    if (!detail || !review || busy) return;
    const { key, ...body } = review;
    const url = `${directory}/${encodeURIComponent(detail.student.publicId)}/access`;
    setBusy(true);
    setError("");
    try {
      setCurrent(await post<Detail>(url, body, { "Idempotency-Key": key }));
      setNotice(t("Access change recorded.", "تم تسجيل تغيير الصلاحيات."));
    } catch (cause) {
      if (cause instanceof ApiError && ["access_changed", "access_action_unavailable", "idempotency_conflict"].includes(cause.code)) {
        setReview(null);
        try {
          setCurrent(await get<Detail>(url));
          setError(t("Access changed since you opened this record. Review the updated details before continuing.", "الصلاحيات اتغيرت بعد فتح السجل. راجع البيانات المحدّثة قبل المتابعة."));
        } catch (reloadError) {
          setDetail(null);
          setError(explain(reloadError));
        }
      } else setError(explain(cause));
    } finally {
      setBusy(false);
    }
  }

  const student = detail?.student;
  const courses = student?.courseTitleEn && student.courseTitleAr ? t(student.courseTitleEn, student.courseTitleAr) : t("No course selected", "لم يتم اختيار كورس");
  return <section className="panel access-console" aria-labelledby="access-heading">
    <h2 id="access-heading">{t("Students and access", "الطلاب والصلاحيات")}</h2>
    <StudentLoginSettings locale={locale} />
    <form className="form access-search" onSubmit={search}>
      <label>{t("Name, email or student ID", "الاسم أو البريد الإلكتروني أو رقم الطالب")}
        <input type="search" name="q" minLength={2} maxLength={140} disabled={busy} />
      </label>
      <label>{t("Academic year", "السنة الدراسية")}
        <select name="year" disabled={busy}>
          <option value="">{t("All years", "كل السنوات")}</option>
          <option value="1">{t("First year", "السنة الأولى")}</option>
          <option value="2">{t("Second year", "السنة الثانية")}</option>
          <option value="3">{t("Third year", "السنة الثالثة")}</option>
        </select>
      </label>
      <label>{t("Account status", "حالة الحساب")}
        <select name="status" disabled={busy}>
          <option value="">{t("All statuses", "كل الحالات")}</option>
          {(["active", "suspended", "banned"] as const).map((status) => <option key={status} value={status}>{label(states[status])}</option>)}
        </select>
      </label>
      <button className="button button-primary" disabled={busy}><Search size={17} aria-hidden />{t("Search students", "ابحث عن الطلاب")}</button>
    </form>
    {error && <p className="error" role="alert">{error}</p>}
    {notice && <p className="notice" role="status">{notice}</p>}
    {results?.length === 25 && <p className="claim-meta">{t("Showing the first 25 matches. Refine your search to find a specific student.", "معروض أول ٢٥ نتيجة. ضيّق البحث لو بتدور على طالب معيّن.")}</p>}
    {results && (!results.length ? <p role="status">{t("No students match that search.", "مفيش طلاب مطابقين للبحث.")}</p> : <div className="access-grid">
      <ul className="access-results">
        {results.map((item) => <li key={item.publicId}>
          <button type="button" disabled={busy} aria-pressed={item.publicId === student?.publicId}
            aria-label={`${t("Manage access for", "إدارة صلاحيات")} ${item.name} (${item.publicId})`} onClick={() => void select(item.publicId)}>
            <strong><bdi>{item.name}</bdi></strong><small><bdi>{item.publicId}</bdi> · {label(states[item.status])}</small>
          </button>
        </li>)}
      </ul>
      {student && detail && <article className="access-record" aria-labelledby="access-student-name">
        <h3 id="access-student-name"><bdi>{student.name}</bdi></h3>
        <p className="claim-meta"><bdi>{student.publicId}</bdi> · <bdi>{student.email}</bdi></p>
        <dl className="access-facts">
          <div><dt>{t("Account", "الحساب")}</dt><dd>{label(states[student.status])}</dd></div>
          <div><dt>{t("Course", "الكورس")}</dt><dd>{courses}</dd></div>
          <div><dt>{t("Subscription", "الاشتراك")}</dt><dd>{label(states[student.access])}</dd></div>
          {student.expiresAt && <div><dt>{t("Expiry", "تاريخ الانتهاء")}</dt><dd><bdi>{dateTime(locale, student.expiresAt)}</bdi></dd></div>}
        </dl>
        {review && <div className="access-review" aria-label={t("Confirm access change", "تأكيد تغيير الصلاحيات")}>
          <strong>{label(actions[review.action])}{review.days && ` · ${new Intl.NumberFormat(locale).format(review.days)} ${t("days", "يوم")}`}</strong>
          {(review.action === "revoke" || review.action === "suspend" || review.action === "ban") &&
            <p>{t("This ends the student’s current access to protected course materials.", "ده هيوقف وصول الطالب الحالي لمحتوى الكورس المحمي.")}</p>}
          {review.reason && <p><bdi>{review.reason}</bdi></p>}
          <div className="access-buttons">
            <button type="button" className="button button-primary" disabled={busy} onClick={() => void confirm()}>{t("Confirm change", "أكّد التغيير")}</button>
            <button type="button" className="button button-outline" disabled={busy} onClick={() => setReview(null)}>{t("Cancel", "إلغاء")}</button>
          </div>
        </div>}
        <div className="access-buttons"><ResetPassword locale={locale} student={student} disabled={busy} /><CorrectName key={student.publicId} locale={locale} student={student} disabled={busy} />
          <Link className="button button-outline" href={`/${locale}/teacher/students/${encodeURIComponent(student.publicId)}`}>{t("Detailed summary", "ملخص تفصيلي")}</Link></div>
        <StudentDevices key={student.publicId} locale={locale} student={student} disabled={busy} />
        <form className="form access-action" hidden={Boolean(review)} onSubmit={prepare} key={student.version}>
          <label>{t("Access action", "إجراء الصلاحيات")}
            <select aria-label={t("Access action", "إجراء الصلاحيات")} value={action} required disabled={busy} onChange={(event) => setAction(event.target.value as Action | "")}>
              <option value="">{t("Choose an action", "اختار إجراء")}</option>
              {actionsFor(student).map((option) => <option key={option} value={option}>{label(actions[option])}</option>)}
            </select>
          </label>
          {action === "extend" && <label>{t("Days to add", "عدد الأيام الإضافية")}<input type="number" min={1} max={365} name="days" required disabled={busy} /></label>}
          <label>{t("Reason (optional)", "السبب (اختياري)")}<input name="reason" maxLength={500} disabled={busy} /></label>
          <button className="button button-outline" disabled={!action || busy}>{t("Review change", "راجع التغيير")}</button>
        </form>
        <section className="access-history" aria-labelledby="access-history-heading">
          <h3 id="access-history-heading">{t("Access history", "سجل الصلاحيات")}</h3>
          {detail.history.length ? <ol>
            {detail.history.map((item) => <li key={item.id}>
              <strong>{label(actions[item.action])}</strong>
              <p className="claim-meta"><bdi>{dateTime(locale, item.createdAt)}</bdi> · <bdi>{item.actorName}</bdi></p>
              <p>{label(states[item.after.status])} · {label(states[item.after.access])}{item.after.expiresAt && <> · <bdi>{dateTime(locale, item.after.expiresAt)}</bdi></>}</p>
              {item.reason && <p><bdi>{item.reason}</bdi></p>}
            </li>)}
          </ol> : <p>{t("No access changes recorded.", "لسه مفيش تغييرات مسجلة.")}</p>}
        </section>
      </article>}
    </div>)}
  </section>;
}
