export type Plan = "monthly" | "yearly";

export type Method = "instapay" | "vodafone_cash" | "in_person";

export type User = {
  id: string;
  name: string;
  email: string;
  emailVerified: boolean;
  role: "student" | "admin";
  publicId: string | null;
  courseId: string | null;
  expiresAt: string | null;
  access: "none" | "active" | "expired" | "revoked";
  totpConfigured: boolean;
};

export type Course = {
  id: string;
  year: number;
  titleEn: string;
  titleAr: string;
  priceMinor: number;
  yearlyPriceMinor: number | null;
  lessonTitleEn: string | null;
  lessonTitleAr: string | null;
  hasVideo: boolean;
};

export type Claim = {
  id: string;
  studentPublicId: string;
  studentName: string;
  courseId: string;
  method: Method;
  reference: string | null;
  status: string;
  priceMinor: number;
  createdAt: string;
  nextEligibleAt: string | null;
  note: string | null;
  courseTitleEn?: string;
  courseTitleAr?: string;
  hasReceipt: boolean;
  clarificationId: string | null;
  response: string | null;
  source: "student" | "teacher";
  plan: Plan;
  editedAt: string | null;
  decidedAt: string | null;
  rejectionReason: string | null;
  receiptType: string | null;
  /** Expiry produced by this claim's approval (approved claims only). */
  accessEndsAt: string | null;
  /** The student's current entitlement expiry for this course, if any. */
  currentAccessEndsAt: string | null;
  /** Teacher queue only: other claims whose receipt is the same picture. */
  duplicateOf?: { claimId: string; studentPublicId: string; studentName: string; status: string; createdAt: string }[];
};

export class ApiError extends Error {
  constructor(public status: number, public code: string) {
    super(code);
  }
}

export async function get<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await fetch(path, { credentials: "same-origin", cache: "no-store", ...options });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new ApiError(response.status, body.error?.code ?? body.code ?? "");
  }
  return body as T;
}

export function post<T = unknown>(path: string, data: object, headers?: Record<string, string>) {
  return get<T>(path, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(data) });
}

export function patch<T = unknown>(path: string, data: object) {
  return get<T>(path, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) });
}
