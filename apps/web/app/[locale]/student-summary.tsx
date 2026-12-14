"use client";

import { ArrowLeft, ChevronDown, Printer } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import { ApiError, get } from "../../lib/api";
import { localized, type Locale } from "../../lib/content";
import { currency, daysText, dateTime, methodLabel, planLabel } from "./payments";
import "./student-summary.css";

type Tr = { en: string; ar: string };
type Lesson = {
  lessonId: string; title: Tr; durationSeconds: number; watchedPercent: number; completed: boolean;
  resumeSeconds: number; lastWatchedAt: string | null; started: boolean;
};
type HistoryItem = {
  kind: "access" | "payment"; id: string; at: string; action: string; actorName: string; reason: string | null;
  days: number | null; endsAt: string | null; method: string | null; plan: string | null; amountMinor: number | null;
};
type Row = {
  assignmentId: string; title: Tr; kind: "assignment" | "quiz" | "exam"; dueAt: string | null; startedAt: string | null;
  submittedAt: string | null; earnedMarks: number | null; totalMarks: number | null; score: number | null;
  status: "graded" | "awaiting_marking" | "submitted" | "in_progress" | "missed" | "open" | "upcoming";
  timeTakenSeconds: number | null; submissionId: string | null; pasteAttempts: number; durationMinutes: number | null;
};
type Ticket = {
  id: string; subject: string; status: "open" | "closed"; createdAt: string; updatedAt: string;
  messages: { id: string; sender: "student" | "teacher"; body: string; createdAt: string; authorName: string | null }[];
};
type Summary = {
  generatedAt: string;
  identity: {
    name: string; publicId: string; email: string; emailVerified: boolean; year: number | null;
    courseTitleEn: string | null; courseTitleAr: string | null; joinedAt: string; lastSignIn: string | null;
    status: "active" | "suspended" | "banned";
  };
  access: {
    state: "none" | "active" | "expired" | "revoked"; active: boolean; periodStart: string | null; endsAt: string | null;
    daysLeft: number; revokedAt: string | null; history: HistoryItem[];
  };
  payments: { id: string; status: string; plan: "monthly" | "yearly"; priceMinor: number; method: "instapay" | "vodafone_cash" | "in_person";
    source: string; createdAt: string; decidedAt: string | null; decisionNote: string | null; hasReceipt: boolean }[];
  devices: { limit: number; devices: { id: string; label: string; firstSeen: string; lastSeen: string }[] };
  video: { units: { id: string; title: Tr; lessons: Lesson[] }[]; totalLessons: number; completedLessons: number; completedPercent: number };
  assessments: { rows: Row[]; averageScore: number | null; gradedCount: number };
  support: { tickets: Ticket[]; openCount: number };
  signals: { lastActivity: string | null; inactiveDays: number | null; missedLastThree: boolean; lessonsNotStarted: number; awaitingMarking: number; neverActive: boolean };
};

