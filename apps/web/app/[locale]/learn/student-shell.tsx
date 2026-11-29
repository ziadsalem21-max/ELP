"use client";

import { BookOpen, CircleUser, ClipboardList, House, LifeBuoy, LogOut } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { get, post, type Claim, type Course, type User } from "../../../lib/api";
import { localized, type Locale } from "../../../lib/content";
import { AuthForm } from "../auth";
import { announceSession } from "../session-event";
import "../payments-ui.css";
import "./learn.css";

export type StudentContext = {
  locale: Locale;
  t: (en: string, ar: string) => string;
  /** The signed-in student. Shared by every tab so identity is fetched once. */
  user: User;
  refreshUser: () => Promise<boolean>;
  /** Teacher's name from the CMS, or "" when it is unavailable. */
  teacherName: string;
  courses: Course[];
  setCourses: (courses: Course[]) => void;
  claims: Claim[];
  setClaims: (update: (claims: Claim[]) => Claim[]) => void;
  refreshClaims: () => Promise<void>;
  /** False until courses and claims have loaded once. */
  ready: boolean;
  dataError: string;
  /** The student's own course, when a profile exists. */
  course: Course | undefined;
  /** Access is running right now (checked against the clock, so it flips the moment the period ends). */
  active: boolean;
  /** Whole days left while active, otherwise null. */
  remainingDays: number | null;
};

const Context = createContext<StudentContext | null>(null);

export function useStudent() {
  const value = useContext(Context);
  if (!value) throw new Error("useStudent must be used inside StudentShell");
  return value;
}

const loadUser = () => get<{ user: User | null }>("/api/v1/me").then((data) => data.user);

const tabs = [
  { key: "home", path: "", icon: House, en: "Home", ar: "الرئيسية", shortAr: "الرئيسية" },
  { key: "lessons", path: "/lessons", icon: BookOpen, en: "Lessons", ar: "الدروس", shortAr: "الدروس" },
  { key: "assignments", path: "/assignments", icon: ClipboardList, en: "Assignments", ar: "الواجبات والاختبارات", shortAr: "الواجبات" },
  { key: "support", path: "/support", icon: LifeBuoy, en: "Support", ar: "الدعم", shortAr: "الدعم" },
  { key: "account", path: "/account", icon: CircleUser, en: "Account", ar: "حسابي", shortAr: "حسابي" },
] as const;

export function daysUntil(value: string, now = Date.now()) {
  return Math.max(0, Math.ceil((Date.parse(value) - now) / 86_400_000));
}

/**
 * One shell for every /learn page: auth gate, shared session and payment data, tab navigation and the greeting
 * lives in the site header (header-greeting.tsx). It sits in learn/layout.tsx, so it stays mounted while the
 * student moves between tabs and nothing about identity is fetched twice.
 */
export function StudentShell({ locale, teacherName, children }: { locale: Locale; teacherName: string; children: ReactNode }) {
  const t = (en: string, ar: string) => localized(locale, en, ar);
  const pathname = usePathname();
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [checking, setChecking] = useState(false);
  const [courses, setCourses] = useState<Course[]>([]);
  const [claims, setClaims] = useState<Claim[]>([]);
  const [ready, setReady] = useState(false);
  const [dataError, setDataError] = useState("");
  const [elapsedExpiry, setElapsedExpiry] = useState<string | null>(null);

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
      setReady(false);
      setClaims([]);
      setFailed(false);
      announceSession();
    } catch {
      setFailed(true);
    } finally {
      setChecking(false);
    }
  }

  const isStudent = user?.role === "student";
  useEffect(() => {
    if (!isStudent) return;
    let stale = false;
    Promise.all([get<{ courses: Course[] }>("/api/v1/courses"), get<{ claims: Claim[] }>("/api/v1/claims")])
      .then(([catalog, history]) => { if (!stale) { setCourses(catalog.courses); setClaims(history.claims); setDataError(""); } })
      .catch(() => { if (!stale) setDataError(t("Could not load courses and payment claims.", "تعذّر تحميل الكورس وطلبات الدفع.")); })
      .finally(() => { if (!stale) setReady(true); });
    return () => { stale = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isStudent, locale]);

  const expiresAt = user?.expiresAt ?? null;
  useEffect(() => {
    if (!expiresAt) return;
    const deadline = Date.parse(expiresAt);
    if (!Number.isFinite(deadline)) return;
    let timer: ReturnType<typeof setTimeout>;
    function tick() {
      const remaining = deadline - Date.now();
      if (remaining <= 0) setElapsedExpiry(expiresAt);
      else timer = setTimeout(tick, Math.min(remaining + 100, 2_147_483_647));
    }
    tick();
    return () => clearTimeout(timer);
  }, [expiresAt]);

  const value = useMemo<StudentContext | null>(() => {
    if (!user || user.role !== "student") return null;
    const active = Boolean(user.expiresAt && user.expiresAt !== elapsedExpiry && Date.parse(user.expiresAt) > Date.now());
    return {
      locale, t, user, refreshUser, teacherName, courses, setCourses, claims,
      setClaims: (update) => setClaims(update),
      refreshClaims: async () => { const history = await get<{ claims: Claim[] }>("/api/v1/claims"); setClaims(history.claims); },
      ready, dataError,
      course: courses.find((item) => item.id === user.courseId),
      active,
      remainingDays: active && user.expiresAt ? daysUntil(user.expiresAt) : null,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user, locale, teacherName, courses, claims, ready, dataError, elapsedExpiry]);

  const route = pathname.replace(/^\/(?:en|ar)(?=\/|$)/, "").replace(/^\/learn/, "") || "/";
  const activeTab = tabs.find((tab) => tab.path !== "" && route.startsWith(tab.path))?.key ?? "home";

  return (
    <main id="main" className="frame workspace student-shell">
      <div className="workspace-head">
        <div><span className="eyebrow">{t("Your account", "حسابك")}</span><h1>{t("Student area", "منصة الطالب")}</h1></div>
        {user && <button type="button" className="button button-outline" onClick={signOut} disabled={checking}><LogOut size={17} aria-hidden />{t("Sign out", "تسجيل الخروج")}</button>}
      </div>
      {failed && (
        <div className="panel" role="alert">
          <p>{t("The service could not be reached.", "تعذّر الاتصال بالخدمة.")}</p>
          <button type="button" className="button button-outline" onClick={refreshUser}>{t("Try again", "حاول مرة أخرى")}</button>
        </div>
      )}
      {!failed && loading && <p role="status">{t("Loading your account…", "جاري تحميل حسابك…")}</p>}
      {!failed && !loading && !user && <AuthForm locale={locale} teacher={false} onSession={refreshUser} teacherName={teacherName} />}
      {!failed && user && user.role !== "student" && (
        <Link className="button button-primary" href={`/${locale}/teacher`}>{t("Open teacher console", "افتح لوحة المدرّس")}</Link>
      )}
      {!failed && value && (
        <Context.Provider value={value}>
          <nav className="st-tabs" aria-label={t("Student area", "منصة الطالب")}>
            {tabs.map((tab) => {
              const Icon = tab.icon;
              return <Link key={tab.key} className="st-tab" href={`/${locale}/learn${tab.path}`} aria-current={activeTab === tab.key ? "page" : undefined}>
                <Icon size={18} aria-hidden />
                <span className="st-tab-full">{t(tab.en, tab.ar)}</span>
                <span className="st-tab-short">{t(tab.en, tab.shortAr)}</span>
              </Link>;
            })}
          </nav>
          {children}
        </Context.Provider>
      )}
    </main>
  );
}
