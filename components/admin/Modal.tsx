import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { AlertTriangle } from 'lucide-react';

// Shared dialog accessibility: role="dialog" + aria-modal + a labelled title, Escape to close, focus
// moved into the dialog and kept there (Tab / Shift+Tab wrap), and focus returned to whatever opened
// it on close. `useDialogA11y` retrofits an existing hand-rolled modal; `Modal` / `ConfirmDialog`
// are ready-made.

const FOCUSABLE = [
  'a[href]', 'area[href]', 'button:not([disabled])', 'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])', 'textarea:not([disabled])', 'iframe', '[tabindex]:not([tabindex="-1"])',
  '[contenteditable="true"]',
].join(',');

const focusablesIn = (root: HTMLElement) =>
  Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(el => el.offsetParent !== null || el === document.activeElement);

// Open dialogs, innermost last: only the top one handles Escape / Tab.
const dialogStack: React.MutableRefObject<HTMLElement | null>[] = [];

/**
 * Escape-to-close, focus trap and focus return for a dialog element. `onClose` may be omitted (or the
 * dialog marked busy) to make Escape do nothing, e.g. while a request is in flight.
 */
export const useDialogA11y = (
  ref: React.MutableRefObject<HTMLElement | null>,
  open: boolean,
  onClose?: (() => void) | null,
  options: { initialFocus?: React.RefObject<HTMLElement | null> } = {},
) => {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const initialFocus = options.initialFocus;

  useEffect(() => {
    if (!open) return;
    const opener = document.activeElement as HTMLElement | null;
    dialogStack.push(ref);
    // Focus the requested element, else the first focusable control, else the dialog itself.
    const t = window.setTimeout(() => {
      const root = ref.current;
      if (!root) return;
      if (root.contains(document.activeElement)) return; // something inside already took focus (autoFocus)
      const target = initialFocus?.current || focusablesIn(root)[0] || root;
      if (target === root && !root.hasAttribute('tabindex')) root.setAttribute('tabindex', '-1');
      target.focus({ preventScroll: true });
    }, 0);

    const onKeyDown = (e: KeyboardEvent) => {
      if (dialogStack[dialogStack.length - 1] !== ref) return;
      const root = ref.current;
      if (!root) return;
      if (e.key === 'Escape') {
        if (onCloseRef.current) {
          e.stopPropagation();
          onCloseRef.current();
        }
        return;
      }
      if (e.key !== 'Tab') return;
      const items = focusablesIn(root);
      if (items.length === 0) { e.preventDefault(); root.focus(); return; }
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement as HTMLElement | null;
      if (e.shiftKey && (active === first || !root.contains(active))) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && (active === last || !root.contains(active))) { e.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      window.clearTimeout(t);
      document.removeEventListener('keydown', onKeyDown);
      const i = dialogStack.lastIndexOf(ref);
      if (i >= 0) dialogStack.splice(i, 1);
      if (opener && document.contains(opener) && typeof opener.focus === 'function') {
        opener.focus({ preventScroll: true });
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
};

export const Modal: React.FC<{
  open: boolean;
  onClose?: (() => void) | null;
  title: React.ReactNode;
  description?: React.ReactNode;
  children?: React.ReactNode;
  footer?: React.ReactNode;
  role?: 'dialog' | 'alertdialog';
  maxWidthClass?: string;
  zClass?: string;
  initialFocus?: React.RefObject<HTMLElement | null>;
}> = ({ open, onClose, title, description, children, footer, role = 'dialog', maxWidthClass = 'max-w-md', zClass = 'z-[120]', initialFocus }) => {
  const ref = useRef<HTMLDivElement | null>(null);
  const titleId = useId();
  const descId = useId();
  useDialogA11y(ref, open, onClose, { initialFocus });
  if (!open) return null;
  return (
    <div className={`fixed inset-0 ${zClass} flex items-center justify-center bg-slate-900/50 p-4`} onMouseDown={e => { if (e.target === e.currentTarget && onClose) onClose(); }}>
      <div
        ref={ref}
        role={role}
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={description ? descId : undefined}
        className={`w-full ${maxWidthClass} max-h-[92vh] overflow-y-auto rounded-2xl border border-slate-200 bg-white p-6 shadow-xl outline-none`}
      >
        <h3 id={titleId} className="text-lg font-semibold text-slate-900">{title}</h3>
        {description && <div id={descId} className="mt-2 text-sm text-slate-600">{description}</div>}
        {children}
        {footer && <div className="mt-6 flex flex-wrap justify-end gap-2">{footer}</div>}
      </div>
    </div>
  );
};

export interface ConfirmOptions {
  title: string;
  message?: React.ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  /** Red confirm button for destructive actions. */
  danger?: boolean;
}

/** A confirm dialog in place of window.confirm(). */
export const ConfirmDialog: React.FC<ConfirmOptions & { open: boolean; onConfirm: () => void; onCancel: () => void; busy?: boolean }> = ({
  open, title, message, confirmLabel = 'Confirm', cancelLabel = 'Cancel', danger = false, onConfirm, onCancel, busy = false,
}) => {
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  return (
    <Modal
      open={open}
      onClose={busy ? null : onCancel}
      role="alertdialog"
      zClass="z-[300]"
      // Destructive: start on Cancel so a stray Enter doesn't confirm.
      initialFocus={danger ? cancelRef : undefined}
      title={
        <span className="flex items-center gap-2">
          {danger && <AlertTriangle size={18} className="shrink-0 text-rose-600" aria-hidden="true" />}
          {title}
        </span>
      }
      description={message}
      footer={
        <>
          <button
            ref={cancelRef}
            type="button"
            onClick={onCancel}
            disabled={busy}
            className="min-h-[40px] rounded-lg border border-slate-200 px-4 py-2 text-sm font-medium text-slate-600 hover:bg-slate-50 disabled:opacity-60"
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={busy}
            className={`min-h-[40px] rounded-lg px-4 py-2 text-sm font-semibold text-white disabled:opacity-60 ${danger ? 'bg-rose-600 hover:bg-rose-700' : 'bg-[var(--lsc-primary)] hover:opacity-90'}`}
          >
            {confirmLabel}
          </button>
        </>
      }
    />
  );
};

/**
 * `const [confirm, confirmDialog] = useConfirm();` then `if (!(await confirm({ title: '…' }))) return;`
 * and render `{confirmDialog}` once in the component.
 */
export const useConfirm = (): [(options: ConfirmOptions) => Promise<boolean>, React.ReactElement] => {
  const [state, setState] = useState<ConfirmOptions | null>(null);
  const resolverRef = useRef<((ok: boolean) => void) | null>(null);
  const confirm = useCallback((options: ConfirmOptions) => new Promise<boolean>(resolve => {
    resolverRef.current?.(false); // a second request replaces (and cancels) an open one
    resolverRef.current = resolve;
    setState(options);
  }), []);
  const settle = (ok: boolean) => {
    const resolve = resolverRef.current;
    resolverRef.current = null;
    setState(null);
    resolve?.(ok);
  };
  const element = (
    <ConfirmDialog
      open={!!state}
      title={state?.title || ''}
      message={state?.message}
      confirmLabel={state?.confirmLabel}
      cancelLabel={state?.cancelLabel}
      danger={state?.danger}
      onConfirm={() => settle(true)}
      onCancel={() => settle(false)}
    />
  );
  return [confirm, element];
};
