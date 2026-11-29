"use client";

import { Moon, Sun } from "lucide-react";
import type { Locale } from "../../lib/content";

const KEY = "ter-theme";

/** Boot script for <head>: applies a saved choice before first paint (no flash). */
export const themeBootScript = `try{var t=localStorage.getItem("${KEY}");if(t==="dark"||t==="light")document.documentElement.dataset.theme=t}catch(e){}`;

function currentlyDark() {
  const chosen = document.documentElement.dataset.theme;
  if (chosen === "dark" || chosen === "light") return chosen === "dark";
  return window.matchMedia("(prefers-color-scheme: dark)").matches;
}

/** Switches between light and dark. Both icons render on the server; CSS shows the right one, so there's no hydration mismatch. */
export function ThemeToggle({ locale }: { locale: Locale }) {
  const label = locale === "ar" ? "تبديل الوضع الليلي" : "Toggle dark mode";
  return (
    <button
      type="button"
      className="theme-toggle"
      aria-label={label}
      title={label}
      onClick={() => {
        const next = currentlyDark() ? "light" : "dark";
        document.documentElement.dataset.theme = next;
        try { localStorage.setItem(KEY, next); } catch { /* private mode: the choice lasts for this page only */ }
      }}
    >
      <Moon className="icon-moon" size={18} aria-hidden />
      <Sun className="icon-sun" size={18} aria-hidden />
    </button>
  );
}
