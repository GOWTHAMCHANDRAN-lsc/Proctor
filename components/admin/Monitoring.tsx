import React, { useEffect, useRef, useState } from 'react';
import { ExamSession, Student, Exam } from '../../types';
import { Monitor, Wifi, MapPin, Search, AlertTriangle, Network, RotateCcw, ShieldAlert } from 'lucide-react';
import { apiGet, apiPost, getApiErrorMessage } from '../../services/api';
import { Pagination, usePagination } from './Pagination';
import { IncidentEvidenceDialog } from './IncidentEvidenceDialog';
import { LoadErrorBanner, LoadErrorState, LoadingState, isShowableLoadError, loadErrorText, useNotices } from './Feedback';
import { useConfirm } from './Modal';

interface MonitoringProps {
  sessions: ExamSession[];
  students: Student[];
  exams: Exam[];
  onRefreshSessions: () => Promise<void>;
}

// Session list refresh cadence while this screen is open (paused while the tab is hidden).
const SESSION_REFRESH_MS = 30000;
// Rows per server page: the screen opens on running attempts + the last 24 h, "Load older" pages back.
const RECENT_LIMIT = 500;
const OLDER_LIMIT = 200;

type MonitoredSession = ExamSession & { id?: number; isLatestAttempt?: boolean };
interface SessionPage { sessions: MonitoredSession[]; hasMore?: boolean; nextBefore?: string | null }

// The signed-in staff role (same stored auth payload Layout/Dashboard read).
const getStoredAdminRole = (): string => {
  if (typeof window === 'undefined') return '';
  try {
    const raw = localStorage.getItem('pg_admin_auth');
    return raw ? String(JSON.parse(raw)?.role || '').toUpperCase() : '';
  } catch {
    return '';
  }
};

