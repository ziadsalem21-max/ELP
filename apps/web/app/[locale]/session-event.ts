/** Fired after sign-in, sign-out or a profile refresh so the header greeting can re-read the session. */
export const sessionEvent = "ziad:session";

export function announceSession() {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(sessionEvent));
}
