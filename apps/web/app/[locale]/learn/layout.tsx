import { notFound } from "next/navigation";
import type { ReactNode } from "react";
import { words, readPublicContent } from "../public-content";
import { SiteFooter, SiteHeader } from "../site";
import { StudentShell } from "./student-shell";

/** Wraps every /learn page so the session, payment data and tab bar persist while the student moves between tabs. */
export default async function LearnLayout({ children, params }: { children: ReactNode; params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  if (locale !== "en" && locale !== "ar") notFound();
  const content = await readPublicContent();
  const teacherName = words(content.homepage?.teacherName, locale);
  return (
    <>
      <SiteHeader locale={locale} path="auto" />
      <StudentShell locale={locale} teacherName={teacherName}>{children}</StudentShell>
      <SiteFooter locale={locale} />
    </>
  );
}