export const Monitoring: React.FC<MonitoringProps> = ({ sessions: appSessions, students, exams, onRefreshSessions }) => {
  const [searchTerm, setSearchTerm] = useState('');
  const [filterType, setFilterType] = useState<'ALL' | 'SUSPICIOUS'>('ALL');
  const [resettingKey, setResettingKey] = useState<string | null>(null);
  // In-app notices and confirm dialogs in place of window.alert() / window.confirm().
  const [notify, noticeView] = useNotices();
  const [askConfirm, confirmView] = useConfirm();
  // The attempt whose proctoring incidents + evidence are open in the evidence dialog.
  const [evidenceFor, setEvidenceFor] = useState<null | {
    examId: string; studentId: string; fromTs: number; toTs: number | null; candidate: string; examTitle: string;
  }>(null);
  // Resetting a MAC binding is ADMIN / SUPER_ADMIN only server-side (sessions.php reset_mac), so a
  // proctor would only ever get "Failed to reset MAC binding." — don't offer them the button.
  const canResetMac = ['ADMIN', 'SUPER_ADMIN'].includes(getStoredAdminRole());

  // This screen loads its own list from the server instead of the app-wide every-session-ever list:
  // running attempts + the last 24 h (sessions.php?view=recent, refreshed every 30 s while visible),
  // and older pages only when asked ("Load older"). Rows carry the server's own isLatestAttempt.
  const [recent, setRecent] = useState<MonitoredSession[] | null>(null);
  const [older, setOlder] = useState<MonitoredSession[]>([]);
  const [olderCursor, setOlderCursor] = useState<string | null>(null);
  const [hasOlder, setHasOlder] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const olderLoadedRef = useRef(false);
  // A failed load is shown as such — never as an empty / stale table with no explanation.
  const [recentError, setRecentError] = useState('');
  const [olderError, setOlderError] = useState('');

  const loadRecent = async () => {
    try {
      const res = await apiGet<SessionPage>(`sessions.php?view=recent&limit=${RECENT_LIMIT}`);
      const rows = Array.isArray(res?.sessions) ? res.sessions : [];
      setRecent(rows);
      // Until older pages are opened, "Load older" continues from the end of the recent window.
      if (!olderLoadedRef.current) {
        setOlderCursor(res?.nextBefore ?? null);
        setHasOlder(rows.length > 0 && res?.nextBefore != null);
      }
      setRecentError('');
    } catch (e) {
      console.error('Failed to load sessions:', e);
      if (isShowableLoadError(e)) setRecentError(loadErrorText(e));
    }
  };
  const loadRecentRef = useRef(loadRecent);
  loadRecentRef.current = loadRecent;

  useEffect(() => {
    void loadRecentRef.current();
    const id = window.setInterval(() => {
      if (!document.hidden) void loadRecentRef.current();
    }, SESSION_REFRESH_MS);
    return () => window.clearInterval(id);
  }, []);

  const loadOlder = async () => {
    if (!olderCursor || loadingOlder) return;
    setLoadingOlder(true);
    try {
      const res = await apiGet<SessionPage>(`sessions.php?view=older&limit=${OLDER_LIMIT}&before=${encodeURIComponent(olderCursor)}`);
      const rows = Array.isArray(res?.sessions) ? res.sessions : [];
      olderLoadedRef.current = true;
      setOlder(prev => [...prev, ...rows]);
      setOlderCursor(res?.nextBefore ?? null);
      setHasOlder(!!res?.hasMore);
      setOlderError('');
    } catch (e) {
      console.error('Failed to load older sessions:', e);
      if (isShowableLoadError(e)) setOlderError(loadErrorText(e));
    } finally {
      setLoadingOlder(false);
    }
  };

  // Recent rows win over an older copy of the same attempt (fresher flags/status).
  const sessions: MonitoredSession[] = (() => {
    if (recent === null) return appSessions; // first paint: whatever the app already has
    const seen = new Set<string>();
    const out: MonitoredSession[] = [];
    [...recent, ...older].forEach(s => {
      const key = s.id != null ? `id:${s.id}` : `${s.examId}:${s.studentId}:${s.startTime}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push(s);
    });
    return out;
  })();

  const refreshAll = async () => {
    await Promise.all([loadRecent(), onRefreshSessions().catch(() => {})]);
  };

  // --- Analysis Logic ---
  // NOTE: Students attending from the same public IP (shared campus/office network, common
  // household router, mobile carrier NAT, etc.) is expected and is NOT treated as suspicious —
  // only an IP *changing* mid-session, a device change, or a location change are flagged.
  const activeCount = sessions.filter(s => s.status === 'IN_PROGRESS').length;

  // sessions.php `reset` always acts on the student's MOST RECENT attempt for the exam, whichever row
  // was clicked. Renew on an older, superseded row would therefore flip the newer attempt (possibly a
  // COMPLETED, passed one) to TERMINATED — so Renew is only offered on the latest attempt's row.
  const latestStartByKey = new Map<string, number>();
  sessions.forEach(s => {
    const k = `${s.examId}:${s.studentId}`;
    const prev = latestStartByKey.get(k);
    if (prev === undefined || s.startTime > prev) latestStartByKey.set(k, s.startTime);
  });

  // Combine data for display
  const displayData = sessions.map(session => {
    const student = students.find(s => s.id === session.studentId);
    const exam = exams.find(e => e.id === session.examId);

    return {
        ...session,
        studentName: student?.fullName || 'Unknown Student',
        studentReg: student?.registrationId || '---',
        examTitle: exam?.title || 'Unknown Exam',
        isActive: session.status === 'IN_PROGRESS',
        isLatestAttempt: typeof (session as MonitoredSession).isLatestAttempt === 'boolean'
          ? !!(session as MonitoredSession).isLatestAttempt
          : latestStartByKey.get(`${session.examId}:${session.studentId}`) === session.startTime,
        isIpChanged: !!session.ipChangeDetected,
        isDeviceChanged: !!session.deviceChangeDetected,
        isLocationChanged: !!session.locationChangeDetected
    };
  }).filter(item => {
    const matchesSearch =
        item.studentName.toLowerCase().includes(searchTerm.toLowerCase()) ||
        item.ipAddress?.includes(searchTerm) ||
        item.examTitle.toLowerCase().includes(searchTerm.toLowerCase());

    const isSuspicious = item.isIpChanged || item.isDeviceChanged || item.isLocationChanged;
    // "Flagged, in progress" deliberately leaves finished attempts out (the button says so).
    if (filterType === 'SUSPICIOUS') return matchesSearch && isSuspicious && item.isActive;
    return matchesSearch;
  });

  const paging = usePagination(displayData, `${searchTerm}|${filterType}`);

  return (
    <div className="space-y-6">
      {noticeView}
      {confirmView}
      <div className="flex flex-col gap-4 xl:flex-row xl:items-end xl:justify-between">
        <div>
           <h2 className="lsc-title flex items-center gap-2">
             <Network className="text-[var(--lsc-primary)]" aria-hidden="true" /> Monitoring
           </h2>
           <p className="lsc-subtitle mt-1">Network and device checks for each attempt: IP, device and location changes.</p>
        </div>

        <div className="flex flex-wrap gap-3">
            <div className="lsc-panel px-4 py-3 flex items-center gap-3">
                <div className="p-2 bg-teal-100 text-teal-600 rounded-full">
                    <Wifi size={18} />
                </div>
                <div>
                    <div className="text-2xl font-bold text-slate-900 leading-none">{activeCount}</div>
                    <div className="text-[10px] text-slate-500 font-semibold uppercase tracking-widest">Active Connections</div>
                </div>
            </div>
        </div>
      </div>

      {/* Control Bar */}
      <div className="lsc-panel p-4 flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
         <div className="flex flex-col gap-1">
           <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Which sessions to show">
              <button
                  type="button"
                  onClick={() => setFilterType('ALL')}
                  aria-pressed={filterType === 'ALL'}
                  className={`min-h-[40px] px-4 py-2 rounded-lg text-sm font-medium transition-colors ${filterType === 'ALL' ? 'bg-slate-900 text-white shadow-sm' : 'text-slate-600 hover:bg-slate-100'}`}
              >
                  All sessions
              </button>
              <button
                  type="button"
                  onClick={() => setFilterType('SUSPICIOUS')}
                  aria-pressed={filterType === 'SUSPICIOUS'}
                  aria-describedby="monitoring-flagged-hint"
                  className={`min-h-[40px] flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition-colors ${filterType === 'SUSPICIOUS' ? 'bg-[#d93025] text-white shadow-sm' : 'text-slate-600 hover:bg-orange-50 hover:text-orange-600'}`}
              >
                  <AlertTriangle size={16} aria-hidden="true" /> Flagged, in progress
              </button>
           </div>
           <p id="monitoring-flagged-hint" className="text-[11px] text-slate-500">
             {filterType === 'SUSPICIOUS'
               ? 'Showing running attempts with an IP, device or location change. Finished attempts are hidden — switch to All sessions to see them.'
               : 'Flagged = the IP, device or location changed during the attempt.'}
           </p>
         </div>
         <div className="relative">
             <label htmlFor="monitoring-search" className="sr-only">Search sessions by IP, student or exam</label>
             <Search className="absolute left-3 top-2.5 text-slate-400" size={16} aria-hidden="true" />
             <input
                id="monitoring-search"
                type="search"
                placeholder="Search IP, student or exam…"
                className="pl-9 pr-4 py-2 border border-slate-200 rounded-lg outline-none w-full sm:w-64 text-sm bg-white"
                value={searchTerm}
                onChange={e => setSearchTerm(e.target.value)}
             />
         </div>
      </div>

      {recentError && recent !== null && (
        <LoadErrorBanner text={`Couldn't refresh sessions — showing the last loaded list. ${recentError}`} onRetry={() => { void loadRecent(); }} />
      )}
      {recentError && recent === null && displayData.length > 0 && (
        <LoadErrorBanner text={`Couldn't load the latest sessions — the list below may be incomplete or out of date. ${recentError}`} onRetry={() => { void loadRecent(); }} />
      )}

      {/* Data Grid */}
      <div className="lsc-panel overflow-hidden">
         <div className="lsc-table-wrap">
         <table className="w-full min-w-[960px] text-left text-sm">
             <thead className="bg-slate-50 border-b border-slate-200">
                 <tr>
                     <th className="px-6 py-4 font-semibold text-slate-500 uppercase tracking-wider text-xs">Student</th>
                     <th className="px-6 py-4 font-semibold text-slate-500 uppercase tracking-wider text-xs">Active Exam</th>
                     <th className="px-6 py-4 font-semibold text-slate-500 uppercase tracking-wider text-xs">Network Identity (IP)</th>
                     <th className="px-6 py-4 font-semibold text-slate-500 uppercase tracking-wider text-xs">Location &amp; device</th>
                     <th className="px-6 py-4 font-semibold text-slate-500 uppercase tracking-wider text-xs text-right">Actions</th>
                 </tr>
             </thead>
             <tbody className="divide-y divide-slate-100">
                 {paging.pageItems.map(session => (
                     // Keyed by the session identity, not the row index — with paging the index is
                     // page-local and would make React reuse the wrong row across page changes. The
                     // start time disambiguates renewed attempts of the same exam + student.
                     <tr key={`${session.examId}:${session.studentId}:${session.startTime}`} className="hover:bg-slate-50/80 transition-colors">
                         <td className="px-6 py-4">
                             <div className="font-bold text-slate-900">{session.studentName}</div>
                             <div className="text-xs text-slate-500 font-mono">{session.studentReg}</div>
                         </td>
                         <td className="px-6 py-4">
                             <div className="text-slate-700 font-medium truncate max-w-[200px]" title={session.examTitle}>{session.examTitle}</div>
                             <div className="text-xs text-slate-500 flex items-center gap-1 mt-0.5">
                                 {/* "Elapsed" only means something while the attempt is running — for a
                                     finished one it used to keep counting forever ("4320m elapsed"). */}
                                 <ClockIcon />{' '}
                                 {!session.startTime
                                   ? 'Start time unknown'
                                   : session.isActive
                                     ? `${Math.max(0, Math.floor((Date.now() - session.startTime) / 60000))}m elapsed`
                                     : `Started ${new Date(session.startTime).toLocaleString()}`}
                             </div>
                         </td>
                         <td className="px-6 py-4 font-mono">
                             <div className="flex items-center gap-2">
                                 <span className="bg-slate-100 px-2 py-1 rounded text-slate-700 font-medium border border-slate-200">
                                     {session.ipAddress || 'Unknown'}
                                 </span>
                                 {session.isIpChanged && (
                                     <span className="flex items-center gap-1 text-[10px] font-bold bg-amber-100 text-amber-700 px-2 py-0.5 rounded-full border border-amber-200">
                                         <AlertTriangle size={10} /> IP CHANGE
                                     </span>
                                 )}
                             </div>
                         </td>
                         <td className="px-6 py-4">
                             <div className="flex items-center gap-1.5 text-slate-700">
                                 <MapPin size={14} className="text-slate-400" />
                                 {session.location || 'Unknown Location'}
                             </div>
                             {session.locationLat !== null && session.locationLat !== undefined && session.locationLng !== null && session.locationLng !== undefined && (
                               <a
                                 href={`https://www.google.com/maps?q=${session.locationLat},${session.locationLng}`}
                                 target="_blank"
                                 rel="noreferrer"
                                 className="mt-1 inline-flex text-[11px] font-semibold text-blue-600 hover:underline"
                               >
                                 Open map ({session.locationAccuracy ? `${session.locationAccuracy}m` : 'accuracy N/A'})
                               </a>
                             )}
                             <div className="text-xs text-slate-400 mt-1 truncate max-w-[150px]" title={session.userAgent}>
                                 {session.userAgent ? session.userAgent.split(')')[0] + ')' : 'Unknown Device'}
                             </div>
                             <div className="mt-1 flex items-center gap-2 text-[11px] text-slate-500">
                                 <span className="font-mono bg-slate-100 px-2 py-0.5 rounded border border-slate-200">
                                     {session.deviceFingerprint ? session.deviceFingerprint.slice(0, 10) + '...' : 'Fingerprint N/A'}
                                 </span>
                                 {session.isDeviceChanged && (
                                     <span className="flex items-center gap-1 text-[10px] font-bold bg-amber-100 text-amber-700 px-2 py-0.5 rounded-full border border-amber-200">
                                         <AlertTriangle size={10} /> DEVICE CHANGE
                                     </span>
                                 )}
                                 {session.isLocationChanged && (
                                     <span className="flex items-center gap-1 text-[10px] font-bold bg-red-100 text-red-700 px-2 py-0.5 rounded-full border border-red-200">
                                         <AlertTriangle size={10} /> LOCATION
                                     </span>
                                 )}
                             </div>
                             {(session as any).macAddress && (
                                 <div className="mt-1 flex items-center gap-2 text-[11px] text-purple-600">
                                     <span className="font-mono bg-purple-50 px-2 py-0.5 rounded border border-purple-200">
                                         MAC: {(session as any).macAddress}
                                     </span>
                                     {(session as any).macBound && (
                                         <span className="flex items-center gap-1 text-[10px] font-bold bg-purple-100 text-purple-700 px-2 py-0.5 rounded-full border border-purple-200">
                                             BOUND
                                         </span>
                                     )}
                                 </div>
                             )}
                         </td>
                         <td className="px-6 py-4 text-right">
                             <div className="flex justify-end items-center gap-3">
                                 <div className={`flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold border ${session.isIpChanged || session.isDeviceChanged || session.isLocationChanged ? 'bg-red-100 text-red-700 border-red-200' : 'bg-slate-100 text-slate-600 border-slate-200'}`}>
                                     {session.isIpChanged || session.isDeviceChanged || session.isLocationChanged ? (
                                         <>
                                           <AlertTriangle size={12} /> FLAGGED
                                         </>
                                     ) : session.isActive ? (
                                         // Only means "no IP / device / location change seen" — not a
                                         // verdict on the attempt as a whole.
                                         <span className="inline-flex items-center gap-1.5" title="No IP, device or location change detected">
                                            <Monitor size={12} aria-hidden="true" /> NO CHANGES
                                         </span>
                                     ) : (
                                         <>
                                           <Monitor size={12} aria-hidden="true" /> FINISHED
                                         </>
                                     )}
                                 </div>
                                 <div className="flex items-center gap-2">
                                     <button
                                       onClick={() => {
                                         // Events of THIS attempt: from its start until a newer attempt began.
                                         const newer = sessions
                                           .filter(s => s.examId === session.examId && s.studentId === session.studentId && s.startTime > session.startTime)
                                           .map(s => s.startTime);
                                         setEvidenceFor({
                                           examId: session.examId,
                                           studentId: session.studentId,
                                           fromTs: session.startTime,
                                           toTs: newer.length ? Math.min(...newer) : null,
                                           candidate: `${session.studentName} (${session.studentReg})`,
                                           examTitle: session.examTitle,
                                         });
                                       }}
                                       className="flex items-center gap-1 px-3 py-1 rounded-full text-xs font-bold border border-rose-200 bg-rose-50 text-rose-700 hover:bg-rose-100"
                                       title="Proctoring incidents of this attempt with camera + screen evidence"
                                     >
                                       <ShieldAlert size={12} /> Evidence
                                     </button>
                                     {!session.isLatestAttempt ? (
                                       <span className="text-[11px] font-semibold text-slate-400" title="A newer attempt exists for this student and exam — manage it from that row.">
                                         Superseded
                                       </span>
                                     ) : (
                                     <button
                                       onClick={async () => {
                                         if (!(await askConfirm({
                                           title: 'Renew this link?',
                                           message: session.status === 'COMPLETED'
                                             ? 'This student already completed the exam. Renewing keeps their previous attempt on record (marked as superseded) and lets them start a brand-new attempt on the same link.'
                                             : 'The current attempt is kept on record (marked as superseded), and the student can start a fresh attempt on the same link.',
                                           confirmLabel: 'Renew link',
                                         }))) {
                                           return;
                                         }
                                         const key = `${session.examId}:${session.studentId}`;
                                         setResettingKey(key);
                                         try {
                                           await apiPost('sessions.php', {
                                             action: 'reset',
                                             examId: session.examId,
                                             studentId: session.studentId
                                           });
                                           notify(`Link renewed for ${session.studentName}. The previous attempt was preserved (not deleted) and the student can start again.`, 'success');
                                           await refreshAll();
                                         } catch (e) {
                                           console.error(e);
                                           notify(`Couldn't renew the link. ${getApiErrorMessage(e, 'Please try again.')}`);
                                         } finally {
                                           setResettingKey(null);
                                         }
                                       }}
                                       className="flex items-center gap-1 px-3 py-1 rounded-full text-xs font-bold border border-blue-200 bg-blue-50 text-blue-700 hover:bg-blue-100 disabled:opacity-60 disabled:cursor-not-allowed"
                                       title="Renew link — previous attempt is preserved, never deleted"
                                       disabled={resettingKey === `${session.examId}:${session.studentId}`}
                                     >
                                       <RotateCcw size={12} />
                                       {resettingKey === `${session.examId}:${session.studentId}` ? 'Renewing...' : 'Renew'}
                                     </button>
                                     )}
                                     {canResetMac && (
                                     <button
                                       onClick={async () => {
                                         if (!(await askConfirm({
                                           title: 'Reset the device binding?',
                                           message: 'The student will be able to continue this exam from a different device.',
                                           confirmLabel: 'Reset binding',
                                         }))) {
                                           return;
                                         }
                                         const key = `mac:${session.examId}:${session.studentId}`;
                                         setResettingKey(key);
                                         try {
                                           await apiPost('sessions.php', {
                                             action: 'reset_mac',
                                             examId: session.examId,
                                             studentId: session.studentId
                                           });
                                           notify(`Device binding reset for ${session.studentName}. They can now continue from a different device.`, 'success');
                                           await refreshAll();
                                         } catch (e) {
                                           console.error(e);
                                           notify(`Couldn't reset the device binding. ${getApiErrorMessage(e, 'Please try again.')}`);
                                         } finally {
                                           setResettingKey(null);
                                         }
                                       }}
                                       className="flex items-center gap-1 px-3 py-1 rounded-full text-xs font-bold border border-purple-200 bg-purple-50 text-purple-700 hover:bg-purple-100 disabled:opacity-60 disabled:cursor-not-allowed"
                                       title="Reset MAC binding to allow student to take exam from different device"
                                       disabled={resettingKey === `mac:${session.examId}:${session.studentId}`}
                                     >
                                       <RotateCcw size={12} />
                                       {resettingKey === `mac:${session.examId}:${session.studentId}` ? 'Resetting...' : 'Reset MAC'}
                                     </button>
                                     )}
                                 </div>
                             </div>
                         </td>
                     </tr>
                 ))}
                 {displayData.length === 0 && (
                     <tr>
                         <td colSpan={5} className="py-12 text-center text-slate-400">
                             {recent === null && recentError ? (
                               <LoadErrorState what="sessions" detail={recentError} onRetry={() => { void loadRecent(); }} className="py-0" />
                             ) : recent === null ? (
                               <LoadingState label="Loading sessions…" className="py-0" />
                             ) : filterType === 'SUSPICIOUS'
                               ? 'No running attempts are flagged right now. Finished attempts are not shown with this filter.'
                               : sessions.length > 0 ? 'No sessions match your search.' : 'No sessions in the last 24 hours.'}
                         </td>
                     </tr>
                 )}
             </tbody>
         </table>
         </div>
         <Pagination state={paging} label="sessions" />
         {(hasOlder || recent !== null) && (
           <div className="flex items-center justify-between gap-3 border-t border-slate-100 px-4 py-3 text-xs text-slate-500">
             <span>
               {older.length === 0
                 ? 'Showing running attempts and those started in the last 24 hours.'
                 : `Showing running attempts, the last 24 hours and ${older.length} older attempt${older.length === 1 ? '' : 's'}.`}
             </span>
             {olderError && (
               <span role="alert" className="text-rose-700">Couldn't load older attempts. {olderError}</span>
             )}
             {hasOlder && (
               <button
                 type="button"
                 onClick={() => void loadOlder()}
                 disabled={loadingOlder}
                 className="px-3 py-1.5 rounded-lg border border-slate-200 bg-white text-slate-700 font-semibold hover:bg-slate-50 disabled:opacity-60"
               >
                 {loadingOlder ? 'Loading…' : olderError ? 'Retry' : 'Load older'}
               </button>
             )}
           </div>
         )}
      </div>
      {evidenceFor && (
        <IncidentEvidenceDialog {...evidenceFor} onClose={() => setEvidenceFor(null)} />
      )}
    </div>
  );
};

const ClockIcon = () => (
    <svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
);
