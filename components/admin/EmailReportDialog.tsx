import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertCircle, BarChart3, Download, Info, Loader2, MessageCircle, RefreshCw, Search, X } from 'lucide-react';
import { apiGet, getApiErrorMessage } from '../../services/api';
import { downloadCsv, fileStamp, safeFileName } from '../../services/resultReports';
import { resolveExamTimezone, timezoneName } from '../../services/timezone';
import type { EmailReport, EmailReportRow } from '../../types';
import { Pagination, usePagination } from './Pagination';

// "Delivery report" for one exam (exam card → Delivery report): per student, whether the invitation /
// reminder emails went out, whether they were opened (APPROXIMATE — an image pixel), whether the exam
// link was opened (the reliable signal), and whether the exam was started and finished. Data comes from
// GET notify_jobs.php?report=<examId> (api/email_tracking.php email_report_build()).

type Filter = 'ALL' | 'NOT_OPENED' | 'NOT_CLICKED' | 'NOT_STARTED';

const FILTERS: { id: Filter; label: string; hint: string }[] = [
  { id: 'ALL', label: 'Everyone', hint: 'Every student on this exam' },
  { id: 'NOT_OPENED', label: 'Not opened', hint: 'Emailed (with open tracking) but no open recorded' },
  { id: 'NOT_CLICKED', label: 'Not clicked', hint: 'Reached by email or WhatsApp but never opened the exam link' },
  { id: 'NOT_STARTED', label: 'Not started', hint: 'Has not started the exam' },
];

const reached = (r: EmailReportRow) => r.emailStatus === 'SENT' || r.waStatus === 'SENT';

const matchesFilter = (r: EmailReportRow, f: Filter): boolean => {
  switch (f) {
    case 'NOT_OPENED': return r.emailStatus === 'SENT' && r.tracked && !r.openedAt;
    case 'NOT_CLICKED': return reached(r) && r.clickCount === 0;
    case 'NOT_STARTED': return !r.startedAt;
    default: return true;
  }
};

const pct = (n: number, d: number) => (d > 0 ? `${Math.round((n / d) * 100)}%` : '—');

const EMAIL_LABEL: Record<string, string> = {
  FAILED: 'Failed', PENDING: 'Queued', NO_EMAIL: 'No email address', STOPPED: 'Stopped',
};
const WA_LABEL: Record<string, string> = {
  SENT: 'Sent', FAILED: 'Failed', PENDING: 'Queued', NO_MOBILE: 'No mobile number', STOPPED: 'Stopped',
};
const SESSION_LABEL: Record<string, string> = {
  IN_PROGRESS: 'In progress', TERMINATED: 'Terminated',
};

interface EmailReportDialogProps {
  examId: string;
  examTitle: string;
  onClose: () => void;
}

