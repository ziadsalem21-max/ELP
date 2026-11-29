import { commonLong, commonStems } from "./common-passwords.js";

/** New student passwords: 12 to 128 characters, not a known common password, not the email or the name. */
export const passwordMinLength = 12;
export const passwordMaxLength = 128;

export type PasswordProblem = "PASSWORD_TOO_SHORT" | "PASSWORD_TOO_LONG" | "PASSWORD_TOO_COMMON" | "PASSWORD_MATCHES_EMAIL" | "PASSWORD_MATCHES_NAME";

let longSet: Set<string> | undefined;
let stemSet: Set<string> | undefined;
function lists() {
  longSet ??= new Set(commonLong.split("\n"));
  stemSet ??= new Set(commonStems.split("\n"));
  return { longSet, stemSet };
}

const sequences = [
  "01234567890123456789012345678901234567890123456789",
  "98765432109876543210987654321098765432109876543210",
  "abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyz",
  "qwertyuiopasdfghjklzxcvbnmqwertyuiopasdfghjklzxcvbnm",
];
const squash = (value: string) => value.normalize("NFKC").toLowerCase().replace(/[\s._'-]+/g, "");

export function passwordProblem(password: string, context: { email?: string; name?: string } = {}): PasswordProblem | null {
  const length = [...password].length;
  if (length < passwordMinLength) return "PASSWORD_TOO_SHORT";
  if (length > passwordMaxLength) return "PASSWORD_TOO_LONG";
  const lower = password.normalize("NFKC").toLowerCase();
  const compact = squash(password);
  const email = context.email?.trim().toLowerCase();
  if (email) {
    const local = email.split("@")[0] ?? "";
    if (lower === email || lower === local || compact === squash(local)) return "PASSWORD_MATCHES_EMAIL";
  }
  if (context.name && compact === squash(context.name)) return "PASSWORD_MATCHES_NAME";
  const { longSet, stemSet } = lists();
  if (longSet.has(lower) || longSet.has(compact)) return "PASSWORD_TOO_COMMON";
  // A common word with digits or symbols appended ("football12345!") is just as guessable.
  const stem = lower.replace(/[0-9!@#$%^&*()_+=.,?\-\s]+$/u, "");
  if (stem.length >= 4 && stem !== lower && (stemSet.has(stem) || longSet.has(stem))) return "PASSWORD_TOO_COMMON";
  if (new Set(lower).size < 5) return "PASSWORD_TOO_COMMON";
  if (sequences.some((run) => run.includes(lower))) return "PASSWORD_TOO_COMMON";
  return null;
}
