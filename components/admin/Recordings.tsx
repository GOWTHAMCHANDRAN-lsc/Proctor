import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Download, Film, Camera, Monitor, Layers, Search, ShieldAlert, ShieldCheck, RefreshCw, ScanSearch, Loader2, Clapperboard, Images, AlertTriangle, X } from 'lucide-react';
import { apiGet, apiPost, getApiErrorMessage } from '../../services/api';
import { LoadErrorBanner, LoadErrorState, LoadingState, NoticeBar, isShowableLoadError, loadErrorText, type Notice } from './Feedback';
import { Pagination, usePagination } from './Pagination';
import { groupViolationEpisodes, isSustained, formatEpisodeDuration } from '../../services/violationEpisodes';
import { violationDisplayLabel, countingLabel } from '../../services/violationLabels';
import { EvidenceLightbox, useEvidenceImages, type EvidenceDetails } from './EvidenceViewer';
import { EvidenceClipPlayer, clipLabel } from './EvidenceClipPlayer';
import { EvidenceClip, EvidenceSnapshot, Exam, RecordingSessionRecord, RecordingSummary, RecordingStreamType, Student, ViolationLog } from '../../types';

interface RecordingsProps {
  exams: Exam[];
  students: Student[];
}

interface RecordingViolation extends ViolationLog {
  id?: number | string;
  sessionId?: number | null;
  hasSnapshot?: boolean;
}

const violationSeverity = (v: RecordingViolation): 'high' | 'medium' | 'low' => {
  const meta = (v.metadata?.severity as string | undefined)?.toLowerCase();
  if (meta === 'high' || meta === 'medium' || meta === 'low') return meta;
  if (['MULTIPLE_FACES', 'PHONE_DETECTED', 'IDENTITY_CHANGE', 'COPY_PASTE'].includes(v.type)) return 'high';
  if (v.type === 'GAZE_AWAY') return 'low';
  return 'medium';
};

const severityChip: Record<'high' | 'medium' | 'low', string> = {
  high: 'bg-rose-100 text-rose-700 border-rose-200',
  medium: 'bg-amber-100 text-amber-700 border-amber-200',
  low: 'bg-slate-100 text-slate-600 border-slate-200',
};

