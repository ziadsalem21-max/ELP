import "@fontsource-variable/readex-pro";
import "@fontsource-variable/caveat";
import "@fontsource/aref-ruqaa/400.css";
import "@fontsource/aref-ruqaa/700.css";
import "@fontsource-variable/cairo";
import "./styles.css";
import { headers } from "next/headers";
import type { Metadata } from "next";
import type { ReactNode } from "react";
import { themeBootScript } from "./[locale]/theme-toggle";

export const metadata: Metadata = {
  title: "The English Room | ZIAD",
  description: "English lessons for Egyptian secondary-school students.",
};

export default async function Layout({ children }: { children: ReactNode }) {
  const requestHeaders = await headers();
  const locale = requestHeaders.get("x-ziad-locale") === "ar" ? "ar" : "en";
  const nonce = requestHeaders.get("x-nonce") ?? undefined;
  return (
    <html lang={locale} dir={locale === "ar" ? "rtl" : "ltr"} suppressHydrationWarning>
      <head><script nonce={nonce} dangerouslySetInnerHTML={{ __html: themeBootScript }} /></head>
      <body>{children}</body>
    </html>
  );
}