export const EmailReportDialog: React.FC<EmailReportDialogProps> = ({ examId, examTitle, onClose }) => {
  const [report, setReport] = useState<EmailReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState<Filter>('ALL');
  const [search, setSearch] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await apiGet<{ report: EmailReport }>(`notify_jobs.php?report=${encodeURIComponent(examId)}`);
      setReport(res.report);
    } catch (e) {
      setError(getApiErrorMessage(e, 'Could not load the delivery report.'));
    } finally {
      setLoading(false);
    }
  }, [examId]);

  useEffect(() => { void load(); }, [load]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const tz = resolveExamTimezone(report?.timezone);
  const fmt = useMemo(() => {
    let f: Intl.DateTimeFormat;
    try {
      f = new Intl.DateTimeFormat('en-GB', { timeZone: tz, day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true });
    } catch {
      f = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true });
    }
    return (ms: number | null | undefined) => (ms ? f.format(new Date(ms)) : '');
  }, [tz]);

  const rows = report?.rows ?? [];
  const usesWhatsApp = rows.some(r => r.waStatus !== null);

  const summary = useMemo(() => {
    const sent = rows.filter(r => r.emailStatus === 'SENT').length;
    const failed = rows.filter(r => r.emailStatus === 'FAILED').length;
    const tracked = rows.filter(r => r.emailStatus === 'SENT' && r.tracked).length;
    const opened = rows.filter(r => r.emailStatus === 'SENT' && r.tracked && !!r.openedAt).length;
    const reachedCount = rows.filter(reached).length;
    const clicked = rows.filter(r => reached(r) && r.clickCount > 0).length;
    const started = rows.filter(r => !!r.startedAt).length;
    const finished = rows.filter(r => !!r.finishedAt).length;
    const waSent = rows.filter(r => r.waStatus === 'SENT').length;
    return { sent, failed, tracked, opened, reachedCount, clicked, started, finished, waSent, total: rows.length };
  }, [rows]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return rows.filter(r => matchesFilter(r, filter)
      && (q === '' || r.name.toLowerCase().includes(q) || r.email.toLowerCase().includes(q) || r.registrationId.toLowerCase().includes(q)));
  }, [rows, filter, search]);
  const paging = usePagination(filtered, `${filter}|${search}`);

  const openedText = (r: EmailReportRow): string => {
    if (r.emailStatus !== 'SENT') return '';
    if (!r.tracked) return 'Not tracked';
    return r.openedAt ? `${fmt(r.openedAt)}${r.openCount > 1 ? ` (${r.openCount}×)` : ''}` : '';
  };
  const clickedText = (r: EmailReportRow): string =>
    r.clickCount > 0 ? `${fmt(r.lastClickedAt)}${r.clickCount > 1 ? ` (${r.clickCount}×)` : ''}` : '';
  const startedText = (r: EmailReportRow): string => fmt(r.startedAt);
  const finishedText = (r: EmailReportRow): string =>
    r.finishedAt ? fmt(r.finishedAt) : r.sessionStatus ? SESSION_LABEL[r.sessionStatus] || r.sessionStatus : '';
  const waText = (r: EmailReportRow): string =>
    r.waStatus ? (r.waStatus === 'FAILED' && r.waError ? `Failed: ${r.waError}` : WA_LABEL[r.waStatus] || r.waStatus) : '';

  const exportCsv = () => {
    if (!report) return;
    const header = ['Student Name', 'Registration ID', 'Email', 'Assigned', 'Emailed', 'Email count', 'Email error',
      'Opened (approximate)', 'Open count', 'Exam link opened', 'Link opens', 'Started', 'Finished', 'Attempt status'];
    if (usesWhatsApp) header.push('WhatsApp');
    // downloadCsv neutralises cells that would run as spreadsheet formulas (= + - @).
    const out: Array<Array<string | number | null>> = [header];
    for (const r of filtered) {
      const line: Array<string | number | null> = [
        r.name, r.registrationId, r.email, r.assigned ? 'Yes' : 'No',
        r.emailStatus === 'SENT' ? fmt(r.emailedAt) || 'Sent' : r.emailStatus ? EMAIL_LABEL[r.emailStatus] || r.emailStatus : 'Not emailed',
        r.emailCount, r.emailError || '',
        r.emailStatus !== 'SENT' ? '' : !r.tracked ? 'Not tracked' : fmt(r.openedAt), r.openCount,
        fmt(r.lastClickedAt), r.clickCount,
        fmt(r.startedAt), fmt(r.finishedAt),
        r.sessionStatus ? r.sessionStatus : 'NOT_STARTED',
      ];
      if (usesWhatsApp) line.push(waText(r));
      out.push(line);
    }
    downloadCsv(`${safeFileName(examTitle, 'exam')}_delivery_report_${fileStamp()}.csv`, out);
  };

  const Chip: React.FC<{ label: string; value: string; sub?: string; tone?: 'default' | 'bad' | 'good'; title?: string; badge?: string }> = ({ label, value, sub, tone = 'default', title, badge }) => (
    <div className="rounded-xl border border-slate-200 bg-white px-3 py-2 min-w-[7.5rem]" title={title}>
      <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
        {label}
        {badge && <span className="normal-case tracking-normal font-medium rounded-full bg-amber-50 border border-amber-200 text-amber-700 px-1.5 text-[10px]">{badge}</span>}
      </div>
      <div className={`text-lg font-bold tabular-nums ${tone === 'bad' ? 'text-rose-600' : tone === 'good' ? 'text-teal-700' : 'text-slate-900'}`}>{value}</div>
      {sub && <div className="text-[11px] text-slate-500">{sub}</div>}
    </div>
  );

  const dash = <span className="text-slate-300">—</span>;

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-slate-900/40 p-2 sm:p-4" role="dialog" aria-modal="true" aria-labelledby="email-report-title" onClick={onClose}>
      <div className="w-full max-w-6xl rounded-2xl bg-white shadow-xl border border-slate-200 max-h-[94vh] flex flex-col" onClick={e => e.stopPropagation()}>
        <div className="p-4 sm:p-5 border-b border-slate-100 flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h3 id="email-report-title" className="text-lg font-semibold text-slate-900 flex items-center gap-2">
              <BarChart3 size={18} className="text-blue-600" aria-hidden="true" /> Delivery report
            </h3>
            <p className="text-sm text-slate-500 truncate" title={examTitle}>{examTitle}</p>
          </div>
          <div className="flex items-center gap-1">
            <button type="button" onClick={() => { void load(); }} disabled={loading} className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-sm text-slate-600 hover:bg-slate-100 disabled:opacity-50" title="Refresh">
              <RefreshCw size={14} className={loading ? 'animate-spin' : ''} /> <span className="hidden sm:inline">Refresh</span>
            </button>
            <button type="button" onClick={exportCsv} disabled={!report || filtered.length === 0} className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-sm text-slate-600 hover:bg-slate-100 disabled:opacity-50" title="Download the rows shown as CSV">
              <Download size={14} /> <span className="hidden sm:inline">Export CSV</span>
            </button>
            <button type="button" onClick={onClose} aria-label="Close" className="p-1.5 rounded-lg text-slate-400 hover:bg-slate-100 hover:text-slate-600"><X size={18} /></button>
          </div>
        </div>

        <div className="p-4 sm:p-5 space-y-4 overflow-y-auto">
          {error && (
            <div role="alert" className="flex items-start gap-2 p-3 rounded-lg bg-rose-50 border border-rose-100 text-sm text-rose-700">
              <AlertCircle size={16} className="shrink-0 mt-0.5" /> {error}
            </div>
          )}
          {loading && !report && (
            <p className="text-sm text-slate-500 flex items-center gap-2"><Loader2 size={14} className="animate-spin" /> Loading…</p>
          )}

          {report && (
            <>
              <div className="flex flex-wrap gap-2">
                <Chip label="Sent" value={String(summary.sent)} sub={`of ${summary.total} students`} />
                <Chip label="Failed" value={String(summary.failed)} tone={summary.failed > 0 ? 'bad' : 'default'} sub="not delivered to the mail server" />
                <Chip label="Opened" badge="approx." value={pct(summary.opened, summary.tracked)} sub={`${summary.opened} of ${summary.tracked} tracked`}
                  title="Approximate: some mail apps load images automatically (counted as opened without being read), others block images (read but not counted)." />
                <Chip label="Clicked" value={pct(summary.clicked, summary.reachedCount)} sub={`${summary.clicked} of ${summary.reachedCount} reached`}
                  title="Opened their exam link (from email or WhatsApp). This is the reliable signal." />
                <Chip label="Started" value={String(summary.started)} sub={`of ${summary.total}`} />
                <Chip label="Finished" value={String(summary.finished)} tone={summary.finished > 0 ? 'good' : 'default'} sub={`of ${summary.total}`} />
                {usesWhatsApp && <Chip label="WhatsApp" value={String(summary.waSent)} sub="sent" />}
              </div>

              <div className="flex items-start gap-2 rounded-lg bg-slate-50 border border-slate-200 px-3 py-2 text-xs text-slate-600">
                <Info size={14} className="shrink-0 mt-0.5 text-slate-400" aria-hidden="true" />
                <p>
                  <span className="font-semibold text-slate-700">Opens are approximate.</span> Apple Mail and some company mail filters load images
                  automatically, so an email can show as opened without being read; other apps block images, so a read email may not show at all.{' '}
                  <span className="font-semibold text-slate-700">Clicked link</span> (the student opened their exam link, from email or WhatsApp)
                  and <span className="font-semibold text-slate-700">Started</span> are the reliable signals. Emails sent before open tracking was
                  added show “Not tracked”. Times are in {timezoneName(tz)}.
                </p>
              </div>

              <div className="flex flex-col sm:flex-row sm:items-center gap-2">
                <div role="radiogroup" aria-label="Filter students" className="flex flex-wrap gap-1 p-1 rounded-xl bg-slate-100 border border-slate-200">
                  {FILTERS.map(f => {
                    const count = f.id === 'ALL' ? rows.length : rows.filter(r => matchesFilter(r, f.id)).length;
                    const active = filter === f.id;
                    return (
                      <button key={f.id} type="button" role="radio" aria-checked={active} title={f.hint} onClick={() => setFilter(f.id)}
                        className={`px-2.5 py-1 rounded-lg text-xs font-medium ${active ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600 hover:text-slate-900'}`}>
                        {f.label} <span className="tabular-nums text-slate-400">{count}</span>
                      </button>
                    );
                  })}
                </div>
                <label className="relative sm:ml-auto">
                  <span className="sr-only">Search students</span>
                  <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" aria-hidden="true" />
                  <input type="search" value={search} onChange={e => setSearch(e.target.value)} placeholder="Search name, email, ID"
                    className="w-full sm:w-64 pl-8 pr-3 py-1.5 rounded-lg border border-slate-200 text-sm focus:outline-none focus:ring-2 focus:ring-blue-200" />
                </label>
              </div>

              {report.truncated && (
                <p className="text-xs text-amber-800 bg-amber-50 border border-amber-100 rounded-lg px-3 py-2">Only the first {rows.length} students are shown.</p>
              )}

              {rows.length === 0 ? (
                <p className="text-sm text-slate-500 text-center py-8">Nothing has been sent for this exam yet, and no students are assigned to it.</p>
              ) : (
                <div className="lsc-panel overflow-hidden">
                  <div className="overflow-x-auto">
                    <table className="min-w-full text-sm">
                      <thead className="bg-slate-50 text-left text-[11px] uppercase tracking-wide text-slate-500">
                        <tr>
                          <th scope="col" className="px-3 py-2 font-semibold">Student</th>
                          <th scope="col" className="px-3 py-2 font-semibold">Emailed</th>
                          <th scope="col" className="px-3 py-2 font-semibold" title="Approximate (image pixel)">Opened <span className="normal-case tracking-normal font-normal text-amber-700">approx.</span></th>
                          <th scope="col" className="px-3 py-2 font-semibold" title="Opened their exam link (email or WhatsApp)">Clicked link</th>
                          <th scope="col" className="px-3 py-2 font-semibold">Started</th>
                          <th scope="col" className="px-3 py-2 font-semibold">Finished</th>
                          {usesWhatsApp && <th scope="col" className="px-3 py-2 font-semibold"><span className="inline-flex items-center gap-1"><MessageCircle size={12} aria-hidden="true" /> WhatsApp</span></th>}
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {paging.pageItems.map(r => (
                          <tr key={r.studentId} className="align-top">
                            <td className="px-3 py-2 min-w-[12rem]">
                              <div className="font-medium text-slate-800">{r.name || r.email || r.studentId}</div>
                              <div className="text-xs text-slate-500 break-all">{r.email || <span className="italic">no email</span>}{r.registrationId ? ` · ${r.registrationId}` : ''}</div>
                            </td>
                            <td className="px-3 py-2 min-w-[9rem]">
                              {r.emailStatus === 'SENT' ? (
                                <>
                                  <span className="text-slate-700 whitespace-nowrap">{fmt(r.emailedAt) || 'Sent'}</span>
                                  {r.emailCount > 1 && <span className="text-xs text-slate-400"> ({r.emailCount})</span>}
                                  {r.lastAttemptFailed && r.emailError && <div className="text-xs text-rose-600 break-words" title={r.emailError}>Last attempt failed: {r.emailError}</div>}
                                </>
                              ) : r.emailStatus === 'FAILED' ? (
                                <span className="text-rose-600 break-words" title={r.emailError || ''}>Failed{r.emailError ? `: ${r.emailError}` : ''}</span>
                              ) : r.emailStatus ? (
                                <span className="text-slate-500">{EMAIL_LABEL[r.emailStatus] || r.emailStatus}</span>
                              ) : dash}
                            </td>
                            <td className="px-3 py-2 whitespace-nowrap">
                              {r.emailStatus !== 'SENT' ? dash
                                : !r.tracked ? <span className="text-xs text-slate-400" title="Sent before open tracking was added">Not tracked</span>
                                : r.openedAt ? <span className="text-slate-700" title={r.openCount > 1 ? `Last ${fmt(r.lastOpenedAt)}` : undefined}>{openedText(r)}</span>
                                : dash}
                            </td>
                            <td className="px-3 py-2 whitespace-nowrap">{r.clickCount > 0 ? <span className="text-slate-800 font-medium">{clickedText(r)}</span> : dash}</td>
                            <td className="px-3 py-2 whitespace-nowrap">{r.startedAt ? <span className="text-slate-700">{startedText(r)}</span> : dash}</td>
                            <td className="px-3 py-2 whitespace-nowrap">
                              {r.finishedAt ? <span className="text-teal-700 font-medium">{finishedText(r)}</span>
                                : r.sessionStatus ? <span className={r.sessionStatus === 'TERMINATED' ? 'text-rose-600' : 'text-amber-700'}>{finishedText(r)}</span>
                                : dash}
                            </td>
                            {usesWhatsApp && (
                              <td className="px-3 py-2 min-w-[7rem]">
                                {r.waStatus ? <span className={r.waStatus === 'SENT' ? 'text-slate-700' : r.waStatus === 'FAILED' ? 'text-rose-600 break-words' : 'text-slate-500'}>{waText(r)}</span> : dash}
                              </td>
                            )}
                          </tr>
                        ))}
                        {filtered.length === 0 && (
                          <tr><td colSpan={usesWhatsApp ? 7 : 6} className="px-3 py-6 text-center text-slate-500">No students match.</td></tr>
                        )}
                      </tbody>
                    </table>
                  </div>
                  {paging.totalPages > 1 && <Pagination state={paging} label="students" />}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
};
