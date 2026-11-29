"use client";

import { Globe2 } from "lucide-react";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import type { Locale } from "../../lib/content";

/** `path="auto"` follows the current route (used under layouts that do not know their own path, like /learn). */
export function LocaleSwitch({ locale, path }: { locale: Locale; path: string }) {
  const nextLocale = locale === "en" ? "ar" : "en";
  const pathname = usePathname();
  const [search, setSearch] = useState("");
  useEffect(() => { if (path === "auto") setSearch(window.location.search); }, [path, pathname]);
  const target = path === "auto" ? `${pathname.replace(/^\/(?:en|ar)(?=\/|$)/, "")}${search}` : path;
  return (
    <a
      className="language"
      href={`/${nextLocale}${target}`}
      onClick={() => {
        const secure = location.protocol === "https:" ? "; Secure" : "";
        document.cookie = `ziad_locale=${nextLocale}; Path=/; Max-Age=31536000; SameSite=Lax${secure}`;
      }}
      lang={nextLocale}
      aria-label={locale === "ar" ? "Switch to English" : "العربية"}
    >
      <Globe2 size={16} aria-hidden /> {locale === "ar" ? "EN" : "العربية"}
    </a>
  );
}
