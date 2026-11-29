"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { AlertTriangle, CheckCircle2, X } from "lucide-react";
import "./confirm-dialog.css";

export type ConfirmOptions = {
  title: string;
  /** Short explanation of what will happen. */
  body?: ReactNode;
  /** Label/value rows shown as a summary, e.g. student, amount, access until. */
  details?: { label: string; value: ReactNode }[];
  /** Extra content such as a receipt preview. */
  extra?: ReactNode;
  confirmLabel: string;
  cancelLabel: string;
  /** "danger" for destructive actions (reject, delete, archive). */
  tone?: "default" | "danger";
};

type Pending = ConfirmOptions & { resolve: (ok: boolean) => void };

/**
 * In-page replacement for window.confirm(). Usage:
 *   const [confirm, dialog] = useConfirm();
 *   if (!(await confirm({ title, confirmLabel, cancelLabel }))) return;
 *   ...render {dialog} once in the component.
 * Uses the native <dialog> element: focus is trapped, Escape cancels, the page behind is inert.
 */
export function useConfirm(): [(options: ConfirmOptions) => Promise<boolean>, ReactNode] {
  const [pending, setPending] = useState<Pending | null>(null);
  const confirm = useCallback((options: ConfirmOptions) => new Promise<boolean>((resolve) => {
    setPending({ ...options, resolve });
  }), []);
  const close = useCallback((ok: boolean) => {
    setPending((current) => {
      current?.resolve(ok);
      return null;
    });
  }, []);
  return [confirm, pending ? <ConfirmDialog key={pending.title} {...pending} onClose={close} /> : null];
}

function ConfirmDialog({ title, body, details, extra, confirmLabel, cancelLabel, tone = "default", onClose }: ConfirmOptions & { onClose: (ok: boolean) => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);
  const Icon = tone === "danger" ? AlertTriangle : CheckCircle2;
  return (
    <dialog
      ref={ref}
      className={`confirm-dialog confirm-${tone}`}
      aria-labelledby="confirm-dialog-title"
      onCancel={(event) => { event.preventDefault(); onClose(false); }}
      onClick={(event) => { if (event.target === event.currentTarget) onClose(false); }}
    >
      <div className="confirm-card">
        <header className="confirm-head">
          <span className="confirm-icon" aria-hidden><Icon size={22} /></span>
          <h2 id="confirm-dialog-title">{title}</h2>
          <button type="button" className="confirm-close" onClick={() => onClose(false)} aria-label={cancelLabel}><X size={18} aria-hidden /></button>
        </header>
        {body && <div className="confirm-body">{body}</div>}
        {details && details.length > 0 && (
          <dl className="confirm-details">
            {details.map((row) => (
              <div key={row.label}><dt>{row.label}</dt><dd>{row.value}</dd></div>
            ))}
          </dl>
        )}
        {extra && <div className="confirm-extra">{extra}</div>}
        <footer className="confirm-actions">
          <button type="button" className="button button-outline" onClick={() => onClose(false)}>{cancelLabel}</button>
          <button type="button" className={`button ${tone === "danger" ? "button-danger" : "button-primary"}`} onClick={() => onClose(true)} autoFocus>{confirmLabel}</button>
        </footer>
      </div>
    </dialog>
  );
}
