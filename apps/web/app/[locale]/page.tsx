import { notFound } from "next/navigation";
import { Home } from "./site";
import { publicMetadata, readPublicContent } from "./public-content";

type PageProps = { params: Promise<{ locale: string }> };

export async function generateMetadata({ params }: PageProps) {
  const { locale } = await params;
  if (locale !== "en" && locale !== "ar") return {};
  return publicMetadata(locale, await readPublicContent());
}

export default async function Page({ params }: PageProps) {
  const { locale } = await params;
  if (locale !== "en" && locale !== "ar") notFound();
  return <Home locale={locale} content={await readPublicContent()} />;
}
