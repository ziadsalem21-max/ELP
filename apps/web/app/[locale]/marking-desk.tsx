"use client";

import { useCallback, useEffect, useState, type FocusEvent } from "react";
import { ArrowRight, Check, Pause, Play } from "lucide-react";
import { localized, type Locale } from "../../lib/content";

export type Mistake = {
  year: 1 | 2 | 3;
  before: string;
  wrong: string;
  right: string;
  after: string;
  rule: { en: string; ar: string };
};

const INTERVAL_MS = 5000;

/**
 * lib/mistakes.json stores full sentences: `before` is the wrong sentence (containing `wrong`)
 * and `after` the corrected one. A mistake whose `before` does not contain `wrong` is
 * treated as the older shape, where `before` and `after` are the text around the span.
 */
function split(item: Mistake) {
  const at = item.before.indexOf(item.wrong);
  if (at < 0) return { lead: `${item.before} `, tail: ` ${item.after}` };
  return { lead: item.before.slice(0, at), tail: item.before.slice(at + item.wrong.length) };
}

/**
 * An answer sheet with one real exam mistake at a time: the wrong words are struck
 * in red pen, the correction is handwritten above, and a one-line rule follows.
 * The first mistake is server-rendered in its final corrected state, so the page is
 * complete without JS. Drawing animation only plays after the first advance, and
 * never under prefers-reduced-motion.
 */
export function MarkingDesk({ locale, mistakes }: { locale: Locale; mistakes: Mistake[] }) {
  const t = (en: string, ar: string) => localized(locale, en, ar);
  const count = mistakes.length;
  const [index, setIndex] = useState(0);
  const [played, setPlayed] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [hidden, setHidden] = useState(false);
  const [reduced, setReduced] = useState(false);
  const [userPaused, setUserPaused] = useState(false);

  useEffect(() => {
    const query = window.matchMedia("(prefers-reduced-motion: reduce)");
    const sync = () => setReduced(query.matches);
    const visibility = () => setHidden(document.hidden);
    sync();
    visibility();
    query.addEventListener("change", sync);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      query.removeEventListener("change", sync);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, []);

  const advance = useCallback(() => {
    setPlayed(true);
    setIndex((current) => (current + 1) % count);
  }, [count]);

  const running = count > 1 && !reduced && !userPaused && !hovered && !focused && !hidden;
  useEffect(() => {
    if (!running) return;
    const timer = window.setTimeout(advance, INTERVAL_MS);
    return () => window.clearTimeout(timer);
  }, [running, index, advance]);

  if (!count) return null;
  const item = mistakes[index];
  const { lead, tail } = split(item);
  const number = new Intl.NumberFormat(locale === "ar" ? "ar-EG" : "en");
  const classLabel = [
    t("1st Sec.", "الأول الثانوي"),
    t("2nd Sec.", "الثاني الثانوي"),
    t("3rd Sec.", "الثالث الثانوي"),
  ][item.year - 1];
  const playing = played && !reduced;

  return (
    <div
      className="desk"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={(event: FocusEvent<HTMLElement>) => { if (event.target.matches(":focus-visible")) setFocused(true); }}
      onBlur={(event: FocusEvent<HTMLElement>) => { if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false); }}
    >
      <div className="sheet" role="group" aria-roledescription={t("answer sheet", "ورقة إجابة")} aria-label={t("Marking desk: real exam mistakes, corrected", "مكتب التصحيح: أخطاء امتحانات حقيقية بعد تصحيحها")}>
        <div className="sheet-head">
          <span>{t("Name:", "الاسم:")} <span className="blank" /></span>
          <span>{t("Class:", "الصف:")} <span className="written">{classLabel}</span></span>
        </div>
        <div className="sheet-body" onClick={advance}>
          <p key={index} className={`desk-sentence${playing ? " is-playing" : ""}`} lang="en">
            <bdi dir="ltr">
              {lead}
              <span className="fix">
                <del className="wrong">
                  {item.wrong}
                  <svg className="strike" viewBox="0 0 100 24" preserveAspectRatio="none" aria-hidden focusable="false">
                    <path pathLength={100} d="M1 15C18 9 36 19 58 12S88 11 99 8" />
                  </svg>
                </del>
                <ins className="right">{item.right}</ins>
              </span>
              {tail}
            </bdi>
          </p>
          <div className="desk-rule" aria-live="polite" aria-atomic="true">
            <p key={index} className={`rule-text${playing ? " is-playing" : ""}`}>
              <span className="rule-label">{t("Rule", "القاعدة")}</span> {item.rule[locale]}
            </p>
          </div>
        </div>
        <div className="sheet-foot">
          <span className="desk-count" aria-label={t(`Mistake ${index + 1} of ${count}`, `الغلطة ${number.format(index + 1)} من ${number.format(count)}`)}>
            <Check size={16} aria-hidden /> <bdi dir="ltr">{number.format(index + 1)}/{number.format(count)}</bdi>
          </span>
          <span className="desk-controls">
            {!reduced && count > 1 && (
              <button type="button" className="desk-pause" onClick={() => setUserPaused((value) => !value)} aria-pressed={userPaused} aria-label={userPaused ? t("Resume automatic changes", "استئناف التغيير التلقائي") : t("Pause automatic changes", "إيقاف التغيير التلقائي")}>
                {userPaused ? <Play size={16} aria-hidden /> : <Pause size={16} aria-hidden />}
              </button>
            )}
            <button type="button" className="desk-next" onClick={advance}>
              {t("Next mistake", "الغلطة التالية")} <ArrowRight className="arrow-icon" size={16} aria-hidden />
            </button>
          </span>
        </div>
      </div>
    </div>
  );
}
