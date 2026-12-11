import { useEffect, useRef, type ReactNode } from "react";
import { IconX } from "./Icons";

export type ToastKind = "success" | "error" | "info";

export interface ToastItem {
  id: number;
  kind: ToastKind;
  message: string;
}

export function ToastStack({
  items,
  onDismiss,
}: {
  items: ToastItem[];
  onDismiss: (id: number) => void;
}) {
  if (items.length === 0) return null;
  return (
    <div className="toasts" role="status" aria-live="polite">
      {items.map((toast) => (
        <div key={toast.id} className={`toast ${toast.kind}`}>
          <span className="dot" />
          <div className="grow">{toast.message}</div>
          <button
            className="dismiss"
            onClick={() => onDismiss(toast.id)}
            title="Dismiss notification"
            aria-label="Dismiss notification"
          >
            <IconX size={13} />
          </button>
        </div>
      ))}
    </div>
  );
}

export function Modal({
  title,
  subtitle,
  wide,
  onClose,
  children,
  footer,
}: {
  title: string;
  subtitle?: string;
  wide?: boolean;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
}) {
  return (
    <div
      className="overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className={`modal${wide ? " wide" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onKeyDown={(event) => {
          if (event.key === "Escape") onClose();
        }}
      >
        <div className="modal-head">
          <h2>{title}</h2>
          {subtitle ? <span className="sub">{subtitle}</span> : null}
          <button
            className="btn ghost icon"
            onClick={onClose}
            title="Close dialog"
            aria-label="Close"
          >
            <IconX size={15} />
          </button>
        </div>
        <div className="modal-body">{children}</div>
        {footer ? <div className="modal-foot">{footer}</div> : null}
      </div>
    </div>
  );
}

export function Notice({
  kind = "info",
  children,
}: {
  kind?: "info" | "warn" | "error" | "ok";
  children: ReactNode;
}) {
  return <div className={`notice${kind === "info" ? "" : ` ${kind}`}`}>{children}</div>;
}

export function Stat({ value, label }: { value: ReactNode; label: string }) {
  return (
    <div className="stat">
      <div className="num">{value}</div>
      <div className="lbl">{label}</div>
    </div>
  );
}

export function ProgressBar({
  current,
  total,
}: {
  current: number;
  total?: number;
}) {
  if (!total || total <= 0) {
    return (
      <div className="progress-track">
        <div className="progress-fill indeterminate" />
      </div>
    );
  }
  const percent = Math.min(100, Math.round((current / total) * 100));
  return (
    <div className="progress-track">
      <div className="progress-fill" style={{ width: `${percent}%` }} />
    </div>
  );
}

export function Spinner({ label }: { label?: string }) {
  return (
    <div className="inline muted" style={{ gap: 8 }}>
      <span className="spinner" />
      {label ? <span>{label}</span> : null}
    </div>
  );
}

export function ConfirmDialog({
  title,
  message,
  sqlPreview,
  confirmLabel = "Confirm",
  danger = false,
  busy = false,
  onConfirm,
  onCancel,
}: {
  title: string;
  message: string;
  sqlPreview?: string[];
  confirmLabel?: string;
  danger?: boolean;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <Modal
      title={title}
      onClose={() => {
        if (!busy) onCancel();
      }}
      footer={
        <>
          <button className="btn ghost" onClick={onCancel} disabled={busy} autoFocus>
            Cancel
          </button>
          <button
            className={danger ? "btn danger" : "btn primary"}
            onClick={onConfirm}
            disabled={busy}
          >
            {busy ? <span className="spinner" /> : null}
            {busy ? "Executing…" : confirmLabel}
          </button>
        </>
      }
    >
      <div className="row-gap">
        <Notice kind={danger ? "error" : "info"}>{message}</Notice>
        {sqlPreview && sqlPreview.length > 0 ? (
          <pre
            style={{
              margin: 0,
              padding: 10,
              background: "var(--bg)",
              border: "1px solid var(--border)",
              borderRadius: "var(--radius-sm)",
              maxHeight: 220,
              overflow: "auto",
              fontSize: 11.5,
              fontFamily: "var(--mono)",
              whiteSpace: "pre-wrap",
            }}
          >
            {sqlPreview.join(";\n") + ";"}
          </pre>
        ) : null}
      </div>
    </Modal>
  );
}

export interface ContextMenuItem {
  label?: string;
  shortcut?: string;
  danger?: boolean;
  disabled?: boolean;
  separator?: boolean;
  onClick?: () => void;
}

export function ContextMenu({
  x,
  y,
  items,
  onClose,
}: {
  x: number;
  y: number;
  items: ContextMenuItem[];
  onClose: () => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onPointerDown = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        onClose();
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    const onScroll = () => onClose();

    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [onClose]);

  const menuWidth = 240;
  const menuHeight = Math.min(480, items.length * 28 + 16);
  const clampedX = Math.max(
    8,
    Math.min(x, (typeof window !== "undefined" ? window.innerWidth : 1200) - menuWidth - 8),
  );
  const clampedY = Math.max(
    8,
    Math.min(y, (typeof window !== "undefined" ? window.innerHeight : 800) - menuHeight - 8),
  );

  return (
    <div
      ref={menuRef}
      className="context-menu"
      role="menu"
      style={{ left: clampedX, top: clampedY }}
    >
      {items.map((item, idx) => {
        if (item.separator) {
          return <div key={`sep-${idx}`} className="context-menu-sep" />;
        }
        return (
          <button
            key={`${item.label}-${idx}`}
            type="button"
            role="menuitem"
            className={`context-menu-item${item.danger ? " danger" : ""}`}
            disabled={item.disabled}
            onClick={() => {
              if (item.disabled) return;
              item.onClick?.();
              onClose();
            }}
          >
            <span className="truncate">{item.label}</span>
            {item.shortcut ? (
              <span className="context-menu-shortcut">{item.shortcut}</span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}
