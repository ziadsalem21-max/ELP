"use client";

import { MonitorSmartphone } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { ApiError, get, post } from "../../lib/api";
import { localized, type Locale } from "../../lib/content";
import { useConfirm } from "./confirm-dialog";
import { dateTime } from "./payments";
import "./confirm-dialog.css";

type Devices = { limit: number; devices: { id: string; label: string; firstSeen: string; lastSeen: string }[] };

/** Teacher view of a student's signed-in browsers, with a reset that frees both slots and signs them out. */
export function StudentDevices({ locale, student, disabled = false }: {
  locale: Locale;
  student: { publicId: string; name: string };
  disabled?: boolean;
}) {
  const t = (en: string, ar: string) => localized(locale, en, ar);
  const [confirm, dialog] = useConfirm();
  const [data, setData] = useState<Devices | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const path = `/api/v1/admin/devices/${encodeURIComponent(student.publicId)}`;

  const load = useCallback(() => {
    setData(null);
    get<Devices>(path).then(setData).catch(() => setError(t("The devices could not be loaded.", "تعذّر تحميل الأجهزة.")));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, locale]);
  useEffect(load, [load]);

  async function reset() {
    const ok = await confirm({
      title: t("Reset this student’s devices?", "تعيد ضبط أجهزة الطالب؟"),
      body: t("Every device is removed and signed out now. The student can sign in again on up to 2 devices.",
        "كل الأجهزة هتتحذف ويتسجّل خروجها دلوقتي. الطالب يقدر يسجّل الدخول تاني على جهازين."),
      details: [{ label: t("Student", "الطالب"), value: <bdi>{student.name}</bdi> }],
      confirmLabel: t("Reset devices", "أعد ضبط الأجهزة"),
      cancelLabel: t("Cancel", "إلغاء"),
      tone: "danger",
    });
    if (!ok) return;
    setBusy(true);
    setError("");
    try {
      setData(await post<Devices>(`${path}/reset`, {}));
    } catch (cause) {
      setError(cause instanceof ApiError && cause.status === 429
        ? t("Too many resets. Try again later.", "إعادة ضبط كتير. جرّب لاحقاً.")
        : t("The request could not be completed. Try again.", "تعذّر تنفيذ الطلب. جرّب مرة أخرى."));
    } finally {
      setBusy(false);
    }
  }

  return <section className="student-devices" aria-label={t("Student devices", "أجهزة الطالب")}>
    <h3><MonitorSmartphone size={18} aria-hidden /> {t("Devices", "الأجهزة")}{data && <> (<bdi>{data.devices.length}/{data.limit}</bdi>)</>}</h3>
    {data && data.devices.length === 0 && <p className="claim-meta">{t("No signed-in devices.", "مفيش أجهزة مسجّلة.")}</p>}
    {data && data.devices.length > 0 && <ul className="claim-list">
      {data.devices.map((device) => <li key={device.id}>
        <p><strong><bdi>{device.label}</bdi></strong></p>
        <p className="claim-meta">{t("Last used", "آخر استخدام")} <bdi>{dateTime(locale, device.lastSeen)}</bdi></p>
      </li>)}
    </ul>}
    <button type="button" className="button button-outline" disabled={disabled || busy || !data?.devices.length} onClick={() => void reset()}>
      {t("Reset devices", "إعادة ضبط الأجهزة")}
    </button>
    {error && <p className="error" role="alert">{error}</p>}
    {dialog}
  </section>;
}
