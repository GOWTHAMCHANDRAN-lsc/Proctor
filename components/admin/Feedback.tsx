import React from 'react';
import { AlertCircle, CheckCircle2, Info, Loader2, RefreshCw, X } from 'lucide-react';
import { ApiError, getApiErrorMessage } from '../../services/api';

// Shared admin feedback primitives: inline notices (instead of window.alert) and distinct
// loading / error states for lists, so a failed load never looks like "no data".

export type NoticeTone = 'error' | 'success' | 'info';
export interface Notice { tone: NoticeTone; text: string }

const NOTICE_TONES: Record<NoticeTone, { box: string; icon: React.ReactNode }> = {
  error: { box: 'bg-rose-50 border-rose-200 text-rose-800', icon: <AlertCircle size={16} className="shrink-0 mt-0.5" /> },
  success: { box: 'bg-teal-50 border-teal-200 text-teal-800', icon: <CheckCircle2 size={16} className="shrink-0 mt-0.5" /> },
  info: { box: 'bg-blue-50 border-blue-200 text-blue-800', icon: <Info size={16} className="shrink-0 mt-0.5" /> },
};

export const NoticeBar = ({ notice, onClose, action, className = '' }: {
  notice: Notice;
  onClose?: () => void;
  action?: { label: string; onClick: () => void };
  className?: string;
}) => {
  const tone = NOTICE_TONES[notice.tone];
  return (
    <div role={notice.tone === 'error' ? 'alert' : 'status'} className={`flex items-start gap-2 px-3.5 py-3 rounded-lg border text-sm ${tone.box} ${className}`}>
      {tone.icon}
      <span className="flex-1 min-w-0 break-words">{notice.text}</span>
      {action && (
        <button type="button" onClick={action.onClick} className="font-semibold underline whitespace-nowrap">{action.label}</button>
      )}
      {onClose && (
        <button type="button" onClick={onClose} aria-label="Dismiss" className="opacity-70 hover:opacity-100"><X size={15} /></button>
      )}
    </div>
  );
};

/** A load failure worth showing (a 401 is handled by the API layer as a soft logout). */
export const isShowableLoadError = (e: unknown) => !(e instanceof ApiError && e.status === 401);

/** "Couldn't load <what>" text with the server's reason when it has one. */
export const loadErrorText = (e: unknown, fallback = 'Please check your connection and try again.') =>
  getApiErrorMessage(e, fallback);

/** Full-panel error state, used where the list would otherwise render as empty. */
export const LoadErrorState = ({ what, detail, onRetry, retrying = false, className = '' }: {
  what: string;
  detail?: string;
  onRetry?: () => void;
  retrying?: boolean;
  className?: string;
}) => (
  <div role="alert" className={`flex flex-col items-center justify-center gap-2 px-4 py-10 text-center ${className}`}>
    <div className="flex h-10 w-10 items-center justify-center rounded-full bg-rose-50 text-rose-600">
      <AlertCircle size={20} />
    </div>
    <div className="text-sm font-semibold text-slate-800">Couldn't load {what}</div>
    {detail && <div className="max-w-md text-xs text-slate-500 break-words">{detail}</div>}
    {onRetry && (
      <button
        type="button"
        onClick={onRetry}
        disabled={retrying}
        className="mt-2 inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-sm font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-60"
      >
        <RefreshCw size={14} className={retrying ? 'animate-spin' : ''} /> {retrying ? 'Retrying…' : 'Retry'}
      </button>
    )}
  </div>
);

/** One-line error banner, used when older data is still on screen but the latest refresh failed. */
export const LoadErrorBanner = ({ text, onRetry, className = '' }: { text: string; onRetry?: () => void; className?: string }) => (
  <NoticeBar notice={{ tone: 'error', text }} action={onRetry ? { label: 'Retry', onClick: onRetry } : undefined} className={className} />
);

export const LoadingState = ({ label, className = '' }: { label: string; className?: string }) => (
  <div role="status" className={`flex items-center justify-center gap-2 px-4 py-10 text-sm text-slate-400 ${className}`}>
    <Loader2 size={16} className="animate-spin" /> {label}
  </div>
);

/**
 * Page-level notices in place of window.alert(): `const [notify, noticeView] = useNotices();` then
 * `notify('Could not save.', 'error')` and render `{noticeView}` once. Shown top-centre above any
 * open editor/dialog; errors stay until dismissed, success/info fade after a few seconds.
 */
export const useNotices = (): [(text: string, tone?: NoticeTone) => void, React.ReactElement] => {
  const [items, setItems] = React.useState<(Notice & { id: number })[]>([]);
  const seq = React.useRef(0);
  const dismiss = React.useCallback((id: number) => setItems(prev => prev.filter(n => n.id !== id)), []);
  const notify = React.useCallback((text: string, tone: NoticeTone = 'error') => {
    const id = ++seq.current;
    setItems(prev => [...prev.filter(n => n.text !== text), { id, text, tone }].slice(-3));
    if (tone !== 'error') window.setTimeout(() => dismiss(id), 6000);
  }, [dismiss]);
  const view = (
    <div className="pointer-events-none fixed inset-x-0 top-3 z-[400] flex flex-col items-center gap-2 px-3">
      {items.map(n => (
        <div key={n.id} className="pointer-events-auto w-full max-w-lg shadow-lg rounded-lg whitespace-pre-line">
          <NoticeBar notice={n} onClose={() => dismiss(n.id)} />
        </div>
      ))}
    </div>
  );
  return [notify, view];
};
