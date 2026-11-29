/**
 * Student display names are set once, at sign-up. They are normalized (NFKC, apostrophes unified, whitespace collapsed)
 * and must be 1 to 60 characters: letters in any script, combining marks, spaces and . ' - only. Control, format
 * (bidi, zero-width), private-use and line/paragraph separator characters are refused.
 */
export const nameMaxLength = 60;

const forbidden = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}]/u;
const allowed = /^\p{L}[\p{L}\p{M} .'-]*$/u;

export function normalizeName(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 400) return null;
  const folded = raw.normalize("NFKC").replace(/[‘’ʼʹ]/g, "'");
  if (forbidden.test(folded)) return null;
  const name = folded.replace(/\p{Zs}+/gu, " ").trim();
  const length = [...name].length;
  if (length < 1 || length > nameMaxLength) return null;
  return allowed.test(name) ? name : null;
}

/**
 * Impersonation guard. A name's "skeleton" drops case, punctuation, spaces and Arabic diacritics/hamza variants, so
 * "Mr. Salem Saeed", "MR SALEM  SAEED" and the full-width form all collapse to one string. A student may not register
 * a name whose skeleton is the teacher's account name or one of these reserved role names.
 */
export function nameSkeleton(name: string) {
  return name.normalize("NFKC").toLowerCase()
    .replace(/[ً-ٰٟـ]/g, "")
    .replace(/[أإآٱ]/g, "ا").replace(/ى/g, "ي").replace(/ة/g, "ه")
    .replace(/[^\p{L}]/gu, "");
}

const reservedRoles = [
  "teacher", "the teacher", "admin", "administrator", "moderator", "support", "staff", "owner", "ziad", "ziad support", "english room", "the english room",
  "mr salem", "mr salem saeed", "mr ziad", "mister salem", "ustadh salem",
  "الاستاذ سالم", "الاستاذ سالم سعيد", "استاذ سالم", "استاذ سالم سعيد", "مستر سالم", "مستر سالم سعيد", "المدرس", "المعلم", "الادارة", "الدعم الفني",
].map(nameSkeleton);
export const reservedNameSkeletons = new Set(reservedRoles);