const formatOffset = (seconds: number): string => {
  const s = Math.max(0, Math.floor(seconds));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${r.toString().padStart(2, '0')}`;
};


const resolveVideoUrl = (raw?: string | null) => {
  if (!raw) return null;
  if (raw.startsWith('http://') || raw.startsWith('https://') || raw.startsWith('/')) return raw;
  return `/api/${raw}`;
};

// Stream size for the button label. Rounding to whole MB labelled every short (<0.5 MB) recording
// "0MB", which read as an empty/broken file even though it plays.
const formatStreamSize = (bytes?: number | null): string => {
  const b = bytes || 0;
  if (b <= 0) return '0MB';
  if (b < 1024 * 1024) return `${Math.max(1, Math.round(b / 1024))}KB`;
  return `${Math.round(b / 1024 / 1024)}MB`;
};

// Staff role from the stored auth payload. Recheck is ADMIN / SUPER_ADMIN only server-side
// (recordings.php RECHECK), but this screen is also open to proctors.
const getStoredAdminRole = (): string => {
  if (typeof window === 'undefined') return '';
  try {
    const raw = localStorage.getItem('pg_admin_auth');
    return raw ? String(JSON.parse(raw)?.role || '').toUpperCase() : '';
  } catch {
    return '';
  }
};

export const Recordings: React.FC<RecordingsProps> = ({ exams, students }) => {
  const [summary, setSummary] = useState<RecordingSummary>({
    cameraCount: 0,
    screenCount: 0,
    combinedCount: 0,
    totalCount: 0,
  });
  const [sessions, setSessions] = useState<RecordingSessionRecord[]>([]);
  const [search, setSearch] = useState('');
  const [selectedExamId, setSelectedExamId] = useState('ALL');
  const [selectedStudentId, setSelectedStudentId] = useState('ALL');
  const [selectedStatus, setSelectedStatus] = useState<'ALL' | RecordingSessionRecord['status']>('ALL');
  const [selectedStreamType, setSelectedStreamType] = useState<'ALL' | RecordingStreamType | 'clips'>('ALL');
  // Evidence-clip sessions: the clips + timeline snapshots panel, and the clip player.
  const [evidenceSession, setEvidenceSession] = useState<RecordingSessionRecord | null>(null);
  const [evidenceData, setEvidenceData] = useState<{ clips: EvidenceClip[]; snapshots: EvidenceSnapshot[] } | null>(null);
  const [evidenceError, setEvidenceError] = useState<string | null>(null);
  const [clipView, setClipView] = useState<EvidenceClip | null>(null);
  const [snapshotView, setSnapshotView] = useState<EvidenceDetails | null>(null);
  const [activeStream, setActiveStream] = useState<{ label: string; url: string; live: boolean; startedAt: number; studentLabel: string; examLabel: string } | null>(null);
  const [streamRefreshNonce, setStreamRefreshNonce] = useState(0);
  const [videoError, setVideoError] = useState<string | null>(null);
  const [sessionViolations, setSessionViolations] = useState<RecordingViolation[]>([]);
  const [violationsLoading, setViolationsLoading] = useState(false);
  const [recheckStarting, setRecheckStarting] = useState<Record<number, boolean>>({});
  // Distinct loading / error states so a failed load never reads as "No recordings found".
  const [listLoaded, setListLoaded] = useState(false);
  const [listError, setListError] = useState('');
  const [notice, setNotice] = useState<Notice | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const canRecheck = ['ADMIN', 'SUPER_ADMIN'].includes(getStoredAdminRole());
  // Guards for the 15s list refresh: never stack overlapping list requests, and drop responses that
  // land after the screen was closed.
  const loadInFlightRef = useRef(false);
  const mountedRef = useRef(true);
  // Identifies the stream whose proctoring timeline is currently wanted, so a slow violations response
  // for a previously opened (or already closed) recording can't overwrite the current one.
  const violationsReqRef = useRef(0);

  const load = async () => {
    loadInFlightRef.current = true;
    try {
      const [sumRes, listRes] = await Promise.all([
        apiGet<{ summary: RecordingSummary }>('recordings.php?mode=summary'),
        apiGet<{ recordings: RecordingSessionRecord[] }>('recordings.php?mode=list&limit=250'),
      ]);
      if (!mountedRef.current) return;
      if (sumRes?.summary) setSummary(sumRes.summary);
      if (listRes?.recordings) setSessions(listRes.recordings);
      setListError('');
      setListLoaded(true);
    } catch (e) {
      console.error('Failed to load recordings:', e);
      if (mountedRef.current && isShowableLoadError(e)) setListError(loadErrorText(e));
    } finally {
      loadInFlightRef.current = false;
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    void load();
    // Background refresh: paused while the tab is hidden (catches up as soon as it is visible again)
    // and skipped while a previous refresh is still running. Explicit loads (e.g. after Recheck)
    // always run.
    const tick = () => { if (!document.hidden && !loadInFlightRef.current) void load(); };
    const id = window.setInterval(tick, 15000);
    const onVisible = tick;
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      mountedRef.current = false;
      window.clearInterval(id);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, []);

  // Starts an on-demand re-analysis of this recording's camera stream against the live AI
  // detector — the same manual workflow used to catch what live detection missed, now a button.
  // The job runs in the background server-side; the 15s auto-refresh above picks up its
  // PENDING -> RUNNING -> DONE/FAILED status as it progresses, no separate polling needed.
  const handleRecheck = async (recordingId: number) => {
    setRecheckStarting(prev => ({ ...prev, [recordingId]: true }));
    try {
      await apiPost('recordings.php', { action: 'RECHECK', recordingId });
      await load();
    } catch (e: any) {
      setNotice({ tone: 'error', text: `Could not start the recheck. ${getApiErrorMessage(e, '')}`.trim() });
    } finally {
      setRecheckStarting(prev => ({ ...prev, [recordingId]: false }));
    }
  };

  // NOTE: a live recording is deliberately NOT auto-refreshed.
  //
  // This used to bump streamRefreshNonce every 5s, which fed both the <video> `key` and a
  // cache-busting query param — so the element was destroyed and rebuilt every 5 seconds, each time
  // restarting the download of the WHOLE file from byte 0. Once a recording passed a few MB (they
  // reach 70MB+ within the hour) it could never buffer enough to paint a frame before the next
  // teardown, and the admin just saw a permanently blank player while the live wall worked fine.
  //
  // The file on disk is an append-only WebM, so re-reading it from the start is the ONLY way to
  // pick up newly written data anyway. That is a deliberate, explicit action now (the Reload
  // button), not something that fires under the admin every 5 seconds.

  // Only sessions that actually captured something are worth showing. Every page reload / reconnect
  // re-INITs a new recording_session, so a student who refreshes a few times leaves several
  // same-name rows behind — most of them empty (INIT, then the tab closed before any chunk). We keep
  // a session if any stream has bytes on disk, or if it's still live (INIT/RECORDING) — the 2-minute
  // server sweep closes truly-dead empties to COMPLETED, at which point they drop out here.
  const dataSessions = useMemo(
    () => sessions.filter(s =>
      s.streams.some(st => st.hasFile) || (s.clipCount ?? 0) > 0 || (s.snapshotCount ?? 0) > 0
      || s.status === 'INIT' || s.status === 'RECORDING'),
    [sessions]
  );

  const examOptions = useMemo(() => {
    const ids = Array.from(new Set(dataSessions.map(s => s.examId)));
    return ids
      .map(id => ({
        id,
        label: exams.find(e => e.id === id)?.title || id,
      }))
      .sort((a, b) => a.label.localeCompare(b.label));
  }, [dataSessions, exams]);

  const studentOptions = useMemo(() => {
    const ids = Array.from(new Set<string>(dataSessions.map(s => s.studentId)));
    return ids
      .map(id => {
        const student = students.find(s => s.id === id);
        return {
          id,
          label: student ? `${student.fullName} (${student.registrationId})` : id,
        };
      })
      .sort((a, b) => a.label.localeCompare(b.label));
  }, [dataSessions, students]);

  const hasActiveFilters = selectedExamId !== 'ALL'
    || selectedStudentId !== 'ALL'
    || selectedStatus !== 'ALL'
    || selectedStreamType !== 'ALL'
    || search.trim() !== '';

  const filtered = useMemo(() => {
    const term = search.trim().toLowerCase();
    const isSearchActive = term !== '';

    if (
      !isSearchActive
      && selectedExamId === 'ALL'
      && selectedStudentId === 'ALL'
      && selectedStatus === 'ALL'
      && selectedStreamType === 'ALL'
    ) {
      return dataSessions;
    }

    return dataSessions.filter(item => {
      if (selectedExamId !== 'ALL' && item.examId !== selectedExamId) return false;
      if (selectedStudentId !== 'ALL' && item.studentId !== selectedStudentId) return false;
      if (selectedStatus !== 'ALL' && item.status !== selectedStatus) return false;
      if (selectedStreamType === 'clips') {
        if (item.captureMode !== 'CLIPS') return false;
      } else if (selectedStreamType !== 'ALL') {
        const hasSelectedStream = item.streams.some(
          s => s.streamType === selectedStreamType && s.hasFile
        );
        if (!hasSelectedStream) return false;
      }

      if (!isSearchActive) return true;

      const exam = exams.find(e => e.id === item.examId);
      const student = students.find(s => s.id === item.studentId);
      return (
        item.examId.toLowerCase().includes(term) ||
        item.studentId.toLowerCase().includes(term) ||
        (exam?.title || '').toLowerCase().includes(term) ||
        (student?.fullName || '').toLowerCase().includes(term)
      );
    });
  }, [dataSessions, search, exams, students, selectedExamId, selectedStudentId, selectedStatus, selectedStreamType]);

  const paging = usePagination(filtered, `${search}|${selectedExamId}|${selectedStudentId}|${selectedStatus}|${selectedStreamType}`);

  // One continuous problem produces 100+ raw rows; the timeline shows real incidents instead.
  // Evidence images travel as row references (`id:<rowId>`) and load on demand.
  const timeline = useMemo(() => groupViolationEpisodes(
    sessionViolations.map(v => ({ ...v, snapshot: v.snapshot || (v.hasSnapshot && v.id != null ? `id:${v.id}` : undefined) })),
  ), [sessionViolations]);
  const timelineEvidence = useEvidenceImages(timeline
    .map(ep => (typeof ep.snapshot === 'string' && ep.snapshot.startsWith('id:') ? ep.snapshot.slice(3) : ''))
    .filter(Boolean));
  const [evidenceView, setEvidenceView] = useState<EvidenceDetails | null>(null);

  const loadSessionViolations = async (session: RecordingSessionRecord) => {
    const reqId = ++violationsReqRef.current;
    setSessionViolations([]);
    if (!session.sessionId) {
      setViolationsLoading(false);
      return;
    }
    setViolationsLoading(true);
    try {
      const res = await apiGet<{ violations: RecordingViolation[] }>(
        `violations.php?sessionId=${session.sessionId}&limit=2000&noSnapshots=1`
      );
      if (reqId !== violationsReqRef.current || !mountedRef.current) return;
      const list = Array.isArray(res?.violations) ? res.violations : [];
      // Oldest first so the timeline reads top-to-bottom with the video.
      list.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
      setSessionViolations(list);
    } catch (e) {
      if (reqId !== violationsReqRef.current || !mountedRef.current) return;
      console.error('Failed to load session violations:', e);
      setSessionViolations([]);
    } finally {
      if (reqId === violationsReqRef.current && mountedRef.current) setViolationsLoading(false);
    }
  };

  const openStream = (session: RecordingSessionRecord, streamType: 'camera' | 'screen' | 'combined') => {
    const stream = session.streams.find(s => s.streamType === streamType && s.hasFile && !!s.fileUrl);
    const url = resolveVideoUrl(stream?.fileUrl || null);
    if (!url) return;
    const exam = exams.find(e => e.id === session.examId)?.title || session.examId;
    const student = students.find(s => s.id === session.studentId)?.fullName || session.studentId;
    setStreamRefreshNonce(0);
    setVideoError(null);
    setActiveStream({
      label: `${streamType.toUpperCase()} - ${student} - ${exam}`,
      url,
      live: session.status === 'RECORDING' || session.status === 'INIT',
      startedAt: session.startedAt,
      studentLabel: student,
      examLabel: exam,
    });
    void loadSessionViolations(session);
  };

  const openEvidence = async (session: RecordingSessionRecord) => {
    setEvidenceSession(session);
    setEvidenceData(null);
    setEvidenceError(null);
    try {
      const res = await apiGet<{ clips: EvidenceClip[]; snapshots: EvidenceSnapshot[] }>(`recordings.php?mode=evidence&recordingId=${session.id}`);
      if (!mountedRef.current) return;
      setEvidenceData({ clips: res?.clips || [], snapshots: res?.snapshots || [] });
    } catch (e) {
      console.error('Failed to load evidence:', e);
      if (mountedRef.current) setEvidenceError('Could not load the evidence for this session.');
    }
  };

  const seekToViolation = (v: RecordingViolation) => {
    if (!activeStream || !videoRef.current) return;
    const offset = Math.max(0, (v.timestamp - activeStream.startedAt) / 1000);
    try {
      videoRef.current.currentTime = offset;
      void videoRef.current.play().catch(() => {});
    } catch {
      // ignore seek failures on non-seekable streams
    }
  };

  const closeStream = () => {
    violationsReqRef.current += 1; // discard any timeline request still in flight
    setActiveStream(null);
    setVideoError(null);
    setSessionViolations([]);
    setViolationsLoading(false);
  };

  // Escape closes the player.
  useEffect(() => {
    if (!activeStream) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') closeStream(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // closeStream only touches refs and state setters, so the latest render's copy is equivalent.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeStream]);

  // Escape closes the evidence panel too — but not while a clip or snapshot opened from it is on
  // top (those close themselves on Escape; the panel stays open behind them).
  useEffect(() => {
    if (!evidenceSession || clipView || snapshotView) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setEvidenceSession(null); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [evidenceSession, clipView, snapshotView]);

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between gap-4 flex-wrap">
        <div>
          <h2 className="lsc-title flex items-center gap-2">
            <Film size={20} className="text-[var(--lsc-primary)]" /> Recordings
          </h2>
          <p className="lsc-subtitle mt-1">Exam-wise and student-wise full recordings and evidence clips (incident clips + snapshot timeline).</p>
        </div>
      </div>

      <div className="lsc-panel p-4">
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-5 gap-3">
          <div className="relative xl:col-span-2">
            <Search className="absolute left-3 top-2.5 text-slate-400" size={16} />
            <input
              type="text"
              placeholder="Search exam, student, or IDs..."
              aria-label="Search recordings"
              className="pl-9 pr-4 py-2 border border-slate-200 rounded-lg outline-none w-full text-sm bg-white"
              value={search}
              onChange={e => setSearch(e.target.value)}
            />
          </div>
          <select
            className="px-3 py-2 border border-slate-200 rounded-lg text-sm bg-white outline-none"
            value={selectedExamId}
            onChange={e => setSelectedExamId(e.target.value)}
            aria-label="Filter by exam"
          >
            <option value="ALL">All Exams</option>
            {examOptions.map(opt => (
              <option key={opt.id} value={opt.id}>{opt.label}</option>
            ))}
          </select>
          <select
            className="px-3 py-2 border border-slate-200 rounded-lg text-sm bg-white outline-none"
            value={selectedStudentId}
            onChange={e => setSelectedStudentId(e.target.value)}
            aria-label="Filter by student"
          >
            <option value="ALL">All Students</option>
            {studentOptions.map(opt => (
              <option key={opt.id} value={opt.id}>{opt.label}</option>
            ))}
          </select>
          <select
            className="px-3 py-2 border border-slate-200 rounded-lg text-sm bg-white outline-none"
            value={selectedStatus}
            onChange={e => setSelectedStatus(e.target.value as typeof selectedStatus)}
            aria-label="Filter by status"
          >
            <option value="ALL">All Status</option>
            <option value="INIT">INIT</option>
            <option value="RECORDING">RECORDING</option>
            <option value="COMPLETED">COMPLETED</option>
            <option value="FAILED">FAILED</option>
          </select>
          <select
            className="px-3 py-2 border border-slate-200 rounded-lg text-sm bg-white outline-none"
            value={selectedStreamType}
            onChange={e => setSelectedStreamType(e.target.value as typeof selectedStreamType)}
            aria-label="Filter by stream type"
          >
            <option value="ALL">All Streams</option>
            <option value="camera">Camera</option>
            <option value="screen">Screen</option>
            <option value="combined">Combined</option>
            <option value="clips">Evidence clips</option>
          </select>
        </div>
        <div className="mt-3 flex items-center justify-between">
          <div className="text-xs text-slate-500">
            Showing {filtered.length} of {dataSessions.length} sessions
          </div>
          <button
            type="button"
            onClick={() => {
              setSearch('');
              setSelectedExamId('ALL');
              setSelectedStudentId('ALL');
              setSelectedStatus('ALL');
              setSelectedStreamType('ALL');
            }}
            disabled={!hasActiveFilters}
            className="text-xs px-3 py-1.5 rounded-lg border border-slate-200 text-slate-600 hover:bg-slate-50 disabled:opacity-50"
          >
            Clear Filters
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
        <Stat title="Camera Recordings" value={summary.cameraCount} icon={<Camera size={16} className="text-teal-600" />} />
        <Stat title="Screen Recordings" value={summary.screenCount} icon={<Monitor size={16} className="text-orange-600" />} />
        <Stat title="Combined Recordings" value={summary.combinedCount} icon={<Layers size={16} className="text-[var(--lsc-primary)]" />} />
        <Stat title="Total Streams" value={summary.totalCount} icon={<Film size={16} className="text-slate-700" />} />
      </div>

      {notice && <NoticeBar notice={notice} onClose={() => setNotice(null)} />}
      {listError && sessions.length > 0 && (
        <LoadErrorBanner text={`Couldn't refresh recordings — showing the last loaded list. ${listError}`} onRetry={() => { void load(); }} />
      )}

      <div className="lsc-panel overflow-hidden">
        <div className="p-4 lsc-panel-header">
          <h3 className="font-semibold text-slate-800">Recording Sessions</h3>
        </div>
        <div className="overflow-x-auto lsc-table-wrap">
          <table className="w-full text-sm">
            <thead className="bg-slate-50 text-slate-500">
              <tr>
                <th className="text-left px-4 py-3">Exam</th>
                <th className="text-left px-4 py-3">Student</th>
                <th className="text-left px-4 py-3">Started</th>
                <th className="text-left px-4 py-3">Duration</th>
                <th className="text-left px-4 py-3">Status</th>
                <th className="text-left px-4 py-3">Streams</th>
                <th className="text-left px-4 py-3">Recheck</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {paging.pageItems.map(session => {
                const exam = exams.find(e => e.id === session.examId);
                const student = students.find(s => s.id === session.studentId);
                const cam = session.streams.find(s => s.streamType === 'camera');
                const scr = session.streams.find(s => s.streamType === 'screen');
                const cmb = session.streams.find(s => s.streamType === 'combined');
                return (
                  <tr key={session.id} className="hover:bg-slate-50/60">
                    <td className="px-4 py-3">
                      <div className="font-medium text-slate-900">{exam?.title || session.examId}</div>
                      <div className="text-xs text-slate-400">{session.examId}</div>
                    </td>
                    <td className="px-4 py-3">
                      <div className="font-medium text-slate-900">{student?.fullName || session.studentId}</div>
                      <div className="text-xs text-slate-400">{session.studentId}</div>
                    </td>
                    <td className="px-4 py-3">{new Date(session.startedAt).toLocaleString()}</td>
                    <td className="px-4 py-3">{session.durationSec != null ? formatOffset(session.durationSec) : '—'}</td>
                    <td className="px-4 py-3">
                      <span className={`text-xs px-2 py-1 rounded-full border ${
                        session.status === 'COMPLETED'
                          ? 'bg-teal-100 text-teal-700 border-teal-200'
                          : session.status === 'FAILED'
                            ? 'bg-rose-100 text-rose-700 border-rose-200'
                            : 'bg-amber-100 text-amber-700 border-amber-200'
                      }`}>
                        {session.status}
                      </span>
                    </td>
                    <td className="px-4 py-3">
                      {session.captureMode === 'CLIPS' ? (
                        <div className="flex flex-wrap gap-2 items-center">
                          <span className="text-[10px] px-1.5 py-0.5 rounded-full border border-blue-200 bg-blue-50 text-blue-700 font-semibold">EVIDENCE CLIPS</span>
                          <StreamButton
                            label={`Clips (${session.clipCount ?? 0}) · Snapshots (${session.snapshotCount ?? 0})`}
                            disabled={(session.clipCount ?? 0) === 0 && (session.snapshotCount ?? 0) === 0}
                            onClick={() => { void openEvidence(session); }}
                          />
                        </div>
                      ) : (
                        <div className="flex flex-wrap gap-2">
                          {/* Full recordings since evidence clips keep only the combined stream; older
                              ones also have separate camera and screen files. */}
                          {cam?.hasFile && (
                            <StreamButton label={`Camera (${formatStreamSize(cam?.sizeBytes)})`} disabled={false} onClick={() => openStream(session, 'camera')} />
                          )}
                          {scr?.hasFile && (
                            <StreamButton label={`Screen (${formatStreamSize(scr?.sizeBytes)})`} disabled={false} onClick={() => openStream(session, 'screen')} />
                          )}
                          <StreamButton
                            label={`Combined (${formatStreamSize(cmb?.sizeBytes)})`}
                            disabled={!cmb?.hasFile}
                            onClick={() => openStream(session, 'combined')}
                          />
                        </div>
                      )}
                      {/* Explain camera-only sessions so a missing screen recording doesn't read as
                          "broken": on phones/tablets screen capture isn't available, and on desktop the
                          candidate may have declined the screen-share prompt. */}
                      {session.captureMode !== 'CLIPS' && cam?.hasFile && !scr?.hasFile && !cmb?.hasFile && (
                        <div className="text-[11px] text-slate-400 mt-1.5">
                          Camera only — screen not captured (mobile device or screen-share declined)
                        </div>
                      )}
                      {session.captureNote && (
                        <div className="text-[11px] text-amber-700 mt-1.5 flex items-start gap-1 max-w-[320px]">
                          <AlertTriangle size={12} className="shrink-0 mt-px" /> {session.captureNote}
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      {(() => {
                        const starting = !!recheckStarting[session.id];
                        const inFlight = starting || session.recheckStatus === 'PENDING' || session.recheckStatus === 'RUNNING';
                        // Evidence-clip sessions have no continuous camera video to re-analyse.
                        if (session.captureMode === 'CLIPS') {
                          return (
                            <span className="text-[11px] text-slate-400 max-w-[180px] inline-block" title="AI recheck re-analyses a continuous recording. This attempt was recorded as evidence clips — review its clips and snapshots instead.">
                              Not available — evidence-clip session
                            </span>
                          );
                        }
                        if (inFlight) {
                          return (
                            <span className="inline-flex items-center gap-1.5 text-xs text-slate-500">
                              <Loader2 size={13} className="animate-spin" /> {session.recheckStatus === 'RUNNING' ? 'Rechecking…' : 'Starting…'}
                            </span>
                          );
                        }
                        // Why Recheck can't run, shown as text under the button too (a tooltip on a
                        // disabled button is easy to miss and doesn't appear in every browser).
                        const recheckBlockedReason = !canRecheck
                          ? 'Only admins can start a recheck'
                          : !session.sessionId
                            ? 'No linked exam session'
                            : !(cam?.hasFile || cmb?.hasFile)
                              ? 'No camera video in this recording'
                              : '';
                        return (
                          <div className="flex flex-col gap-1 items-start">
                            <button
                              onClick={() => handleRecheck(session.id)}
                              disabled={!!recheckBlockedReason}
                              aria-describedby={recheckBlockedReason ? `recheck-reason-${session.id}` : undefined}
                              title={recheckBlockedReason || 'Re-analyze this recording against the live AI detector and log any violations it finds'}
                              className="px-2.5 py-1.5 rounded-lg border border-slate-200 text-xs text-slate-600 hover:bg-slate-50 disabled:opacity-40 disabled:hover:bg-transparent inline-flex items-center gap-1.5"
                            >
                              <ScanSearch size={13} /> Recheck
                            </button>
                            {recheckBlockedReason && (
                              <span id={`recheck-reason-${session.id}`} className="text-[11px] text-slate-500 max-w-[180px]">{recheckBlockedReason}</span>
                            )}
                            {session.recheckStatus === 'DONE' && (
                              <span className="text-[11px] text-emerald-600">
                                {(session.recheckFoundCount ?? 0) > 0
                                  ? `Found ${session.recheckFoundCount} new`
                                  : 'No new violations'}
                              </span>
                            )}
                            {session.recheckStatus === 'FAILED' && (
                              <span className="text-[11px] text-rose-600 max-w-[160px] truncate" title={session.recheckError || ''}>
                                Failed: {session.recheckError || 'unknown error'}
                              </span>
                            )}
                          </div>
                        );
                      })()}
                    </td>
                  </tr>
                );
              })}
              {filtered.length === 0 && (
                <tr>
                  <td className="px-4 py-8 text-center text-slate-400" colSpan={7}>
                    {listError && sessions.length === 0 ? (
                      <LoadErrorState what="recordings" detail={listError} onRetry={() => { void load(); }} className="py-2" />
                    ) : !listLoaded ? (
                      <LoadingState label="Loading recordings…" className="py-2" />
                    ) : sessions.length > 0 ? 'No recordings match the current filters.' : 'No recordings yet.'}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        <Pagination state={paging} label="sessions" />
      </div>

      {activeStream && (
        <div className="fixed inset-0 z-[220] bg-slate-900/60 flex items-center justify-center p-4">
          <div
            className="bg-white w-full max-w-6xl rounded-xl overflow-hidden shadow-2xl flex flex-col max-h-[92vh]"
            role="dialog"
            aria-modal="true"
            aria-label={activeStream.label}
          >
            <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between gap-3 flex-wrap">
              <h4 className="font-semibold text-slate-900 flex-1 min-w-0 truncate">{activeStream.label}</h4>
              <div className="flex items-center gap-2 shrink-0">
                {activeStream.live && (
                  <>
                    <span className="flex items-center gap-1.5 text-xs font-semibold text-rose-600">
                      <span className="w-2 h-2 rounded-full bg-rose-500 animate-pulse" />
                      Still recording
                    </span>
                    <button
                      onClick={() => { setVideoError(null); setStreamRefreshNonce(n => n + 1); }}
                      title="Re-read the file from disk to pick up everything captured since you opened it"
                      className="flex items-center gap-1 text-xs px-3 py-1.5 rounded-lg border border-slate-200 text-slate-700 hover:bg-slate-50"
                    >
                      <RefreshCw size={13} /> Reload
                    </button>
                  </>
                )}
                <a
                  href={`${activeStream.url}${activeStream.url.includes('?') ? '&' : '?'}dl=1`}
                  download
                  className="flex items-center gap-1 text-xs px-3 py-1.5 rounded-lg border border-slate-200 text-slate-700 hover:bg-slate-50"
                >
                  <Download size={13} /> Download
                </a>
                <button
                  onClick={closeStream}
                  className="text-sm text-slate-500 hover:text-slate-800 px-2"
                  title="Close (Esc)"
                >
                  Close
                </button>
              </div>
            </div>
            <div className="flex flex-col lg:flex-row min-h-0 flex-1">
              <div className="lg:flex-1 bg-black relative flex items-center min-h-0">
                {videoError ? (
                  <div className="w-full flex flex-col items-center justify-center text-white py-16 gap-3">
                    <p className="text-sm text-slate-300">Video could not be played in browser.</p>
                    <a
                      href={`${activeStream.url}${activeStream.url.includes('?') ? '&' : '?'}dl=1`}
                      download
                      className="flex items-center gap-1 text-xs px-4 py-2 rounded-lg bg-white/10 hover:bg-white/20 text-white border border-white/20"
                    >
                      <Download size={13} /> Download to play in VLC
                    </a>
                  </div>
                ) : (
                  <video
                    key={`${activeStream.url}-${streamRefreshNonce}`}
                    ref={videoRef}
                    src={`${activeStream.url}${activeStream.url.includes('?') ? '&' : '?'}_t=${streamRefreshNonce}`}
                    controls
                    // "metadata", not "auto": an in-progress recording is a 70MB+ growing file and
                    // eagerly buffering all of it just delays the first frame.
                    preload="metadata"
                    className="w-full h-auto max-h-[75vh]"
                    onCanPlay={() => { videoRef.current?.play().catch(() => {}); }}
                    onError={() => setVideoError('playback-failed')}
                  />
                )}
              </div>
              <div className="lg:w-80 shrink-0 border-t lg:border-t-0 lg:border-l border-slate-200 flex flex-col min-h-0">
                <div className="px-4 py-3 border-b border-slate-200 flex items-center gap-2">
                  {timeline.length > 0
                    ? <ShieldAlert size={16} className="text-rose-500" />
                    : <ShieldCheck size={16} className="text-teal-600" />}
                  <span className="text-sm font-semibold text-slate-800">
                    Proctoring Timeline
                  </span>
                  {/* Count real INCIDENTS. The raw event count is shown alongside only when the two
                      differ, so a single sustained problem no longer reads as a hundred offences. */}
                  <span className="ml-auto text-xs px-2 py-0.5 rounded-full bg-slate-100 text-slate-600">
                    {timeline.length}
                    {sessionViolations.length > timeline.length && (
                      <span className="text-slate-400"> / {sessionViolations.length} events</span>
                    )}
                  </span>
                </div>
                <div className="overflow-y-auto flex-1 min-h-[160px] max-h-[70vh] divide-y divide-slate-100">
                  {violationsLoading ? (
                    <div className="p-4 text-xs text-slate-400">Loading proctoring events…</div>
                  ) : timeline.length === 0 ? (
                    <div className="p-4 text-xs text-slate-500">
                      No proctoring violations were recorded for this session.
                    </div>
                  ) : (
                    timeline.map(ep => {
                      const sev = violationSeverity(ep.first);
                      const offset = (ep.startTs - activeStream.startedAt) / 1000;
                      const spanMs = ep.durationMs;
                      // A run of repeats is ONE incident that lasted a while — say so, instead of
                      // listing it a hundred times.
                      const sustained = isSustained(ep);
                      const label = violationDisplayLabel(ep.type, ep.first.metadata);
                      const counting = countingLabel(ep.counted, ep.warning, ep.reviewReason);
                      const ref = typeof ep.snapshot === 'string' ? ep.snapshot : '';
                      const image = ref.startsWith('id:') ? timelineEvidence[ref.slice(3)] : (ref.startsWith('data:image/') ? ref : null);
                      const firstText = ep.first.description || '';
                      const lastText = ep.last.description || '';
                      return (
                        <div
                          key={ep.key}
                          role="button"
                          tabIndex={0}
                          onClick={() => seekToViolation(ep.first)}
                          onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); seekToViolation(ep.first); } }}
                          className="w-full text-left px-4 py-3 hover:bg-slate-50 transition-colors flex gap-3 cursor-pointer"
                        >
                          {image ? (
                            <button
                              type="button"
                              onClick={e => {
                                e.stopPropagation();
                                setEvidenceView({
                                  src: image,
                                  title: label,
                                  at: ep.startTs,
                                  durationMs: ep.durationMs,
                                  count: ep.count,
                                  candidate: activeStream.studentLabel,
                                  exam: activeStream.examLabel,
                                  description: [firstText, lastText !== firstText ? lastText : ''].filter(Boolean).join(' '),
                                  counting,
                                  severity: sev,
                                });
                              }}
                              className="w-32 shrink-0 rounded border border-slate-200 overflow-hidden bg-slate-900 hover:ring-2 hover:ring-blue-300"
                              title="Enlarge evidence"
                            >
                              <img src={image} alt={`Evidence: ${label}`} className="w-full h-auto block" />
                            </button>
                          ) : (
                            <div className={`w-32 h-12 rounded border border-slate-200 bg-slate-100 shrink-0 ${ref && image === undefined ? 'animate-pulse' : ''}`} />
                          )}
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2">
                              <span className={`text-[10px] px-1.5 py-0.5 rounded-full border ${severityChip[sev]}`}>
                                {sev.toUpperCase()}
                              </span>
                              <span className="text-xs font-medium text-slate-800 truncate" title={label}>
                                {label}
                              </span>
                              {sustained && (
                                <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-slate-100 text-slate-600 border border-slate-200 shrink-0">
                                  {formatEpisodeDuration(spanMs)}
                                </span>
                              )}
                              <span className="ml-auto text-[11px] font-mono text-[var(--lsc-primary)] shrink-0">
                                {formatOffset(offset)}
                              </span>
                            </div>
                            <p className="text-[11px] text-slate-500 mt-0.5 line-clamp-2">{firstText || ep.description}</p>
                            {lastText && lastText !== firstText && (
                              <p className="text-[11px] text-slate-500 line-clamp-1">{lastText}</p>
                            )}
                            {sustained && (
                              <p className="text-[10px] text-slate-400 mt-0.5">
                                Lasted {formatEpisodeDuration(spanMs)} — {ep.count} detection{ep.count === 1 ? '' : 's'}
                              </p>
                            )}
                            {counting && (
                              <p className={`text-[10px] mt-0.5 font-semibold ${ep.counted ? 'text-rose-600' : 'text-slate-400'}`}>{counting}</p>
                            )}
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            </div>
            {activeStream.live && (
              <div className="px-4 py-2 bg-amber-50 border-t border-amber-100 text-xs text-amber-700">
                Live recording still in progress — press <strong>Reload</strong> to pull everything captured since you opened this.
              </div>
            )}
          </div>
        </div>
      )}
      <EvidenceLightbox evidence={evidenceView} onClose={() => setEvidenceView(null)} />
      {evidenceSession && (() => {
        const examTitle = exams.find(e => e.id === evidenceSession.examId)?.title || evidenceSession.examId;
        const studentRec = students.find(st => st.id === evidenceSession.studentId);
        const candidate = studentRec ? `${studentRec.fullName} (${studentRec.registrationId})` : evidenceSession.studentId;
        const closePanel = () => { if (!clipView && !snapshotView) setEvidenceSession(null); };
        return (
          <div className="fixed inset-0 z-[220] bg-slate-900/60 flex items-center justify-center p-4" onClick={closePanel}>
            <div
              className="bg-white w-full max-w-6xl rounded-xl overflow-hidden shadow-2xl flex flex-col max-h-[92vh]"
              role="dialog"
              aria-modal="true"
              aria-label={`Evidence: ${candidate}`}
              onClick={e => e.stopPropagation()}
            >
              <div className="px-4 py-3 border-b border-slate-200 flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <h4 className="font-semibold text-slate-900 truncate">Evidence — {candidate} · {examTitle}</h4>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Evidence-clip session started {new Date(evidenceSession.startedAt).toLocaleString()}: video is kept only around incidents, plus a camera + screen snapshot every minute.
                  </p>
                  {evidenceSession.captureNote && (
                    <p className="text-xs text-amber-700 mt-1 flex items-start gap-1"><AlertTriangle size={12} className="shrink-0 mt-px" /> {evidenceSession.captureNote}</p>
                  )}
                </div>
                <button type="button" onClick={() => setEvidenceSession(null)} className="p-2 rounded-lg text-slate-500 hover:bg-slate-100" aria-label="Close" title="Close">
                  <X size={18} />
                </button>
              </div>
              <div className="flex-1 overflow-y-auto p-4 space-y-5 bg-slate-50">
                {evidenceError && <p className="text-sm text-rose-700">{evidenceError}</p>}
                {!evidenceData && !evidenceError && <p className="text-sm text-slate-400">Loading evidence…</p>}
                {evidenceData && (
                  <>
                    <section>
                      <h5 className="text-sm font-semibold text-slate-800 flex items-center gap-2 mb-2">
                        <Clapperboard size={15} className="text-[var(--lsc-primary)]" /> Incident clips ({evidenceData.clips.length})
                      </h5>
                      {evidenceData.clips.length === 0 ? (
                        <p className="text-xs text-slate-500">No incident produced a clip in this session.</p>
                      ) : (
                        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                          {evidenceData.clips.map(clip => {
                            const offset = clip.eventAt != null ? (clip.eventAt - evidenceSession.startedAt) / 1000 : null;
                            const seconds = clip.startedAt != null && clip.endedAt != null ? Math.round((clip.endedAt - clip.startedAt) / 1000) : null;
                            return (
                              <button
                                key={clip.id}
                                type="button"
                                onClick={() => setClipView(clip)}
                                className={`text-left rounded-lg border bg-white p-3 hover:ring-2 hover:ring-blue-200 ${clip.countsTowardLimit ? 'border-rose-200' : 'border-slate-200'}`}
                              >
                                <div className="flex items-center gap-2">
                                  <Film size={14} className="text-[var(--lsc-primary)] shrink-0" />
                                  <span className="text-sm font-medium text-slate-900 truncate">{clipLabel(clip)}</span>
                                  {offset != null && <span className="ml-auto text-[11px] font-mono text-[var(--lsc-primary)] shrink-0">{formatOffset(offset)}</span>}
                                </div>
                                <div className="mt-1 text-[11px] text-slate-500">
                                  {clip.eventAt != null ? new Date(clip.eventAt).toLocaleTimeString() : '—'}
                                  {seconds != null ? ` · ${seconds}s clip` : ''} · {formatStreamSize(clip.sizeBytes)}
                                  {clip.incidentIds.length > 1 ? ` · ${clip.incidentIds.length} incidents` : ''}
                                </div>
                                <div className={`mt-1 text-[10px] font-semibold ${clip.countsTowardLimit ? 'text-rose-600' : 'text-slate-400'}`}>
                                  {clip.countsTowardLimit ? 'Counted toward a limit' : 'For review only — not counted'}
                                </div>
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </section>
                    <section>
                      <h5 className="text-sm font-semibold text-slate-800 flex items-center gap-2 mb-2">
                        <Images size={15} className="text-[var(--lsc-primary)]" /> Snapshot timeline ({evidenceData.snapshots.length})
                      </h5>
                      {evidenceData.snapshots.length === 0 ? (
                        <p className="text-xs text-slate-500">No timeline snapshots were stored for this session.</p>
                      ) : (
                        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2">
                          {evidenceData.snapshots.map(snap => (
                            <button
                              key={snap.id}
                              type="button"
                              onClick={() => setSnapshotView({
                                src: snap.url,
                                title: 'Timeline snapshot',
                                at: snap.capturedAt,
                                candidate,
                                exam: examTitle,
                                description: `${formatOffset((snap.capturedAt - evidenceSession.startedAt) / 1000)} into the attempt.`,
                              })}
                              className="rounded-lg overflow-hidden border border-slate-200 bg-slate-900 hover:ring-2 hover:ring-blue-300 text-left"
                              title="Click to enlarge"
                            >
                              <img src={snap.url} alt={`Snapshot at ${new Date(snap.capturedAt).toLocaleTimeString()}`} loading="lazy" className="w-full h-auto block aspect-[8/3] object-cover" />
                              <span className="block px-2 py-1 text-[10px] text-slate-200 bg-slate-800">
                                {new Date(snap.capturedAt).toLocaleTimeString()} · {formatOffset((snap.capturedAt - evidenceSession.startedAt) / 1000)}
                              </span>
                            </button>
                          ))}
                        </div>
                      )}
                    </section>
                  </>
                )}
              </div>
            </div>
          </div>
        );
      })()}
      <EvidenceClipPlayer
        clip={clipView}
        candidate={evidenceSession ? (students.find(st => st.id === evidenceSession.studentId)?.fullName || evidenceSession.studentId) : undefined}
        exam={evidenceSession ? (exams.find(e => e.id === evidenceSession.examId)?.title || evidenceSession.examId) : undefined}
        onClose={() => setClipView(null)}
      />
      <EvidenceLightbox evidence={snapshotView} onClose={() => setSnapshotView(null)} />
    </div>
  );
};

const Stat = ({ title, value, icon }: { title: string; value: number; icon: React.ReactNode }) => (
  <div className="lsc-panel p-4">
    <div className="flex items-center justify-between">
      <div>
        <p className="text-xs uppercase tracking-widest text-slate-400">{title}</p>
        <div className="text-2xl font-semibold text-slate-900">{value}</div>
      </div>
      <div className="h-9 w-9 rounded-full bg-slate-100 flex items-center justify-center">{icon}</div>
    </div>
  </div>
);

const StreamButton = ({ label, disabled, onClick }: { label: string; disabled: boolean; onClick: () => void }) => (
  <button
    onClick={onClick}
    disabled={disabled}
    className="text-xs px-2.5 py-1.5 rounded-lg border border-slate-200 text-slate-700 hover:bg-slate-50 disabled:opacity-40"
  >
    {label}
  </button>
);
