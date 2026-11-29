import { notFound } from "next/navigation";
import { SiteFooter, SiteHeader } from "../site";
import { Portal } from "../portal";

export default async function Teacher({ params }: { params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  if (locale !== "en" && locale !== "ar") notFound();
  return (
    <>
      <SiteHeader locale={locale} path="/teacher" />
      <Portal locale={locale} teacher />
      <SiteFooter locale={locale} />
    </>
  );
}
