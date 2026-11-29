"use client";

import { useEffect, useState } from "react";
import { get, type User } from "../../lib/api";
import { localized, type Locale } from "../../lib/content";
import { sessionEvent } from "./session-event";
import "./learn/learn.css";

/**
 * "Welcome, {name}" in the site header. Reads the session once the page is interactive and renders nothing while
 * loading or when signed out, so it takes no space until there is a name to show. Re-reads after sign-in/out.
 */
export function HeaderGreeting({ locale }: { locale: Locale }) {
  const [name, setName] = useState<string | null>(null);
  useEffect(() => {
    let stale = false;
    const load = () => get<{ user: User | null }>("/api/v1/me")
      .then((data) => { if (!stale) setName(data.user?.name?.trim() || null); })
      .catch(() => { if (!stale) setName(null); });
    void load();
    window.addEventListener(sessionEvent, load);
    return () => { stale = true; window.removeEventListener(sessionEvent, load); };
  }, []);
  if (!name) return null;
  return <span className="st-greet" title={name}>{localized(locale, "Welcome, ", "أهلاً، ")}<bdi>{name}</bdi></span>;
}