export function StudentSummary({ locale, publicId }: { locale: Locale; publicId: string }) {
  const t = (en: string, ar: string) => localized(locale, en, ar);
  const num = (n: number) => new Intl.NumberFormat(locale === "ar" ? "ar-EG" : "en-GB", { maximumFractionDigits: 1 }).format(n);
  const [data, setData] = useState<Summary | null>(null);
  const [error, setError] = useState<"auth" | "missing" | "failed" | "">("");
  const [loading, setLoading] = useState(true);
  const back = `/${locale}/teacher?area=students`;

  useEffect(() => {
    let stale = false;
    get<Summary>(`/api/v1/admin/students/${encodeURIComponent(publicId)}/summary`)
      .then((body) => { if (!stale) setData(body); })
      .catch((cause) => {
        if (stale) return;
        if (cause instanceof ApiError && [401, 403].includes(cause.status)) setError("auth");
        else if (cause instanceof ApiError && cause.status === 404) setError("missing");
        else setError("failed");
      })
      .finally(() => { if (!stale) setLoading(false); });
    return () => { stale = true; };
  }, [publicId]);

  // A printout shows every conversation in full, whatever is folded on screen.
  useEffect(() => {
    const openAll = () => document.querySelectorAll<HTMLDetailsElement>("details.sum-ticket").forEach((d) => { d.open = true; });
    window.addEventListener("beforeprint", openAll);
    return () => window.removeEventListener("beforeprint", openAll);
  }, []);

  const when = (value: string | null) => value ? <bdi>{dateTime(locale, value)}</bdi> : <span className="sum-dash">—</span>;
  const duration = (seconds: number) => {
    const h = Math.floor(seconds / 3600), m = Math.floor((seconds % 3600) / 60), s = seconds % 60;
    return h ? `${num(h)}${t("h", "س")} ${num(m)}${t("m", "د")}` : m ? `${num(m)}${t("m", "د")} ${num(s)}${t("s", "ث")}` : `${num(s)}${t("s", "ث")}`;
  };
  const clock = (seconds: number) => {
    const h = Math.floor(seconds / 3600), m = Math.floor((seconds % 3600) / 60), s = seconds % 60;
    const two = (n: number) => String(n).padStart(2, "0");
    return h ? `${h}:${two(m)}:${two(s)}` : `${m}:${two(s)}`;
  };

  const header = <div className="sum-top">
    <Link className="button button-small button-outline" href={back}><ArrowLeft className="sum-flip" size={16} aria-hidden />{t("Back to Students and access", "الرجوع للطلاب والصلاحيات")}</Link>
    {data && <button type="button" className="button button-small button-outline" onClick={() => window.print()}><Printer size={16} aria-hidden />{t("Print", "اطبع")}</button>}
  </div>;

  if (loading) return <main id="main" className="frame workspace sum-page">{header}<p role="status">{t("Loading the summary…", "جاري تحميل الملخص…")}</p></main>;
  if (error || !data) {
    return <main id="main" className="frame workspace sum-page">{header}
      <p className="error" role="alert">
        {error === "auth" ? t("Sign in with the teacher account and your authenticator code first, then open this page again.", "سجّل الدخول بحساب المدرّس وكود المصادقة الأول، وبعدها افتح الصفحة دي تاني.")
          : error === "missing" ? t("No student has this ID.", "مفيش طالب بالرقم ده.")
          : t("The summary could not be loaded. Try again.", "تعذّر تحميل الملخص. جرّب مرة أخرى.")}
      </p>
      {error === "auth" && <Link className="button button-primary" href={`/${locale}/teacher`}>{t("Open the teacher console", "افتح لوحة المدرّس")}</Link>}
    </main>;
  }

  const { identity, access, signals } = data;
  const statusText = { active: t("Active", "نشط"), suspended: t("Suspended", "موقوف مؤقتًا"), banned: t("Banned", "محظور") }[identity.status];
  const accessText = { none: t("No subscription", "بدون اشتراك"), active: t("Subscription active", "الاشتراك شغال"), expired: t("Expired", "منتهي"), revoked: t("Revoked", "تم الإلغاء") }[access.state];
  const start = access.periodStart ? Date.parse(access.periodStart) : null;
  const end = access.endsAt ? Date.parse(access.endsAt) : null;
  const elapsed = access.active && start && end && end > start ? Math.min(100, Math.max(0, Math.round(((Date.now() - start) / (end - start)) * 100))) : access.state === "expired" ? 100 : 0;
  const course = identity.courseTitleEn && identity.courseTitleAr ? t(identity.courseTitleEn, identity.courseTitleAr) : t("No course selected", "لم يتم اختيار كورس");
  const chips: { tone: "bad" | "warn" | "ok" | "info"; text: string }[] = [];
  if (signals.neverActive) chips.push({ tone: "warn", text: t("No activity yet", "لسه ماعملش أي نشاط") });
  if (signals.inactiveDays !== null) chips.push({ tone: "bad", text: t(`Inactive for ${num(signals.inactiveDays)} days`, `غير نشط من ${daysText("ar", signals.inactiveDays)}`) });
  if (signals.missedLastThree) chips.push({ tone: "bad", text: t("Missed the last 3 assessments", "فوّت آخر ٣ تقييمات") });
  if (signals.lessonsNotStarted > 0) chips.push({ tone: "warn", text: t(`${num(signals.lessonsNotStarted)} lessons not started`, `${num(signals.lessonsNotStarted)} دروس لم تبدأ`) });
  if (signals.awaitingMarking > 0) chips.push({ tone: "info", text: t(`${num(signals.awaitingMarking)} awaiting marking`, `${num(signals.awaitingMarking)} في انتظار التصحيح`) });
  if (!chips.length) chips.push({ tone: "ok", text: t("No concerns flagged", "مفيش ملاحظات") });

  const kind = { assignment: t("Assignment", "واجب"), quiz: t("Quiz", "اختبار قصير"), exam: t("Exam", "امتحان") };
  const rowStatus: Record<Row["status"], string> = {
    graded: t("Marked", "تم التصحيح"), awaiting_marking: t("Awaiting marking", "في انتظار التصحيح"), submitted: t("Submitted", "تم التسليم"),
    in_progress: t("In progress", "جاري الحل"), missed: t("Missed", "فات موعده"), open: t("Open, not started", "مفتوح ولم يبدأ"), upcoming: t("Upcoming", "قادم"),
  };
  const rowTone: Record<Row["status"], string> = {
    graded: "ok", awaiting_marking: "info", submitted: "info", in_progress: "warn", missed: "bad", open: "warn", upcoming: "info",
  };
  const accessAction: Record<string, string> = {
    grant: t("Access granted", "تم منح الاشتراك"), renew: t("Access renewed", "تم تجديد الاشتراك"), extend: t("Access extended", "تم تمديد الاشتراك"),
    revoke: t("Access revoked", "تم إلغاء الاشتراك"), suspend: t("Account suspended", "تم إيقاف الحساب"), ban: t("Account banned", "تم حظر الحساب"),
    reactivate: t("Account reactivated", "تم إعادة تفعيل الحساب"), approved: t("Payment approved", "تم تأكيد الدفع"),
  };
  const claimStatus = (status: string) => ({ pending: t("Waiting", "بانتظار التأكيد"), approved: t("Approved", "تم التأكيد"), rejected: t("Rejected", "مرفوض"),
    clarification_requested: t("Clarification requested", "مطلوب توضيح") } as Record<string, string>)[status] ?? status;

  return <main id="main" className="frame workspace sum-page">
    {header}

    <section className="sum-hero" aria-labelledby="sum-name">
      <div className="sum-hero-main">
        <span className="eyebrow">{t("Detailed summary", "ملخص تفصيلي")}</span>
        <h1 id="sum-name"><bdi>{identity.name}</bdi></h1>
        <p className="sum-ids"><bdi dir="ltr">{identity.publicId}</bdi> · {identity.year ? t(`Year ${identity.year}`, `السنة ${num(identity.year)}`) : t("No year", "بدون سنة")} · {course}</p>
        <div className="sum-chips">
          <span className={`sum-chip sum-${identity.status === "active" ? "ok" : "bad"}`}>{statusText}</span>
          <span className={`sum-chip sum-${access.state === "active" ? "ok" : access.state === "none" ? "info" : "bad"}`}>{accessText}</span>
          <span className={`sum-chip sum-${identity.emailVerified ? "ok" : "warn"}`}>{identity.emailVerified ? t("Email verified", "الإيميل متأكد") : t("Email not verified", "الإيميل مش متأكد")}</span>
        </div>
      </div>
      <div className="sum-access" role="group" aria-label={t("Access period", "مدة الاشتراك")}>
        <div className="sum-access-dates">
          <div><small>{t("Started", "بدأ")}</small><strong>{when(access.periodStart)}</strong></div>
          <div><small>{access.active ? t("Ends", "ينتهي") : t("Ended", "انتهى")}</small><strong>{when(access.endsAt)}</strong></div>
        </div>
        <div className="sum-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={elapsed}
          aria-label={t("Share of the access period used", "نسبة المدة المستهلكة من الاشتراك")}><span style={{ inlineSize: `${elapsed}%` }} /></div>
        <p className="sum-left">{access.active ? <><strong>{daysText(locale, access.daysLeft)}</strong> {t("left", "متبقية")}</> : accessText}</p>
      </div>
    </section>

    <ul className="sum-signals" aria-label={t("Signals", "ملاحظات")}>
      {chips.map((chip) => <li key={chip.text} className={`sum-chip sum-${chip.tone}`}>{chip.text}</li>)}
    </ul>

    <dl className="sum-facts">
      <div><dt>{t("Email", "الإيميل")}</dt><dd><bdi dir="ltr">{identity.email}</bdi></dd></div>
      <div><dt>{t("Joined", "انضم في")}</dt><dd>{when(identity.joinedAt)}</dd></div>
      <div><dt>{t("Last sign-in", "آخر دخول")}</dt><dd>{when(identity.lastSignIn)}</dd></div>
      <div><dt>{t("Last activity", "آخر نشاط")}</dt><dd>{when(signals.lastActivity)}</dd></div>
      <div><dt>{t("Lessons completed", "الدروس المكتملة")}</dt><dd>{num(data.video.completedLessons)} / {num(data.video.totalLessons)} (<bdi>{num(data.video.completedPercent)}%</bdi>)</dd></div>
      <div><dt>{t("Average mark", "متوسط الدرجات")}</dt><dd>{data.assessments.averageScore === null ? "—" : <bdi>{num(data.assessments.averageScore)}%</bdi>}</dd></div>
    </dl>

    <section className="sum-section" aria-labelledby="sum-video">
      <h2 id="sum-video">{t("Video progress", "التقدم في الفيديو")}</h2>
      <div className="sum-overall"><div className="sum-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={data.video.completedPercent}
        aria-label={t("Lessons completed", "الدروس المكتملة")}><span style={{ inlineSize: `${data.video.completedPercent}%` }} /></div>
        <span><bdi>{num(data.video.completedPercent)}%</bdi> {t("of published lessons completed", "من الدروس المنشورة اكتملت")}</span></div>
      {!data.video.units.length ? <p>{t("No published lessons for this year yet.", "مفيش دروس منشورة للسنة دي لسه.")}</p> : data.video.units.map((unit) => <div key={unit.id} className="sum-unit">
        <h3>{localized(locale, unit.title.en, unit.title.ar)}</h3>
        <ul className="sum-lessons">
          {unit.lessons.map((lesson) => <li key={lesson.lessonId}>
            <span className="sum-lesson-title"><bdi>{localized(locale, lesson.title.en, lesson.title.ar)}</bdi><small>{clock(lesson.durationSeconds)}</small></span>
            <div className={`sum-bar${lesson.completed ? " is-done" : ""}`} role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={lesson.watchedPercent}
              aria-label={localized(locale, lesson.title.en, lesson.title.ar)}><span style={{ inlineSize: `${lesson.watchedPercent}%` }} /></div>
            <strong className="sum-pct"><bdi>{num(lesson.watchedPercent)}%</bdi></strong>
            <small className="sum-when">{lesson.completed ? `${t("Completed", "مكتمل")} · ` : lesson.started ? `${t("Resume at", "يكمل من")} ${clock(lesson.resumeSeconds)} · ` : ""}{lesson.started ? when(lesson.lastWatchedAt) : t("Not started", "لم يبدأ")}</small>
          </li>)}
        </ul>
      </div>)}
    </section>

    <section className="sum-section" aria-labelledby="sum-grades">
      <h2 id="sum-grades">{t("Grades", "الدرجات")}</h2>
      {!data.assessments.rows.length ? <p>{t("No assessments for this year yet.", "مفيش تقييمات للسنة دي لسه.")}</p> : <div className="sum-scroll">
        <table className="sum-table">
          <thead><tr>
            <th scope="col">{t("Submitted", "وقت التسليم")}</th><th scope="col">{t("Type", "النوع")}</th><th scope="col">{t("Title", "العنوان")}</th>
            <th scope="col">{t("Started", "بدأ")}</th><th scope="col">{t("Time taken", "المدة")}</th>
            <th scope="col">{t("Marks", "الدرجة")}</th><th scope="col">%</th><th scope="col">{t("Status", "الحالة")}</th><th scope="col"><span className="sr-only">{t("Marking desk", "مكتب التصحيح")}</span></th>
          </tr></thead>
          <tbody>
            {data.assessments.rows.map((row) => <tr key={row.assignmentId}>
              <td>{when(row.submittedAt)}</td>
              <td>{kind[row.kind]}</td>
              <td><bdi>{localized(locale, row.title.en, row.title.ar)}</bdi>{row.pasteAttempts > 0 && <small className="sum-paste"> · {t(`${num(row.pasteAttempts)} paste attempts`, `${num(row.pasteAttempts)} محاولة لصق`)}</small>}</td>
              <td>{when(row.startedAt)}</td>
              <td>{row.timeTakenSeconds === null ? "—" : duration(row.timeTakenSeconds)}</td>
              <td>{row.earnedMarks === null ? "—" : <bdi>{num(row.earnedMarks)} / {num(row.totalMarks ?? 0)}</bdi>}</td>
              <td>{row.score === null ? "—" : <bdi>{num(row.score)}%</bdi>}</td>
              <td><span className={`sum-chip sum-${rowTone[row.status]}`}>{rowStatus[row.status]}</span></td>
              <td>{row.submissionId && <Link className="sum-link" href={`/${locale}/teacher?area=learning&submission=${row.submissionId}`}>{t("Open in marking desk", "افتح في مكتب التصحيح")}</Link>}</td>
            </tr>)}
          </tbody>
          {data.assessments.averageScore !== null && <tfoot><tr><th scope="row" colSpan={6}>{t(`Average over ${num(data.assessments.gradedCount)} marked`, `المتوسط على ${num(data.assessments.gradedCount)} تم تصحيحه`)}</th><td colSpan={3}><strong><bdi>{num(data.assessments.averageScore)}%</bdi></strong></td></tr></tfoot>}
        </table>
      </div>}
    </section>

    <section className="sum-section" aria-labelledby="sum-support">
      <h2 id="sum-support">{t("Support conversations", "محادثات المساعدة")}</h2>
      {!data.support.tickets.length ? <p>{t("This student has not contacted support.", "الطالب لم يتواصل مع المساعدة.")}</p> : data.support.tickets.map((ticket, index) => <details key={ticket.id} className="sum-ticket" open={index === 0 && ticket.status === "open"}>
        <summary>
          <span className="sum-ticket-title"><ChevronDown className="sum-caret" size={16} aria-hidden /><bdi>{ticket.subject}</bdi></span>
          <span className={`sum-chip sum-${ticket.status === "open" ? "warn" : "ok"}`}>{ticket.status === "open" ? t("Open", "مفتوح") : t("Closed", "مغلق")}</span>
          <small>{when(ticket.updatedAt)}</small>
        </summary>
        <ol className="sum-chat">
          {ticket.messages.map((message) => <li key={message.id} className={`sum-msg sum-msg-${message.sender}`}>
            <p><bdi>{message.body}</bdi></p>
            <small>{message.sender === "student" ? t("Student", "الطالب") : (message.authorName ?? t("Teacher", "المدرّس"))} · {when(message.createdAt)}</small>
          </li>)}
        </ol>
      </details>)}
    </section>

    <section className="sum-section" aria-labelledby="sum-access">
      <h2 id="sum-access">{t("Access and payments", "الاشتراك والمدفوعات")}</h2>
      {!access.history.length ? <p>{t("No access changes or approvals recorded.", "مفيش تغييرات أو موافقات مسجلة.")}</p> : <ol className="sum-timeline">
        {access.history.map((item) => <li key={`${item.kind}-${item.id}`}>
          <strong>{accessAction[item.action] ?? item.action}{item.days ? ` · ${daysText(locale, item.days)}` : ""}</strong>
          <small>{when(item.at)} · <bdi>{item.actorName}</bdi></small>
          {item.kind === "payment" && item.method && item.plan && item.amountMinor !== null && <p>{methodLabel(locale, item.method as "instapay")} · {planLabel(locale, item.plan as "monthly")} · <bdi>{currency(locale, item.amountMinor)}</bdi></p>}
          {item.endsAt && <p>{t("Access until", "الاشتراك لحد")} {when(item.endsAt)}</p>}
          {item.reason && <p><bdi>{item.reason}</bdi></p>}
        </li>)}
      </ol>}
      <h3>{t("Payment claims", "طلبات الدفع")}</h3>
      {!data.payments.length ? <p>{t("No payment claims.", "مفيش طلبات دفع.")}</p> : <div className="sum-scroll"><table className="sum-table">
        <thead><tr><th scope="col">{t("Sent", "اتبعت")}</th><th scope="col">{t("Decided", "اتقرر")}</th><th scope="col">{t("Plan", "الخطة")}</th><th scope="col">{t("Method", "الطريقة")}</th><th scope="col">{t("Amount", "المبلغ")}</th><th scope="col">{t("Status", "الحالة")}</th></tr></thead>
        <tbody>{data.payments.map((claim) => <tr key={claim.id}>
          <td>{when(claim.createdAt)}</td><td>{when(claim.decidedAt)}</td><td>{planLabel(locale, claim.plan)}</td><td>{methodLabel(locale, claim.method)}</td>
          <td><bdi>{currency(locale, claim.priceMinor)}</bdi></td>
          <td><span className={`sum-chip sum-${claim.status === "approved" ? "ok" : claim.status === "rejected" ? "bad" : "warn"}`}>{claimStatus(claim.status)}</span>{claim.decisionNote && <small className="sum-paste"> <bdi>{claim.decisionNote}</bdi></small>}</td>
        </tr>)}</tbody>
      </table></div>}
    </section>

    <section className="sum-section" aria-labelledby="sum-devices">
      <h2 id="sum-devices">{t("Devices", "الأجهزة")}</h2>
      {!data.devices.devices.length ? <p>{t("No devices registered.", "مفيش أجهزة مسجلة.")}</p> : <ul className="sum-devices">
        {data.devices.devices.map((device) => <li key={device.id}><strong><bdi>{device.label}</bdi></strong><small>{t("First seen", "أول ظهور")} {when(device.firstSeen)} · {t("Last seen", "آخر ظهور")} {when(device.lastSeen)}</small></li>)}
      </ul>}
      <p className="claim-meta">{t(`${num(data.devices.devices.length)} of ${num(data.devices.limit)} devices in use.`, `${num(data.devices.devices.length)} من ${num(data.devices.limit)} أجهزة مستخدمة.`)}</p>
    </section>

    <p className="claim-meta sum-foot">{t("Generated", "اتعمل في")} {when(data.generatedAt)}</p>
  </main>;
}
