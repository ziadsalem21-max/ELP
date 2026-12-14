import { notFound } from "next/navigation";
import { SiteFooter, SiteHeader } from "../../../site";
import { StudentSummary } from "../../../student-summary";

export default async function StudentSummaryPage({ params }: { params: Promise<{ locale: string; publicId: string }> }) {
  const { locale, publicId } = await params;
  if (locale !== "en" && locale !== "ar") notFound();
  const id = decodeURIComponent(publicId).trim().toUpperCase();
  if (!/^STU-[0-9]{4}-[0-9]{6,19}$/.test(id)) notFound();
  return (
    <>
      <SiteHeader locale={locale} path={`/teacher/students/${id}`} />
      <StudentSummary locale={locale} publicId={id} />
      <SiteFooter locale={locale} />
    </>
  );
}
