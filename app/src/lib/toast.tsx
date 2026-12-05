import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from "react";
import { txExplorerUrl } from "./constants";

export type ToastKind = "info" | "success" | "error";

export interface ToastAction {
  label: string;
  onClick: () => void;
}

export interface Toast {
  id: number;
  kind: ToastKind;
  title: string;
  message?: string;
  signature?: string;
  /** Optional action button, e.g. Retry. Tapping it dismisses the toast. */
  action?: ToastAction;
}

interface ToastApi {
  toasts: Toast[];
  /** Pushes a toast and returns its id, so the caller can dismiss it
   * early (e.g. an error toast cleared as soon as the next poll
   * succeeds, instead of lingering until its 12 s auto-dismiss). */
  push: (toast: Omit<Toast, "id">) => number;
  dismiss: (id: number) => void;
}

const ToastContext = createContext<ToastApi | null>(null);

export function useToasts(): ToastApi {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error("useToasts must be used inside <ToastProvider>");
  return ctx;
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const nextId = useRef(1);

  const dismiss = useCallback((id: number) => {
    setToasts((t) => t.filter((x) => x.id !== id));
  }, []);

  const push = useCallback(
    (toast: Omit<Toast, "id">): number => {
      const id = nextId.current++;
      setToasts((t) => [...t.slice(-3), { ...toast, id }]);
      window.setTimeout(() => dismiss(id), toast.kind === "error" ? 12000 : 8000);
      return id;
    },
    [dismiss]
  );

  const api = useMemo(() => ({ toasts, push, dismiss }), [toasts, push, dismiss]);
  return <ToastContext.Provider value={api}>{children}</ToastContext.Provider>;
}

export function ToastViewport() {
  const { toasts, dismiss } = useToasts();
  return (
    <div className="toasts" role="status" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className={`toast toast-${t.kind}`}>
          <button className="toast-close" onClick={() => dismiss(t.id)} aria-label="Dismiss">
            ×
          </button>
          <div className="toast-title">{t.title}</div>
          {t.message && <div className="toast-message">{t.message}</div>}
          {t.action && (
            <button
              className="toast-action"
              onClick={() => {
                t.action!.onClick();
                dismiss(t.id);
              }}
            >
              {t.action.label}
            </button>
          )}
          {t.signature && (
            <a
              className="toast-link"
              href={txExplorerUrl(t.signature)}
              target="_blank"
              rel="noreferrer"
            >
              View transaction on Solana Explorer →
            </a>
          )}
        </div>
      ))}
    </div>
  );
}
