import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle, ArrowDown, ArrowUp, ArrowUpDown, Award, Ban, BarChart3, CheckCircle2, ChevronDown, ChevronLeft, ChevronRight,
  ClipboardList, Download, FileText, GraduationCap, Info, Pencil, Printer, RefreshCw, Search, ShieldAlert, TrendingUp, Trophy,
  UserX, Users, X, XCircle,
} from 'lucide-react';
import { apiGet, apiPost, getApiErrorMessage } from '../../services/api';
import { Pagination, usePagination } from './Pagination';
import { Exam, ExamResultRecord, QuestionType, ResultAnswer, ResultAuditLog, Student, UserRole, isManualGraded } from '../../types';
import { formatResultAnswer } from '../../services/answerFormat';
import { formatScheduleShort, resolveExamTimezone, timezoneName } from '../../services/timezone';
import {
  FeedbackRow, OUTCOME_LABEL, Outcome, OverallReport, QuestionAnalyticsRow, ReportData, ReportViolation,
  answerSheetCsvRows, attemptText, buildAnswerSheetHtml, buildDossierSection, buildExamReportHtml, buildOverallReportHtml,
  buildRosterReportHtml, buildStudentExamPdf, downloadCsv, examRoster, feedbackInRange, fetchIncidents, fileStamp, isFinalAttempt,
  loadSnapshots, notAttemptedCsvRows, openReportWindow, outcomeOf, percentText, resultPercent, rosterCsvRows,
  questionTypeLabel, rosterRows, safeFileName, scoreText, summarizeResults, timeTakenText, violationLabel, wrapPrintDocument,
} from '../../services/resultReports';
import { downloadXlsx } from '../../services/xlsxExport';
import { attendanceRows, attendanceSheet, examWorkbookSheets, resultsSheet } from '../../services/resultSheets';

interface ResultsProps {
  exams: Exam[];
  students: Student[];
  /** Signed-in staff role. Falls back to the stored admin session when the caller doesn't pass it. */
  role?: UserRole;
}

type TabId = 'results' | 'notAttempted' | 'analytics' | 'report';
type OutcomeFilter = 'ALL' | Outcome;
type SortKey = 'student' | 'exam' | 'result' | 'score' | 'violations' | 'started' | 'time';
type AnswerFilter = 'ALL' | 'INCORRECT' | 'UNANSWERED' | 'PENDING';
type BusyKey = 'dossier' | 'batch' | 'roster' | 'examReport' | 'zip';

// Stable empty list for the not-attempted roster when no exam is selected — a fresh `[]` each render
// would make the paging hook recompute its slice on every pass.
const EMPTY_ROSTER: never[] = [];

const NO_SHOW_REASON = 'No-show — never opened the exam';

// Same source App.tsx uses for the signed-in staff member; only consulted when no `role` prop is passed.
const getStoredAuth = (): { role: string; name: string } => {
  if (typeof window === 'undefined') return { role: UserRole.ADMIN, name: '' };
  try {
    const parsed = JSON.parse(localStorage.getItem('pg_admin_auth') || 'null');
    return {
      role: String(parsed?.role || UserRole.ADMIN).trim().toUpperCase(),
      name: String(parsed?.fullName || parsed?.email || '').trim(),
    };
  } catch {
    return { role: UserRole.ADMIN, name: '' };
  }
};

// The super-admin's globally selected company (the top-bar switcher writes it; services/api.ts sends
// it as X-Company-Id). This screen stays mounted across a switch, so its data must reload when this
// changes — otherwise the previous company's attempts keep showing under the new company's exams.
const getActiveCompanyScope = (): string => {
  if (typeof window === 'undefined') return '';
  try {
    return localStorage.getItem('pg_admin_active_company') || '';
  } catch {
    return '';
  }
};

/** "13 Jul 2026, 3:30 pm" in the exam's timezone — the compact form the table uses. */
const shortWhen = (epoch: number, tz: string): string => {
  if (!epoch) return '—';
  return new Date(epoch).toLocaleString('en-GB', {
    day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true, timeZone: tz,
  });
};

const OUTCOME_ORDER: Record<Outcome, number> = { PASS: 0, PENDING: 1, FAIL: 2, TERMINATED: 3 };

const isUnanswered = (a: ResultAnswer): boolean =>
  (a.answerOptionIndex === null || a.answerOptionIndex === undefined)
  && (a.answerText === null || a.answerText === undefined || a.answerText === '')
  && (a.answerJson === null || a.answerJson === undefined
    || (Array.isArray(a.answerJson) && a.answerJson.length === 0)
    || (typeof a.answerJson === 'object' && !Array.isArray(a.answerJson) && Object.keys(a.answerJson).length === 0));

const needsGrading = (a: ResultAnswer): boolean =>
  isManualGraded(a.questionType) && (a.awardedMarks === null || a.awardedMarks === undefined);

export const Results: React.FC<ResultsProps> = ({ exams, students, role }) => {
  // Regrading and certificate issuance are ADMIN / SUPER_ADMIN actions (the API rejects anyone else);
  // a read-only VIEWER must not be offered them.
  const storedAuth = useMemo(getStoredAuth, []);
  const effectiveRole = role ?? storedAuth.role;
  const canManageResults = effectiveRole === UserRole.ADMIN || effectiveRole === UserRole.SUPER_ADMIN;
  const companyScope = getActiveCompanyScope();

  const [results, setResults] = useState<ExamResultRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [selectedExamId, setSelectedExamId] = useState<string>('ALL');
  const [selectedStudentId, setSelectedStudentId] = useState<string>('ALL');
  const [search, setSearch] = useState('');
  const [outcomeFilter, setOutcomeFilter] = useState<OutcomeFilter>('ALL');
  const [showEarlier, setShowEarlier] = useState(false);
  const [sort, setSort] = useState<{ key: SortKey; dir: 'asc' | 'desc' }>({ key: 'started', dir: 'desc' });
  const [activeTab, setActiveTab] = useState<TabId>('results');
  const [selectedSessionId, setSelectedSessionId] = useState<number | null>(null);
  const [answerFilter, setAnswerFilter] = useState<AnswerFilter>('ALL');

  const [saving, setSaving] = useState(false);
  const [editMode, setEditMode] = useState(false);
  const [draftMarks, setDraftMarks] = useState<Record<string, string>>({});
  const [graderName, setGraderName] = useState(storedAuth.name || 'Admin');
  const [gradeNote, setGradeNote] = useState('');
  const [auditLogs, setAuditLogs] = useState<ResultAuditLog[]>([]);
  const [auditLoading, setAuditLoading] = useState(false);

  const [analytics, setAnalytics] = useState<QuestionAnalyticsRow[]>([]);
  const [analyticsLoading, setAnalyticsLoading] = useState(false);
  // A failed analytics load is shown as such (with Retry) instead of "No analytics yet".
  const [analyticsError, setAnalyticsError] = useState('');
  const [analyticsReloadNonce, setAnalyticsReloadNonce] = useState(0);
  const [attemptReasons, setAttemptReasons] = useState<Record<string, { reason: string; lastActivity: number | null }>>({});
  const [report, setReport] = useState<OverallReport | null>(null);
  const [reportLoading, setReportLoading] = useState(false);
  const [reportFromDate, setReportFromDate] = useState('');
  const [reportToDate, setReportToDate] = useState('');
  const [feedback, setFeedback] = useState<FeedbackRow[]>([]);

  const [busy, setBusy] = useState<BusyKey | null>(null);
  const [zipProgress, setZipProgress] = useState('');
  const [certBusy, setCertBusy] = useState(false);
  const [certStatus, setCertStatus] = useState<Record<number, string>>({});
  const [reportsMenuOpen, setReportsMenuOpen] = useState(false);
  const reportsMenuRef = useRef<HTMLDivElement>(null);
  // In-app messages and questions for this screen (no browser alert / confirm).
  const [notice, setNotice] = useState<{ tone: 'error' | 'success' | 'info'; text: string } | null>(null);
  const [confirmAsk, setConfirmAsk] = useState<{ title: string; text: string; action: string; onYes: () => void } | null>(null);

  // Only the newest request may write state: a slow response for a previous company (or a previous
  // report date range) must not land on top of the current one.
  const resultsRequestRef = useRef(0);
  const reportRequestRef = useRef(0);

  const examById = useMemo(() => new Map(exams.map(e => [e.id, e])), [exams]);
  const studentById = useMemo(() => new Map(students.map(s => [s.id, s])), [students]);
  const tzOf = (examId: string): string => resolveExamTimezone(examById.get(examId)?.timezone);
  const studentName = (id: string): string => studentById.get(id)?.fullName || id;
  const examTitle = (id: string): string => examById.get(id)?.title || id;

  // Organisation printed on reports: the students' own company when they all share one.
  const orgName = useMemo(() => {
    const names = new Set(students.map(s => (s.company || '').trim()).filter(Boolean));
    return names.size === 1 ? Array.from(names)[0] : undefined;
  }, [students]);
  const reportData: ReportData = useMemo(() => ({ exams, students, results, orgName }), [exams, students, results, orgName]);

  const loadResults = async () => {
    const requestId = ++resultsRequestRef.current;
    setLoading(true);
    setLoadError('');
    try {
      const data = await apiGet<{ results: ExamResultRecord[] }>('results.php');
      if (requestId !== resultsRequestRef.current) return;
      if (data?.results) {
        setResults(data.results);
      }
    } catch (e) {
      if (requestId !== resultsRequestRef.current) return;
      setLoadError(getApiErrorMessage(e, 'Failed to load results.'));
      console.error('Failed to load results:', e);
    } finally {
      if (requestId === resultsRequestRef.current) setLoading(false);
    }
  };

  // Reload whenever the super admin switches company (the screen is not remounted by the switch).
  // Filters pointing at the previous company's exam/student/attempt are cleared with it.
  const lastCompanyScopeRef = useRef(companyScope);
  useEffect(() => {
    if (lastCompanyScopeRef.current !== companyScope) {
      lastCompanyScopeRef.current = companyScope;
      setResults([]);
      setSelectedExamId('ALL');
      setSelectedStudentId('ALL');
      setSelectedSessionId(null);
    }
    loadResults();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [companyScope]);

  const loadOverallReport = async (fromDate = reportFromDate, toDate = reportToDate) => {
    const requestId = ++reportRequestRef.current;
    setReportLoading(true);
    try {
      const params = new URLSearchParams();
      if (fromDate) params.set('from', fromDate);
      if (toDate) params.set('to', toDate);
      const query = params.toString();
      const data = await apiGet<OverallReport>(`reports.php${query ? `?${query}` : ''}`);
      if (requestId !== reportRequestRef.current) return;
      setReport(data || null);
    } catch (e) {
      if (requestId !== reportRequestRef.current) return;
      console.error('Failed to load the overall report:', e);
      setReport(null);
    } finally {
      if (requestId === reportRequestRef.current) setReportLoading(false);
    }
  };

  useEffect(() => {
    loadOverallReport();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [companyScope]);

  const loadFeedback = async (isCancelled: () => boolean = () => false) => {
    try {
      const data = await apiGet<{ feedback: FeedbackRow[] }>('feedback.php?limit=250');
      if (!isCancelled()) setFeedback(data?.feedback || []);
    } catch (e) {
      console.error('Failed to load feedback:', e);
      if (!isCancelled()) setFeedback([]);
    }
  };

  useEffect(() => {
    let cancelled = false;
    loadFeedback(() => cancelled);
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [companyScope]);

  const handleRefresh = () => {
    setNotice(null);
    loadResults();
    loadOverallReport();
    loadFeedback();
  };

  // Close the reports menu when clicking outside it or pressing Escape.
  useEffect(() => {
    if (!reportsMenuOpen) return;
    const onPointer = (e: MouseEvent) => {
      if (reportsMenuRef.current && !reportsMenuRef.current.contains(e.target as Node)) {
        setReportsMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setReportsMenuOpen(false); };
    document.addEventListener('mousedown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [reportsMenuOpen]);

  useEffect(() => {
    // Switching exams quickly must not let the previous exam's (slower) analytics overwrite these.
    let cancelled = false;
    const loadAnalytics = async () => {
      if (selectedExamId === 'ALL') {
        setAnalytics([]);
        setAnalyticsLoading(false);
        setAnalyticsError('');
        return;
      }
      setAnalyticsLoading(true);
      setAnalyticsError('');
      try {
        const data = await apiGet<{ questions: QuestionAnalyticsRow[] }>(`analytics.php?examId=${encodeURIComponent(selectedExamId)}`);
        if (!cancelled) setAnalytics(data?.questions || []);
      } catch (e) {
        console.error('Failed to load analytics:', e);
        if (!cancelled) {
          setAnalytics([]);
          setAnalyticsError(getApiErrorMessage(e, 'Please check your connection and try again.'));
        }
      } finally {
        if (!cancelled) setAnalyticsLoading(false);
      }
    };
    loadAnalytics();
    return () => { cancelled = true; };
  }, [selectedExamId, analyticsReloadNonce]);

  // Load the plain-language "why no attempt" reasons (from access logs) for the selected exam.
  useEffect(() => {
    if (selectedExamId === 'ALL') {
      setAttemptReasons({});
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const data = await apiGet<{ statuses: Array<{ studentId: string; reason: string; lastActivity: number | null }> }>(
          `attempt_status.php?examId=${encodeURIComponent(selectedExamId)}`
        );
        if (cancelled) return;
        const map: Record<string, { reason: string; lastActivity: number | null }> = {};
        (data?.statuses || []).forEach(s => { map[s.studentId] = { reason: s.reason, lastActivity: s.lastActivity }; });
        setAttemptReasons(map);
      } catch (e) {
        if (!cancelled) setAttemptReasons({});
        console.error('Failed to load attempt reasons:', e);
      }
    })();
    return () => { cancelled = true; };
  }, [selectedExamId]);

  // ---- What is on screen ----

  // Every attempt matching the exam / student / search filters. The tiles are worked out from this.
  const scopedResults = useMemo(() => {
    const term = search.trim().toLowerCase();
    return results.filter(r => {
      if (selectedExamId !== 'ALL' && r.examId !== selectedExamId) return false;
      if (selectedStudentId !== 'ALL' && r.studentId !== selectedStudentId) return false;
      if (!term) return true;
      const student = studentById.get(r.studentId);
      const exam = examById.get(r.examId);
      return (
        (student?.fullName || '').toLowerCase().includes(term)
        || (student?.registrationId || '').toLowerCase().includes(term)
        || (student?.email || '').toLowerCase().includes(term)
        || (exam?.title || '').toLowerCase().includes(term)
        || r.studentId.toLowerCase().includes(term)
      );
    });
  }, [results, selectedExamId, selectedStudentId, search, studentById, examById]);

  const summary = useMemo(() => summarizeResults(scopedResults), [scopedResults]);
  const earlierCount = summary.attempts - summary.finals;

  // The table lists each student's result once (their latest attempt) unless earlier attempts are asked for.
  const tableBase = useMemo(
    () => (showEarlier ? scopedResults : scopedResults.filter(isFinalAttempt)),
    [scopedResults, showEarlier],
  );

  const outcomeCounts = useMemo(() => {
    const counts: Record<OutcomeFilter, number> = { ALL: tableBase.length, PASS: 0, FAIL: 0, PENDING: 0, TERMINATED: 0 };
    tableBase.forEach(r => { counts[outcomeOf(r)] += 1; });
    return counts;
  }, [tableBase]);

  const filteredResults = useMemo(() => {
    const rows = outcomeFilter === 'ALL' ? [...tableBase] : tableBase.filter(r => outcomeOf(r) === outcomeFilter);
    const dir = sort.dir === 'asc' ? 1 : -1;
    const value = (r: ExamResultRecord): string | number => {
      switch (sort.key) {
        case 'student': return (studentById.get(r.studentId)?.fullName || r.studentId).toLowerCase();
        case 'exam': return (examById.get(r.examId)?.title || r.examId).toLowerCase();
        case 'result': return OUTCOME_ORDER[outcomeOf(r)];
        case 'score': return resultPercent(r) ?? -1;
        case 'violations': return r.violationCount ?? 0;
        case 'time': return r.endTime && r.startTime ? r.endTime - r.startTime : -1;
        default: return r.startTime || 0;
      }
    };
    return rows.sort((a, b) => {
      const va = value(a);
      const vb = value(b);
      const cmp = typeof va === 'string' || typeof vb === 'string' ? String(va).localeCompare(String(vb)) : (va as number) - (vb as number);
      // Newest first breaks ties, so equal rows keep a predictable order.
      return cmp !== 0 ? cmp * dir : (b.startTime || 0) - (a.startTime || 0);
    });
  }, [tableBase, outcomeFilter, sort, studentById, examById]);

  // The attempt list, the per-question analytics table and the not-attempted roster all grow with the
  // cohort, so each pages on its own.
  const resultPaging = usePagination(filteredResults, `${selectedExamId}|${selectedStudentId}|${outcomeFilter}|${showEarlier}|${search}`);
  const analyticsPaging = usePagination(analytics, selectedExamId);

  const selectedExam = selectedExamId === 'ALL' ? undefined : examById.get(selectedExamId);

  // Students who were assigned the selected exam (directly or via batch) but have no attempt on record.
  const notAttempted = useMemo(
    () => (selectedExam ? examRoster(selectedExam, students, results) : null),
    [selectedExam, students, results],
  );
  const notAttemptedPaging = usePagination(notAttempted?.notAttempted ?? EMPTY_ROSTER, selectedExamId);

  // Plain-language reason a student has no attempt on record (falls back to no-show).
  const reasonFor = (studentId: string): string => attemptReasons[studentId]?.reason || NO_SHOW_REASON;

  // The attempt open in the side panel. Looked up in ALL results, so an earlier attempt can be opened
  // from the panel even while the table only lists final results.
  const selectedResult = useMemo(
    () => (selectedSessionId === null ? null : results.find(r => r.sessionId === selectedSessionId) || null),
    [results, selectedSessionId],
  );
  const selectedIndex = selectedResult ? filteredResults.findIndex(r => r.sessionId === selectedResult.sessionId) : -1;
  const siblingAttempts = useMemo(
    () => (selectedResult
      ? results
        .filter(r => r.examId === selectedResult.examId && r.studentId === selectedResult.studentId)
        .sort((a, b) => (a.startTime || 0) - (b.startTime || 0))
      : []),
    [results, selectedResult],
  );

  // Clicking through attempts quickly must not show one attempt's regrade history under another.
  const auditRequestRef = useRef(0);
  const loadAudit = async (sessionId: number) => {
    const requestId = ++auditRequestRef.current;
    setAuditLoading(true);
    try {
      const data = await apiGet<{ audits: ResultAuditLog[] }>(`results.php?audit=1&sessionId=${sessionId}`);
      if (requestId !== auditRequestRef.current) return;
      setAuditLogs(data?.audits || []);
    } catch (e) {
      if (requestId !== auditRequestRef.current) return;
      console.error('Failed to load audit logs:', e);
      setAuditLogs([]);
    } finally {
      if (requestId === auditRequestRef.current) setAuditLoading(false);
    }
  };

  const buildDraftMarks = (result: ExamResultRecord | null) => {
    if (!result) return {};
    const draft: Record<string, string> = {};
    result.answers.forEach(a => {
      draft[a.questionId] = a.awardedMarks !== null && a.awardedMarks !== undefined ? String(a.awardedMarks) : '';
    });
    return draft;
  };

  // Opening another attempt starts clean: no half-typed marks or answer filter carried over.
  useEffect(() => {
    setEditMode(false);
    setGradeNote('');
    setAnswerFilter('ALL');
    // A message about something else (an earlier download) does not belong on a newly opened result.
    if (selectedSessionId !== null) setNotice(null);
    if (selectedSessionId === null) {
      setAuditLogs([]);
      setDraftMarks({});
      return;
    }
    loadAudit(selectedSessionId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedSessionId]);

  // Escape closes the side panel (not while marks are being edited or saved, and not under a dialog).
  useEffect(() => {
    if (selectedSessionId === null) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !editMode && !saving && !confirmAsk) setSelectedSessionId(null);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [selectedSessionId, editMode, saving, confirmAsk]);

  const closePanel = () => {
    if (saving) return;
    setSelectedSessionId(null);
  };

  const toggleSort = (key: SortKey) => {
    setSort(prev => (prev.key === key
      ? { key, dir: prev.dir === 'asc' ? 'desc' : 'asc' }
      // Names read A-Z first; numbers and dates are most useful largest / newest first.
      : { key, dir: key === 'student' || key === 'exam' || key === 'result' ? 'asc' : 'desc' }));
  };

  const filtersActive = selectedExamId !== 'ALL' || selectedStudentId !== 'ALL' || search.trim() !== '' || outcomeFilter !== 'ALL';
  const clearFilters = () => {
    setSelectedExamId('ALL');
    setSelectedStudentId('ALL');
    setSearch('');
    setOutcomeFilter('ALL');
  };

  // ---- Reports and exports ----

  const POPUP_BLOCKED = 'The report window was blocked. Allow pop-ups for this site (the icon at the end of the address bar), then try again.';

  const run = async (key: BusyKey, work: () => Promise<void>) => {
    if (busy) return;
    setBusy(key);
    setNotice(null);
    try {
      await work();
    } catch (e) {
      console.error('Report failed:', e);
      setNotice({ tone: 'error', text: getApiErrorMessage(e, 'The report could not be built. Please try again.') });
    } finally {
      setBusy(null);
      setZipProgress('');
    }
  };

  // Excel, not CSV: Excel read a CSV score such as "11/60" as the date "Nov-60" (see xlsxExport.ts).
  const handleExportResultsXlsx = async () => {
    setReportsMenuOpen(false);
    if (filteredResults.length === 0) {
      setNotice({ tone: 'info', text: 'There are no results in the table to export. Change the filters and try again.' });
      return;
    }
    try {
      await downloadXlsx(`results_${fileStamp()}.xlsx`, [resultsSheet(filteredResults, students, exams)]);
    } catch {
      setNotice({ tone: 'error', text: 'Could not create the Excel file. Please try again.' });
    }
  };

  // Attendance for the selected exam: every assigned candidate, Appeared or Not Appeared.
  const handleExportAttendanceXlsx = async () => {
    setReportsMenuOpen(false);
    if (!selectedExam) return;
    const rows = attendanceRows(selectedExam, students, results);
    if (rows.length === 0) {
      setNotice({ tone: 'info', text: 'No candidates are assigned to this exam and nobody has attempted it yet.' });
      return;
    }
    try {
      await downloadXlsx(`attendance_${safeFileName(selectedExam.title, 'exam')}_${fileStamp()}.xlsx`, [attendanceSheet([selectedExam], rows)]);
    } catch {
      setNotice({ tone: 'error', text: 'Could not create the Excel file. Please try again.' });
    }
  };

  // One workbook: Dashboard (exam statistics), Results and Attendance — for the selected exam, or
  // for every exam when the filter is on All. Other filters (batch, status, search) do not apply.
  const handleExportExamWorkbook = async () => {
    setReportsMenuOpen(false);
    const scope = selectedExam ? [selectedExam] : exams;
    if (scope.length === 0) {
      setNotice({ tone: 'info', text: 'There are no exams to report on yet.' });
      return;
    }
    try {
      const name = scope.length === 1 ? safeFileName(scope[0].title, 'exam') : 'all_exams';
      await downloadXlsx(`exam_report_${name}_${fileStamp()}.xlsx`, examWorkbookSheets(scope, students, results));
    } catch {
      setNotice({ tone: 'error', text: 'Could not create the Excel file. Please try again.' });
    }
  };

  const handleExportNotAttemptedCsv = () => {
    setReportsMenuOpen(false);
    if (!notAttempted || !selectedExam || notAttempted.notAttempted.length === 0) return;
    downloadCsv(
      `not_attempted_${safeFileName(selectedExam.title, 'exam')}_${fileStamp()}.csv`,
      notAttemptedCsvRows(notAttempted.notAttempted, attemptReasons, resolveExamTimezone(selectedExam.timezone), NO_SHOW_REASON),
    );
  };

  const handleExportAnswerSheetCsv = () => {
    if (!selectedResult) return;
    downloadCsv(
      `answer_sheet_${safeFileName(examTitle(selectedResult.examId), 'exam')}_${safeFileName(studentName(selectedResult.studentId), 'student')}.csv`,
      answerSheetCsvRows(reportData, selectedResult),
    );
  };

  const handleExportAnswerSheetPdf = () => {
    if (!selectedResult) return;
    const win = openReportWindow('Answer Sheet');
    if (!win) {
      setNotice({ tone: 'error', text: POPUP_BLOCKED });
      return;
    }
    win.show(buildAnswerSheetHtml(reportData, selectedResult));
  };

  const handleExportStudentDossier = (studentIdArg?: string) => {
    setReportsMenuOpen(false);
    if (busy) return;
    const targetId = studentIdArg || (selectedStudentId !== 'ALL' ? selectedStudentId : '');
    if (!targetId) {
      setNotice({ tone: 'info', text: 'Choose a student in the Student filter first, then open the dossier.' });
      return;
    }
    // The window is opened at the click; the data loads afterwards (see openReportWindow).
    const win = openReportWindow(`Student Dossier - ${studentName(targetId)}`);
    if (!win) {
      setNotice({ tone: 'error', text: POPUP_BLOCKED });
      return;
    }
    run('dossier', async () => {
      try {
        const incidents = (await fetchIncidents({ studentId: targetId })).sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
        await loadSnapshots(incidents.slice(0, 150));
        win.show(wrapPrintDocument(`Student Dossier - ${studentName(targetId)}`, buildDossierSection(reportData, targetId, incidents, 150)));
      } catch (e) {
        win.close();
        throw e;
      }
    });
  };

  const buildBatchDossiers = (targetIds: string[]) => {
    if (busy) return;
    const win = openReportWindow(`Student Dossiers (${targetIds.length} students)`);
    if (!win) {
      setNotice({ tone: 'error', text: POPUP_BLOCKED });
      return;
    }
    run('batch', async () => {
      try {
        const all = await fetchIncidents();
        const byStudent = new Map<string, ReportViolation[]>();
        all.forEach(v => {
          if (!v.studentId) return;
          const list = byStudent.get(v.studentId) || [];
          list.push(v);
          byStudent.set(v.studentId, list);
        });
        // Each student's timeline is capped in a combined document to keep it manageable.
        const CAP = 24;
        const shown: ReportViolation[] = [];
        targetIds.forEach(id => {
          const list = (byStudent.get(id) || []).sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
          byStudent.set(id, list);
          shown.push(...list.slice(0, CAP));
        });
        await loadSnapshots(shown);
        const sections = targetIds.map(id => buildDossierSection(reportData, id, byStudent.get(id) || [], CAP)).join('');
        win.show(wrapPrintDocument(`Student Dossiers (${targetIds.length} students)`, sections));
      } catch (e) {
        win.close();
        throw e;
      }
    });
  };

  const handleExportBatchDossiers = () => {
    setReportsMenuOpen(false);
    // The students currently in the table (respects every filter), in the table's order.
    const targetIds = Array.from(new Set<string>(filteredResults.map(r => r.studentId)));
    if (targetIds.length === 0) {
      setNotice({ tone: 'info', text: 'No students match the current filters. Change the filters and try again.' });
      return;
    }
    if (targetIds.length > 60) {
      setConfirmAsk({
        title: 'Build a large document?',
        text: `This puts the dossiers of ${targetIds.length} students into one document. It can take a while and the file will be large. Filtering by exam or batch first gives a smaller one.`,
        action: `Build ${targetIds.length} dossiers`,
        onYes: () => buildBatchDossiers(targetIds),
      });
      return;
    }
    buildBatchDossiers(targetIds);
  };

  const handleExportExamReport = () => {
    setReportsMenuOpen(false);
    if (!selectedExam) {
      setNotice({ tone: 'info', text: 'Choose an exam in the Exam filter first, then open its report.' });
      return;
    }
    if (busy) return;
    const exam = selectedExam;
    const win = openReportWindow(`Exam Report - ${exam.title}`);
    if (!win) {
      setNotice({ tone: 'error', text: POPUP_BLOCKED });
      return;
    }
    run('examReport', async () => {
      try {
        const [incidents, examAnalytics] = await Promise.all([
          fetchIncidents({ examId: exam.id }),
          analytics.length > 0
            ? Promise.resolve(analytics)
            : apiGet<{ questions: QuestionAnalyticsRow[] }>(`analytics.php?examId=${encodeURIComponent(exam.id)}`)
              .then(d => d?.questions || []).catch(() => [] as QuestionAnalyticsRow[]),
        ]);
        await loadSnapshots([...incidents].sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0)).slice(0, 60));
        win.show(buildExamReportHtml(reportData, exam, incidents, examAnalytics, feedback));
      } catch (e) {
        win.close();
        throw e;
      }
    });
  };

  const buildExamStudentZip = (exam: Exam, studentIds: string[]) => {
    run('zip', async () => {
      setZipProgress('Loading…');
      const [jsPdfMod, autoTableMod, jsZipMod] = await Promise.all([
        import('jspdf'),
        import('jspdf-autotable'),
        import('jszip'),
      ]);
      const JsPDF = jsPdfMod.jsPDF;
      const autoTable = autoTableMod.default;
      const JSZip = jsZipMod.default;

      const incidents = await fetchIncidents({ examId: exam.id });
      const byStudent = new Map<string, ReportViolation[]>();
      incidents.forEach(v => {
        if (!v.studentId) return;
        const list = byStudent.get(v.studentId) || [];
        list.push(v);
        byStudent.set(v.studentId, list);
      });
      // Each PDF prints up to 24 evidence images: load exactly those.
      setZipProgress('Loading images…');
      const toLoad: ReportViolation[] = [];
      byStudent.forEach(list => {
        list.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
        toLoad.push(...list.filter(v => v.snapshot || v.snapshotId).slice(0, 24));
      });
      await loadSnapshots(toLoad);

      const zip = new JSZip();
      const usedNames = new Set<string>();
      for (let i = 0; i < studentIds.length; i++) {
        const sid = studentIds[i];
        setZipProgress(`Building ${i + 1} of ${studentIds.length}…`);
        // Yield to the event loop so the progress label repaints.
        await new Promise(res => setTimeout(res, 0));
        const doc = new JsPDF({ unit: 'pt', format: 'a4' });
        buildStudentExamPdf(doc, autoTable, reportData, sid, exam, byStudent.get(sid) || [], {
          notAttemptedReason: attemptReasons[sid]?.reason,
        });
        const student = studentById.get(sid);
        const base = `${safeFileName(student?.registrationId || sid, 'student')}_${safeFileName(student?.fullName || '', 'report')}`;
        let fname = `${base}.pdf`;
        let n = 2;
        while (usedNames.has(fname)) { fname = `${base}_${n++}.pdf`; }
        usedNames.add(fname);
        zip.file(fname, doc.output('arraybuffer'));
      }

      setZipProgress('Compressing…');
      const blob = await zip.generateAsync({ type: 'blob' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `${safeFileName(exam.title, 'exam')}_student_reports_${fileStamp()}.zip`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setNotice({ tone: 'success', text: `${studentIds.length} student report${studentIds.length === 1 ? '' : 's'} downloaded as one ZIP file.` });
    });
  };

  const handleExportExamStudentZip = () => {
    setReportsMenuOpen(false);
    if (!selectedExam) {
      setNotice({ tone: 'info', text: 'Choose an exam in the Exam filter first, then download its student reports.' });
      return;
    }
    const exam = selectedExam;
    // Cover EVERY assigned student (directly or via batch) plus anyone with an attempt — students who
    // didn't sit the exam get a short "did not attempt" report so the ZIP is complete.
    const roster = examRoster(exam, students, results);
    const attemptedIds = results.filter(r => r.examId === exam.id).map(r => r.studentId);
    const studentIds = Array.from(new Set<string>([...roster.eligible.map(s => s.id), ...attemptedIds]))
      .sort((a, b) => studentName(a).localeCompare(studentName(b)));
    if (studentIds.length === 0) {
      setNotice({ tone: 'info', text: 'This exam has no assigned students or attempts yet.' });
      return;
    }
    if (studentIds.length > 80) {
      setConfirmAsk({
        title: 'Build many reports?',
        text: `This builds ${studentIds.length} PDF reports and puts them in one ZIP file. It can take a few minutes; keep this tab open until the download starts.`,
        action: `Build ${studentIds.length} reports`,
        onYes: () => buildExamStudentZip(exam, studentIds),
      });
      return;
    }
    buildExamStudentZip(exam, studentIds);
  };

  const handleExportRosterReport = () => {
    setReportsMenuOpen(false);
    const win = openReportWindow('Student Roster Report');
    if (!win) {
      setNotice({ tone: 'error', text: POPUP_BLOCKED });
      return;
    }
    win.show(buildRosterReportHtml(reportData, rosterRows(reportData)));
  };

  const handleExportRosterCsv = () => {
    setReportsMenuOpen(false);
    downloadCsv(`student_roster_${fileStamp()}.csv`, rosterCsvRows(rosterRows(reportData)));
  };

  const handleExportOverallReport = () => {
    setReportsMenuOpen(false);
    if (!report) return;
    const win = openReportWindow('Overall Results Report');
    if (!win) {
      setNotice({ tone: 'error', text: POPUP_BLOCKED });
      return;
    }
    win.show(buildOverallReportHtml(report, feedback, orgName));
  };

  // Certification is on-demand only — this is the one place that ever calls ISSUE_NOW. The button that
  // triggers it is only rendered when the exam's certificateEnabled toggle is on and the result has
  // finally passed (see the panel below); the server re-checks both anyway.
  const handleIssueCertificate = async (sessionId: number) => {
    setCertBusy(true);
    try {
      const res = await apiPost<{ ok: boolean; status: string }>('certificates.php', { action: 'ISSUE_NOW', sessionId });
      setCertStatus(prev => ({ ...prev, [sessionId]: res?.status || 'ISSUED' }));
    } catch (e) {
      setNotice({ tone: 'error', text: getApiErrorMessage(e, 'Could not issue the certificate.') });
    } finally {
      setCertBusy(false);
    }
  };

  const handleSaveRegrade = async () => {
    if (!selectedResult) return;
    const changes = selectedResult.answers
      .map(answer => {
        const raw = draftMarks[answer.questionId];
        const normalized = raw === '' || raw === undefined ? null : Number(raw);
        const prev = answer.awardedMarks === null || answer.awardedMarks === undefined ? null : answer.awardedMarks;
        if (normalized === prev || (Number.isNaN(normalized) && prev === null)) return null;
        return {
          questionId: answer.questionId,
          awardedMarks: Number.isNaN(normalized) ? null : normalized,
        };
      })
      .filter((c): c is { questionId: string; awardedMarks: number | null } => c !== null);

    if (changes.length === 0) {
      setEditMode(false);
      return;
    }

    // The server stores whatever number it is sent, so an out-of-range mark (e.g. 50 on a 5-mark
    // question) would push the attempt past 100% and could flip it to PASS. Hold the input to the
    // same 0..marks range the field advertises; clearing a field (back to "Pending") is still allowed.
    const invalid = changes.filter(c => {
      if (c.awardedMarks === null) return false;
      const max = selectedResult.answers.find(a => a.questionId === c.questionId)?.marks ?? 0;
      return !Number.isFinite(c.awardedMarks) || c.awardedMarks < 0 || c.awardedMarks > max;
    });
    if (invalid.length > 0) {
      const labels = invalid.map(c => {
        const idx = selectedResult.answers.findIndex(a => a.questionId === c.questionId);
        return `question ${idx + 1} (0 to ${selectedResult.answers[idx]?.marks ?? 0})`;
      });
      setNotice({ tone: 'error', text: `Marks must be between 0 and the question's maximum: ${labels.join(', ')}.` });
      return;
    }

    setSaving(true);
    try {
      await apiPost('results.php', {
        sessionId: selectedResult.sessionId,
        changes,
        actor: graderName || 'Admin',
        note: gradeNote || null,
      });
      await loadResults();
      await loadAudit(selectedResult.sessionId);
      setEditMode(false);
      setNotice({ tone: 'success', text: `Marks saved for ${studentName(selectedResult.studentId)}.` });
    } catch (e) {
      console.error('Failed to save regrade:', e);
      setNotice({ tone: 'error', text: getApiErrorMessage(e, 'Could not save the mark changes. Please try again.') });
    } finally {
      setSaving(false);
    }
  };

  const formatRate = (value: number) => `${Math.round(value * 100)}%`;
  const formatSeconds = (value: number) => `${Math.round(value)}s`;
  const scopedFeedback = useMemo(() => feedbackInRange(feedback, report?.dateFilter ?? null), [feedback, report]);

  const busyLabel = busy === 'zip' ? (zipProgress || 'Building…') : busy ? 'Building report…' : '';
  const examNeeded = selectedExamId === 'ALL';

  const menuItem = (opts: {
    icon: React.ReactNode;
    title: string;
    hint: string;
    onClick: () => void;
    disabled?: boolean;
  }) => (
    <button
      type="button"
      role="menuitem"
      onClick={opts.onClick}
      disabled={opts.disabled || !!busy}
      className="w-full text-left px-3 py-2 rounded-lg hover:bg-slate-50 disabled:opacity-45 disabled:hover:bg-transparent flex items-start gap-2.5"
    >
      <span className="mt-0.5 shrink-0">{opts.icon}</span>
      <span className="min-w-0">
        <span className="block text-sm font-medium text-slate-800">{opts.title}</span>
        <span className="block text-[11px] text-slate-500">{opts.hint}</span>
      </span>
    </button>
  );

  const tabs: Array<{ id: TabId; label: string; icon: React.ReactNode; count?: number }> = [
    { id: 'results', label: 'Results', icon: <ClipboardList size={15} />, count: tableBase.length },
    { id: 'notAttempted', label: 'Not attempted', icon: <UserX size={15} />, count: notAttempted ? notAttempted.notAttempted.length : undefined },
    { id: 'analytics', label: 'Question analytics', icon: <BarChart3 size={15} /> },
    { id: 'report', label: 'Overall report', icon: <GraduationCap size={15} /> },
  ];

  const outcomeChips: Array<{ id: OutcomeFilter; label: string; active: string }> = [
    { id: 'ALL', label: 'All', active: 'border-blue-300 bg-blue-50 text-blue-700' },
    { id: 'PASS', label: 'Passed', active: 'border-teal-300 bg-teal-50 text-teal-700' },
    { id: 'FAIL', label: 'Failed', active: 'border-rose-300 bg-rose-50 text-rose-700' },
    { id: 'TERMINATED', label: 'Terminated', active: 'border-rose-300 bg-rose-50 text-rose-700' },
    { id: 'PENDING', label: 'Pending grading', active: 'border-amber-300 bg-amber-50 text-amber-700' },
  ];

  const showExamColumn = selectedExamId === 'ALL';

  // ---- The open attempt (side panel) ----
  const panelAnswers = useMemo(() => {
    if (!selectedResult) return [];
    return selectedResult.answers
      .map((answer, idx) => ({ answer, idx }))
      .filter(({ answer }) => {
        if (answerFilter === 'INCORRECT') return answer.isCorrect === false;
        if (answerFilter === 'UNANSWERED') return isUnanswered(answer);
        if (answerFilter === 'PENDING') return needsGrading(answer);
        return true;
      });
  }, [selectedResult, answerFilter]);
  const answerCounts = useMemo(() => {
    const answers = selectedResult?.answers || [];
    return {
      ALL: answers.length,
      INCORRECT: answers.filter(a => a.isCorrect === false).length,
      UNANSWERED: answers.filter(isUnanswered).length,
      PENDING: answers.filter(needsGrading).length,
    };
  }, [selectedResult]);

  const renderPanel = () => {
    if (!selectedResult) return null;
    const r = selectedResult;
    const student = studentById.get(r.studentId);
    const exam = examById.get(r.examId);
    const tz = tzOf(r.examId);
    const outcome = outcomeOf(r);
    const taken = timeTakenText(r);
    const canCertify = canManageResults && r.finalPassed && !!exam?.certificateEnabled;
    const questionNumber = (questionId?: string | null): string => {
      const idx = questionId ? r.answers.findIndex(a => a.questionId === questionId) : -1;
      return idx >= 0 ? `question ${idx + 1}` : 'the attempt';
    };

    return (
      <div className="fixed inset-0 z-[200] flex justify-end bg-slate-900/40" onClick={() => { if (!editMode) closePanel(); }}>
        <aside
          role="dialog"
          aria-modal="true"
          aria-label={`Result of ${student?.fullName || r.studentId}`}
          onClick={e => e.stopPropagation()}
          className="h-full w-full max-w-3xl bg-white shadow-2xl flex flex-col"
        >
          <header className="px-5 py-4 border-b border-slate-200">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-base font-semibold text-slate-900 break-words">{student?.fullName || r.studentId}</h3>
                  <OutcomeBadge outcome={outcome} />
                </div>
                <p className="text-xs text-slate-500 mt-1 break-words">
                  {[student?.registrationId, student?.batches?.map(b => b.name).join(', '), student?.email].filter(Boolean).join(' · ') || 'No student details on file'}
                </p>
                <p className="text-sm text-slate-700 mt-1 break-words">{exam?.title || r.examId}</p>
              </div>
              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  onClick={() => selectedIndex > 0 && setSelectedSessionId(filteredResults[selectedIndex - 1].sessionId)}
                  disabled={selectedIndex <= 0 || editMode}
                  aria-label="Previous result in the table"
                  title="Previous result"
                  className="p-1.5 rounded-lg text-slate-500 hover:bg-slate-100 disabled:opacity-30 disabled:hover:bg-transparent"
                >
                  <ChevronLeft size={18} />
                </button>
                <span className="text-[11px] text-slate-400 tabular-nums min-w-[52px] text-center">
                  {selectedIndex >= 0 ? `${selectedIndex + 1} of ${filteredResults.length}` : ''}
                </span>
                <button
                  type="button"
                  onClick={() => selectedIndex >= 0 && selectedIndex < filteredResults.length - 1 && setSelectedSessionId(filteredResults[selectedIndex + 1].sessionId)}
                  disabled={selectedIndex < 0 || selectedIndex >= filteredResults.length - 1 || editMode}
                  aria-label="Next result in the table"
                  title="Next result"
                  className="p-1.5 rounded-lg text-slate-500 hover:bg-slate-100 disabled:opacity-30 disabled:hover:bg-transparent"
                >
                  <ChevronRight size={18} />
                </button>
                <button type="button" onClick={closePanel} disabled={saving} aria-label="Close" className="p-1.5 rounded-lg text-slate-400 hover:bg-slate-100 hover:text-slate-700 disabled:opacity-40">
                  <X size={18} />
                </button>
              </div>
            </div>

            <div className="mt-3 flex flex-wrap items-center gap-2">
              {canManageResults && !editMode && (
                <button
                  type="button"
                  onClick={() => { setDraftMarks(buildDraftMarks(r)); setEditMode(true); }}
                  className="px-3 py-1.5 lsc-button-ghost text-xs inline-flex items-center gap-1.5"
                >
                  <Pencil size={13} /> Change marks
                </button>
              )}
              {canManageResults && editMode && (
                <>
                  <button
                    type="button"
                    onClick={handleSaveRegrade}
                    disabled={saving}
                    className="px-3 py-1.5 lsc-button-primary text-xs disabled:opacity-60"
                  >
                    {saving ? 'Saving…' : 'Save marks'}
                  </button>
                  <button
                    type="button"
                    onClick={() => { setDraftMarks(buildDraftMarks(r)); setEditMode(false); }}
                    disabled={saving}
                    className="px-3 py-1.5 lsc-button-ghost text-xs"
                  >
                    Cancel
                  </button>
                </>
              )}
              {!editMode && (
                <>
                  <button type="button" onClick={handleExportAnswerSheetPdf} className="px-3 py-1.5 lsc-button-ghost text-xs inline-flex items-center gap-1.5">
                    <Printer size={13} /> Answer sheet (PDF)
                  </button>
                  <button type="button" onClick={handleExportAnswerSheetCsv} className="px-3 py-1.5 lsc-button-ghost text-xs inline-flex items-center gap-1.5">
                    <Download size={13} /> Answer sheet (CSV)
                  </button>
                  <button
                    type="button"
                    onClick={() => handleExportStudentDossier(r.studentId)}
                    disabled={!!busy}
                    title="Every attempt and every proctoring incident of this student"
                    className="px-3 py-1.5 lsc-button-ghost text-xs inline-flex items-center gap-1.5"
                  >
                    <FileText size={13} /> {busy === 'dossier' ? 'Building…' : 'Student dossier (PDF)'}
                  </button>
                  {canCertify && (
                    <button
                      type="button"
                      onClick={() => handleIssueCertificate(r.sessionId)}
                      disabled={certBusy}
                      title="Issue a certificate for this result"
                      className="px-3 py-1.5 rounded-[10px] border border-emerald-200 bg-emerald-50 text-xs text-emerald-700 font-medium hover:bg-emerald-100 disabled:opacity-50 inline-flex items-center gap-1.5"
                    >
                      <Award size={13} />
                      {certBusy ? 'Issuing…' : certStatus[r.sessionId] ? `Certificate: ${certStatus[r.sessionId]}` : 'Issue certificate'}
                    </button>
                  )}
                </>
              )}
            </div>
          </header>

          <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
            {notice && <NoticeBar notice={notice} onClose={() => setNotice(null)} />}

            {r.status === 'TERMINATED' && (
              <div className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3">
                <div className="flex items-center gap-2 text-sm font-semibold text-rose-800">
                  <ShieldAlert size={15} /> This attempt was terminated and is recorded as a fail
                </div>
                {r.terminationReason && <div className="mt-1 text-xs text-rose-700">{r.terminationReason}</div>}
              </div>
            )}

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <PanelFact label="Score" value={percentText(r)} sub={scoreText(r)} />
              <PanelFact
                label="Attempt"
                value={attemptText(r)}
                sub={isFinalAttempt(r) ? 'Counts as the result' : 'An earlier attempt'}
              />
              <PanelFact label="Time taken" value={taken || '—'} sub={typeof r.answeredCount === 'number' ? `${r.answeredCount} answered` : undefined} />
              <PanelFact
                label="Violations"
                value={String(r.violationCount ?? 0)}
                sub={(r.violationCount ?? 0) > 0 ? 'incidents — see the dossier' : 'none flagged'}
                tone={(r.violationCount ?? 0) > 0 ? 'warm' : undefined}
              />
            </div>
            <p className="text-xs text-slate-500">
              Started {formatScheduleShort(r.startTime, tz)}
              {r.endTime ? ` · finished ${shortWhen(r.endTime, tz)}` : ''}
            </p>

            {siblingAttempts.length > 1 && (
              <div className="rounded-lg border border-slate-200 p-3">
                <div className="text-xs font-semibold text-slate-600">All attempts on this exam</div>
                <div className="mt-2 flex flex-wrap gap-2">
                  {siblingAttempts.map(a => {
                    const current = a.sessionId === r.sessionId;
                    return (
                      <button
                        key={a.sessionId}
                        type="button"
                        onClick={() => setSelectedSessionId(a.sessionId)}
                        disabled={current || editMode}
                        aria-current={current ? 'true' : undefined}
                        className={`px-2.5 py-1.5 rounded-lg border text-xs text-left ${current ? 'border-blue-300 bg-blue-50 text-blue-800' : 'border-slate-200 text-slate-600 hover:bg-slate-50'}`}
                      >
                        <span className="font-semibold">Attempt {a.attemptIndex || 1}</span>
                        <span className="text-slate-500"> · {percentText(a)} · {OUTCOME_LABEL[outcomeOf(a)]}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {editMode && (
              <div className="rounded-lg border border-blue-200 bg-blue-50/50 p-3 grid grid-cols-1 md:grid-cols-[1fr_2fr] gap-3">
                <div>
                  <label htmlFor="regrade-grader" className="text-xs font-medium text-slate-600">Marked by</label>
                  <input
                    id="regrade-grader"
                    type="text"
                    className="mt-1 w-full px-3 py-2 border border-slate-200 rounded-lg text-sm outline-none bg-white"
                    value={graderName}
                    onChange={e => setGraderName(e.target.value)}
                    placeholder="Your name"
                  />
                </div>
                <div>
                  <label htmlFor="regrade-note" className="text-xs font-medium text-slate-600">Reason for the change <span className="text-slate-400 font-normal">(kept in the history below)</span></label>
                  <input
                    id="regrade-note"
                    type="text"
                    className="mt-1 w-full px-3 py-2 border border-slate-200 rounded-lg text-sm outline-none bg-white"
                    value={gradeNote}
                    onChange={e => setGradeNote(e.target.value)}
                    placeholder="e.g. answer accepted after review"
                  />
                </div>
                <p className="md:col-span-2 text-xs text-slate-500">Type the new marks next to each question, then press Save marks. The score and the pass / fail result are worked out again.</p>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-sm font-semibold text-slate-800">Answers</div>
              {r.answers.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {([
                    { id: 'ALL', label: 'All' },
                    { id: 'INCORRECT', label: 'Incorrect' },
                    { id: 'UNANSWERED', label: 'Not answered' },
                    { id: 'PENDING', label: 'Needs marking' },
                  ] as Array<{ id: AnswerFilter; label: string }>)
                    .filter(f => f.id === 'ALL' || answerCounts[f.id] > 0)
                    .map(f => (
                      <button
                        key={f.id}
                        type="button"
                        onClick={() => setAnswerFilter(f.id)}
                        aria-pressed={answerFilter === f.id}
                        className={`px-2.5 py-1 rounded-full border text-[11px] font-semibold ${answerFilter === f.id ? 'border-blue-300 bg-blue-50 text-blue-700' : 'border-slate-200 bg-white text-slate-500 hover:bg-slate-50'}`}
                      >
                        {f.label} <span className="font-normal">{answerCounts[f.id]}</span>
                      </button>
                    ))}
                </div>
              )}
            </div>

            {r.answers.length === 0 && (
              <div className="text-sm text-slate-500 rounded-lg border border-dashed border-slate-200 p-4">No answers were recorded for this attempt.</div>
            )}

            {panelAnswers.map(({ answer, idx }) => {
              // MCQ / True-False / Yes-No all store a single option index, so all three render as
              // the option list. Every other type stores its response in answer_json (or as a
              // scalar), which only formatResultAnswer knows how to read — answerText alone is
              // empty for them, which used to show "No response provided." for answered questions.
              const isOptionType = answer.questionType === QuestionType.MCQ
                || answer.questionType === QuestionType.TRUE_FALSE
                || answer.questionType === QuestionType.YES_NO;
              const isMcq = isOptionType && Array.isArray(answer.options) && answer.options.length > 0;
              const isManual = isManualGraded(answer.questionType);
              const formatted = isMcq ? null : formatResultAnswer(answer);
              const responseText = formatted && formatted.answerText && formatted.answerText !== '—' ? formatted.answerText : '';
              const correctText = formatted && !isManual && formatted.correctText !== '—' ? formatted.correctText : '';
              const selectedIdx = answer.answerOptionIndex;
              const correctIdx = answer.correctOptionIndex;
              const unanswered = isUnanswered(answer);
              // Only manually graded (free-text) questions can be "Pending"; an unanswered
              // auto-graded question simply scored nothing.
              const awardedText = answer.awardedMarks === null || answer.awardedMarks === undefined
                ? (isManual ? 'Pending' : '0')
                : `${answer.awardedMarks}`;
              const timeLabel = answer.timeSpentSec !== null && answer.timeSpentSec !== undefined ? formatSeconds(answer.timeSpentSec) : '';
              return (
                <div key={`${answer.questionId}-${idx}`} className="border border-slate-200 rounded-xl p-4">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
                        <span className="font-semibold text-slate-600">Question {idx + 1}</span>
                        {answer.isCorrect === true && <span className="inline-flex items-center gap-1 text-teal-700"><CheckCircle2 size={13} /> Correct</span>}
                        {answer.isCorrect === false && !unanswered && <span className="inline-flex items-center gap-1 text-rose-600"><XCircle size={13} /> Incorrect</span>}
                        {unanswered && <span className="inline-flex items-center gap-1 text-slate-500"><Ban size={12} /> Not answered</span>}
                        {needsGrading(answer) && !unanswered && <span className="inline-flex items-center gap-1 text-amber-700"><AlertCircle size={13} /> Needs marking</span>}
                        {timeLabel && <span>· {timeLabel}</span>}
                      </div>
                      <div className="text-sm font-medium text-slate-900 mt-1 whitespace-pre-wrap break-words">{answer.questionText}</div>
                    </div>
                    <div className="text-xs text-slate-600 whitespace-nowrap shrink-0">
                      {editMode ? (
                        <div className="flex items-center gap-1.5">
                          <input
                            type="number"
                            min="0"
                            max={answer.marks}
                            step="any"
                            aria-label={`Marks for question ${idx + 1} (out of ${answer.marks})`}
                            className="w-20 px-2 py-1 border border-slate-300 rounded text-sm outline-none bg-white"
                            value={draftMarks[answer.questionId] ?? ''}
                            onChange={e => setDraftMarks(prev => ({ ...prev, [answer.questionId]: e.target.value }))}
                            placeholder="0"
                          />
                          <span className="text-slate-500">/ {answer.marks}</span>
                        </div>
                      ) : (
                        <span className="inline-block px-2 py-1 rounded-lg bg-slate-100 font-semibold tabular-nums">{awardedText} / {answer.marks}</span>
                      )}
                    </div>
                  </div>

                  {isMcq && answer.options && (
                    <div className="mt-3 space-y-2">
                      {answer.options.map((opt, optIdx) => {
                        const isSelected = selectedIdx === optIdx;
                        const isCorrect = correctIdx === optIdx;
                        return (
                          <div
                            key={optIdx}
                            className={`flex items-center justify-between gap-3 text-sm px-3 py-2 rounded-lg border ${
                              isCorrect
                                ? 'border-teal-200 bg-teal-50 text-teal-800'
                                : isSelected
                                  ? 'border-rose-200 bg-rose-50 text-rose-700'
                                  : 'border-slate-200 bg-white text-slate-600'
                            }`}
                          >
                            <span className="break-words min-w-0">{opt}</span>
                            <span className="text-[11px] font-medium whitespace-nowrap">
                              {isCorrect && isSelected ? 'Student’s answer · correct' : isCorrect ? 'Correct answer' : isSelected ? 'Student’s answer' : ''}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {!isMcq && (
                    <div className={`mt-3 border border-slate-200 rounded-lg p-3 bg-slate-50 text-sm whitespace-pre-wrap break-words ${responseText ? 'text-slate-700' : 'text-slate-400'}`}>
                      {responseText || 'No answer given.'}
                    </div>
                  )}
                  {!isMcq && correctText && (
                    <div className="mt-2 text-xs text-teal-700">
                      <span className="font-semibold">Correct answer:</span> {correctText}
                    </div>
                  )}
                </div>
              );
            })}

            {r.answers.length > 0 && panelAnswers.length === 0 && (
              <div className="text-sm text-slate-500">No answers match this filter.</div>
            )}

            <div className="border-t border-slate-200 pt-4">
              <div className="text-sm font-semibold text-slate-800 mb-2">History of mark changes</div>
              {auditLoading && <div className="text-xs text-slate-400">Loading…</div>}
              {!auditLoading && auditLogs.length === 0 && (
                <div className="text-xs text-slate-500">No marks have been changed on this attempt.</div>
              )}
              {!auditLoading && auditLogs.length > 0 && (
                <div className="space-y-2">
                  {auditLogs.map(log => (
                    <div key={log.id} className="flex items-start justify-between gap-3 border border-slate-200 rounded-lg p-3 text-xs">
                      <div className="min-w-0">
                        <div className="text-slate-700">
                          <span className="font-semibold">{log.actor || 'Admin'}</span> changed {questionNumber(log.questionId)} from{' '}
                          <span className="font-semibold">{log.previousAwardedMarks ?? 'pending'}</span> to{' '}
                          <span className="font-semibold">{log.newAwardedMarks ?? 'pending'}</span> marks
                        </div>
                        {log.note && <div className="text-slate-500 mt-1 break-words">Reason: {log.note}</div>}
                      </div>
                      <div className="text-slate-400 whitespace-nowrap">{shortWhen(log.createdAt, tz)}</div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </aside>
      </div>
    );
  };

  return (
    <>
    <div className="space-y-5">
      <div className="flex flex-col gap-3 lg:flex-row lg:items-end lg:justify-between">
        <div>
          <h2 className="lsc-title flex items-center gap-2">
            <FileText size={20} className="text-[var(--lsc-primary)]" /> Results
          </h2>
          <p className="lsc-subtitle mt-1">See who passed, open any answer sheet, and download reports.</p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleRefresh}
            disabled={loading}
            className="px-3 py-2 lsc-button-ghost text-sm inline-flex items-center gap-1.5"
          >
            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} /> Refresh
          </button>
          <div className="relative" ref={reportsMenuRef}>
            <button
              type="button"
              onClick={() => setReportsMenuOpen(o => !o)}
              className="px-3 py-2 lsc-button-primary text-sm flex items-center gap-1.5"
              aria-haspopup="menu"
              aria-expanded={reportsMenuOpen}
            >
              <Download size={14} />
              {busyLabel || 'Reports & exports'}
              <ChevronDown size={14} className={`transition-transform ${reportsMenuOpen ? 'rotate-180' : ''}`} />
            </button>
            {reportsMenuOpen && (
              <div role="menu" className="lsc-menu absolute right-0 mt-2 w-80 max-w-[calc(100vw-2rem)] p-1.5 z-30 max-h-[75vh] overflow-y-auto">
                <div className="px-3 pt-2 pb-1 text-[10px] font-bold uppercase tracking-wide text-slate-400">What is in the table</div>
                {menuItem({
                  icon: <Download size={15} className="text-slate-500" />,
                  title: 'Results (Excel)',
                  hint: `The ${filteredResults.length} row${filteredResults.length === 1 ? '' : 's'} in the table: marks, correct / incorrect, attempts, termination reason`,
                  onClick: () => { void handleExportResultsXlsx(); },
                })}
                {menuItem({
                  icon: <Users size={15} className="text-[var(--lsc-primary)]" />,
                  title: 'Dossiers of these students (PDF)',
                  hint: 'One proctoring dossier per student in the table',
                  onClick: handleExportBatchDossiers,
                })}

                <div className="my-1 border-t border-slate-100" />
                <div className="px-3 pt-2 pb-1 text-[10px] font-bold uppercase tracking-wide text-slate-400">
                  One exam {selectedExam ? <span className="normal-case font-medium text-slate-500">· {selectedExam.title}</span> : null}
                </div>
                {menuItem({
                  icon: <FileText size={15} className="text-[var(--lsc-primary)]" />,
                  title: 'Exam report (PDF)',
                  hint: examNeeded ? 'Choose an exam in the filter first' : 'Results, question analytics, violations and feedback',
                  onClick: handleExportExamReport,
                  disabled: examNeeded,
                })}
                {menuItem({
                  icon: <Download size={15} className="text-[var(--lsc-primary)]" />,
                  title: 'A report for every student (ZIP)',
                  hint: examNeeded ? 'Choose an exam in the filter first' : 'One PDF per assigned student, including those who did not attempt',
                  onClick: handleExportExamStudentZip,
                  disabled: examNeeded,
                })}
                {menuItem({
                  icon: <BarChart3 size={15} className="text-[var(--lsc-primary)]" />,
                  title: 'Exam report (Excel)',
                  hint: selectedExam ? 'Dashboard, Results and Attendance sheets for this exam' : 'Dashboard, Results and Attendance sheets for all exams',
                  onClick: () => { void handleExportExamWorkbook(); },
                })}
                {menuItem({
                  icon: <ClipboardList size={15} className="text-[var(--lsc-primary)]" />,
                  title: 'Attendance (Excel)',
                  hint: examNeeded ? 'Choose an exam in the filter first' : 'Name, contact number, Appeared / Not Appeared',
                  onClick: () => { void handleExportAttendanceXlsx(); },
                  disabled: examNeeded,
                })}
                {menuItem({
                  icon: <UserX size={15} className="text-slate-500" />,
                  title: 'Not attempted (CSV)',
                  hint: examNeeded
                    ? 'Choose an exam in the filter first'
                    : notAttempted && notAttempted.notAttempted.length > 0
                      ? `${notAttempted.notAttempted.length} assigned student${notAttempted.notAttempted.length === 1 ? '' : 's'} with no attempt`
                      : 'Every assigned student has attempted',
                  onClick: handleExportNotAttemptedCsv,
                  disabled: examNeeded || !notAttempted || notAttempted.notAttempted.length === 0,
                })}

                <div className="my-1 border-t border-slate-100" />
                <div className="px-3 pt-2 pb-1 text-[10px] font-bold uppercase tracking-wide text-slate-400">
                  One student {selectedStudentId !== 'ALL' ? <span className="normal-case font-medium text-slate-500">· {studentName(selectedStudentId)}</span> : null}
                </div>
                {menuItem({
                  icon: <FileText size={15} className="text-[var(--lsc-primary)]" />,
                  title: 'Student dossier (PDF)',
                  hint: selectedStudentId === 'ALL' ? 'Choose a student in the filter first, or open a result' : 'Every attempt and proctoring incident of this student',
                  onClick: () => handleExportStudentDossier(),
                  disabled: selectedStudentId === 'ALL',
                })}

                <div className="my-1 border-t border-slate-100" />
                <div className="px-3 pt-2 pb-1 text-[10px] font-bold uppercase tracking-wide text-slate-400">Everyone</div>
                {menuItem({
                  icon: <BarChart3 size={15} className="text-[var(--lsc-primary)]" />,
                  title: 'Student roster (PDF)',
                  hint: `All ${students.length} students with their averages and violations`,
                  onClick: handleExportRosterReport,
                })}
                {menuItem({
                  icon: <Download size={15} className="text-slate-500" />,
                  title: 'Student roster (CSV)',
                  hint: 'The same list, for Excel',
                  onClick: handleExportRosterCsv,
                })}
                {menuItem({
                  icon: <GraduationCap size={15} className="text-slate-500" />,
                  title: 'Overall report (PDF)',
                  hint: 'Exams, batches, violations and feedback across the organisation',
                  onClick: handleExportOverallReport,
                  disabled: !report,
                })}
                <div className="mx-1 mt-1 px-2 py-2 rounded-lg bg-slate-50 text-[11px] text-slate-500 flex items-start gap-1.5">
                  <Info size={13} className="mt-0.5 shrink-0" />
                  <span>PDF reports open in a new window with the print dialog. Choose &ldquo;Save as PDF&rdquo; there to keep a file.</span>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {loadError && (
        <NoticeBar notice={{ tone: 'error', text: `The results could not be loaded. ${loadError}` }} action={{ label: 'Try again', onClick: loadResults }} />
      )}
      {notice && !selectedResult && <NoticeBar notice={notice} onClose={() => setNotice(null)} />}

      {/* ---- Filters: what the tiles, the table and the "table" exports all follow ---- */}
      <div className="lsc-panel p-4 space-y-3">
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)_minmax(0,1fr)] gap-3">
          <div>
            <label htmlFor="results-exam-filter" className="block text-xs font-medium text-slate-600 mb-1">Exam</label>
            <select
              id="results-exam-filter"
              value={selectedExamId}
              onChange={e => setSelectedExamId(e.target.value)}
              className="w-full px-3 py-2 border border-slate-200 rounded-lg text-sm outline-none bg-white"
            >
              <option value="ALL">All exams</option>
              {exams.map(exam => (
                <option key={exam.id} value={exam.id}>{exam.title}</option>
              ))}
            </select>
          </div>
          <div>
            <span id="results-student-filter-label" className="block text-xs font-medium text-slate-600 mb-1">Student</span>
            <StudentPicker students={students} value={selectedStudentId} onChange={setSelectedStudentId} labelledBy="results-student-filter-label" />
          </div>
          <div className="md:col-span-2 xl:col-span-1">
            <label htmlFor="results-search" className="block text-xs font-medium text-slate-600 mb-1">Search</label>
            <div className="relative">
              <Search className="absolute left-3 top-2.5 text-slate-400" size={16} aria-hidden="true" />
              <input
                id="results-search"
                type="search"
                placeholder="Name, registration ID, email or exam"
                className="pl-9 pr-3 py-2 border border-slate-200 rounded-lg outline-none w-full text-sm bg-white"
                value={search}
                onChange={e => setSearch(e.target.value)}
              />
            </div>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs font-medium text-slate-600 mr-1">Show</span>
          {outcomeChips.map(chip => (
            <button
              key={chip.id}
              type="button"
              onClick={() => { setOutcomeFilter(chip.id); setActiveTab('results'); }}
              aria-pressed={outcomeFilter === chip.id}
              className={`px-3 py-1.5 rounded-full text-xs font-semibold border transition-colors ${
                outcomeFilter === chip.id ? chip.active : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
              }`}
            >
              {chip.label} <span className="font-normal tabular-nums">{outcomeCounts[chip.id]}</span>
            </button>
          ))}
          {earlierCount > 0 && (
            <label className="ml-auto flex items-center gap-2 text-xs text-slate-600 cursor-pointer select-none" title="A student's result is their latest attempt. Tick to list their earlier attempts too.">
              <input type="checkbox" checked={showEarlier} onChange={e => setShowEarlier(e.target.checked)} />
              Also list {earlierCount} earlier attempt{earlierCount === 1 ? '' : 's'}
            </label>
          )}
          {filtersActive && (
            <button type="button" onClick={clearFilters} className={`text-xs font-medium text-[var(--lsc-primary)] hover:underline ${earlierCount > 0 ? '' : 'ml-auto'}`}>
              Clear filters
            </button>
          )}
        </div>
      </div>

      {/* ---- At a glance: follows the exam / student / search filters ---- */}
      <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3">
        <StatTile icon={<Users size={16} />} label="Students" value={summary.students}
          sub={`${summary.attempts} attempt${summary.attempts === 1 ? '' : 's'}`} tone="primary" />
        <StatTile icon={<TrendingUp size={16} />} label="Pass rate" value={summary.passRate === null ? '—' : `${summary.passRate}%`}
          sub={`${summary.passed} passed · ${summary.failed} failed`} tone="success" />
        <StatTile icon={<Award size={16} />} label="Average score" value={summary.avgPercent === null ? '—' : `${summary.avgPercent}%`}
          sub="of final results" tone="neutral" />
        <StatTile icon={<Pencil size={16} />} label="Pending grading" value={summary.pending}
          sub={summary.pending > 0 ? 'waiting for marks' : 'all marked'} tone={summary.pending > 0 ? 'warm' : 'neutral'} />
        <StatTile icon={<Ban size={16} />} label="Terminated" value={summary.terminated}
          sub={summary.terminated > 0 ? 'recorded as fail' : 'none'} tone={summary.terminated > 0 ? 'danger' : 'neutral'} />
        <StatTile icon={<ShieldAlert size={16} />} label="Violations" value={summary.violations}
          sub={summary.violations > 0 ? 'incidents flagged' : 'none flagged'} tone={summary.violations > 0 ? 'warm' : 'neutral'} />
      </div>

      {/* ---- Sections ---- */}
      <div className="flex items-center gap-1 p-1 rounded-xl bg-slate-100 border border-slate-200 w-full sm:w-auto sm:inline-flex overflow-x-auto" role="tablist" aria-label="Results sections">
        {tabs.map(tab => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={activeTab === tab.id}
            onClick={() => setActiveTab(tab.id)}
            className={`flex-1 sm:flex-none flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-lg text-sm font-medium transition-colors ${
              activeTab === tab.id
                ? 'bg-white text-[var(--lsc-primary-700)] shadow-sm'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            {tab.icon}
            <span className="whitespace-nowrap">{tab.label}</span>
            {tab.count !== undefined && (
              <span className={`text-[11px] tabular-nums px-1.5 py-0.5 rounded-full ${activeTab === tab.id ? 'bg-[var(--lsc-primary-50)] text-[var(--lsc-primary-700)]' : 'bg-slate-200 text-slate-600'}`}>
                {tab.count}
              </span>
            )}
          </button>
        ))}
      </div>

      {activeTab === 'results' && (
        <>
          {summary.top && outcomeFilter === 'ALL' && summary.finals > 1 && (
            <div className="lsc-panel px-4 py-3 flex items-center gap-3">
              <div className="w-9 h-9 rounded-full bg-amber-50 border border-amber-200 flex items-center justify-center shrink-0">
                <Trophy size={17} className="text-amber-500" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="text-xs text-slate-500">Top score</div>
                <button
                  type="button"
                  onClick={() => summary.top && setSelectedSessionId(summary.top.sessionId)}
                  className="text-sm font-semibold text-slate-900 truncate max-w-full text-left hover:text-[var(--lsc-primary-700)]"
                >
                  {studentName(summary.top.studentId)}
                  {showExamColumn && <span className="text-slate-500 font-normal"> · {examTitle(summary.top.examId)}</span>}
                </button>
              </div>
              <div className="text-right shrink-0">
                <div className="text-lg font-bold text-[var(--lsc-primary)] leading-tight">{percentText(summary.top)}</div>
                <div className="text-[11px] text-slate-500">{scoreText(summary.top)}</div>
              </div>
            </div>
          )}

          <div className="lsc-panel overflow-hidden">
            <div className="lsc-table-wrap">
              <table className="w-full text-left text-sm lsc-grid">
                <thead>
                  <tr>
                    <SortTh label="Student" sortKey="student" sort={sort} onSort={toggleSort} className="pl-4" />
                    {showExamColumn && <SortTh label="Exam" sortKey="exam" sort={sort} onSort={toggleSort} className="hidden lg:table-cell" />}
                    <SortTh label="Result" sortKey="result" sort={sort} onSort={toggleSort} />
                    <SortTh label="Score" sortKey="score" sort={sort} onSort={toggleSort} align="right" />
                    <SortTh label="Violations" sortKey="violations" sort={sort} onSort={toggleSort} align="right" className="hidden md:table-cell" />
                    <SortTh label="Started" sortKey="started" sort={sort} onSort={toggleSort} className="hidden sm:table-cell" />
                    <SortTh label="Time taken" sortKey="time" sort={sort} onSort={toggleSort} align="right" className="hidden xl:table-cell" />
                    {/* aria-label, not an sr-only span: an absolutely positioned child of a scrolling table widens the page on phones */}
                    <th className="px-3 py-2.5 w-8 hidden sm:table-cell" aria-label="Open" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {loading && results.length === 0 && Array.from({ length: 6 }).map((_, i) => (
                    <tr key={`skeleton-${i}`} aria-hidden="true">
                      <td className="pl-4 pr-3 py-3" colSpan={8}><div className="h-4 rounded bg-slate-100 animate-pulse" style={{ width: `${70 - i * 6}%` }} /></td>
                    </tr>
                  ))}
                  {resultPaging.pageItems.map(result => {
                    const student = studentById.get(result.studentId);
                    const outcome = outcomeOf(result);
                    const tz = tzOf(result.examId);
                    const violations = result.violationCount ?? 0;
                    const open = selectedResult?.sessionId === result.sessionId;
                    const label = `Open the result of ${student?.fullName || result.studentId}`;
                    return (
                      <tr
                        key={result.sessionId}
                        tabIndex={0}
                        role="button"
                        aria-label={label}
                        onClick={() => setSelectedSessionId(result.sessionId)}
                        onKeyDown={e => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            setSelectedSessionId(result.sessionId);
                          }
                        }}
                        className={`cursor-pointer outline-none focus-visible:bg-blue-50 ${open ? 'bg-blue-50/70' : ''}`}
                      >
                        {/* Narrower on phones so the result and the score fit without sideways scrolling. */}
                        <td className="pl-4 pr-3 py-2.5 max-w-[150px] sm:max-w-[260px]">
                          <div className="font-medium text-slate-900 truncate">{student?.fullName || result.studentId}</div>
                          <div className="text-xs text-slate-500 truncate">
                            {student?.registrationId || '—'}
                            {showExamColumn && <span className="lg:hidden"> · {examTitle(result.examId)}</span>}
                          </div>
                        </td>
                        {showExamColumn && (
                          <td className="px-3 py-2.5 hidden lg:table-cell max-w-[260px]">
                            <div className="text-slate-700 truncate" title={examTitle(result.examId)}>{examTitle(result.examId)}</div>
                          </td>
                        )}
                        <td className="px-3 py-2.5">
                          <OutcomeBadge outcome={outcome} />
                          {(result.attemptCount || 1) > 1 && (
                            <div className="text-[11px] text-slate-500 mt-1 whitespace-nowrap">
                              Attempt {attemptText(result)}{isFinalAttempt(result) ? '' : ' · earlier'}
                            </div>
                          )}
                        </td>
                        <td className="px-3 py-2.5 text-right whitespace-nowrap">
                          <div className="font-semibold text-slate-900 tabular-nums">{percentText(result)}</div>
                          <div className="text-xs text-slate-500 tabular-nums">{scoreText(result)}</div>
                        </td>
                        <td className="px-3 py-2.5 text-right hidden md:table-cell">
                          {violations > 0
                            ? <span className="inline-block min-w-[28px] text-center px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 text-xs font-semibold tabular-nums">{violations}</span>
                            : <span className="text-slate-300">—</span>}
                        </td>
                        <td className="px-3 py-2.5 hidden sm:table-cell text-slate-600 whitespace-nowrap" title={timezoneName(tz)}>
                          {shortWhen(result.startTime, tz)}
                        </td>
                        <td className="px-3 py-2.5 text-right hidden xl:table-cell text-slate-600 whitespace-nowrap tabular-nums">
                          {timeTakenText(result) || '—'}
                        </td>
                        <td className="px-3 py-2.5 text-slate-300 hidden sm:table-cell"><ChevronRight size={16} aria-hidden="true" /></td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            {/* With a load error and nothing loaded, the error bar above is the whole story — "No results
                yet" next to it would contradict it. */}
            {!loading && filteredResults.length === 0 && !(loadError && results.length === 0) && (
              <EmptyState
                icon={<ClipboardList size={22} className="text-slate-400" />}
                title={results.length === 0 ? 'No results yet' : 'No results match these filters'}
                text={results.length === 0
                  ? 'Results appear here as soon as a student finishes an exam.'
                  : 'Try another exam, student or result type.'}
                action={filtersActive ? { label: 'Clear filters', onClick: clearFilters } : undefined}
              />
            )}
            {filteredResults.length > 0 && <Pagination state={resultPaging} label="results" />}
          </div>
          {filteredResults.length > 0 && (
            <p className="text-xs text-slate-500 -mt-2">
              Click a row to open the answer sheet. Click a column heading to sort. Times are in each exam&rsquo;s own timezone.
            </p>
          )}
        </>
      )}

      {activeTab === 'notAttempted' && (
        <div className="lsc-panel overflow-hidden">
          {!selectedExam || !notAttempted ? (
            <EmptyState
              icon={<UserX size={22} className="text-slate-400" />}
              title="Choose an exam to see who has not attempted it"
              text="The list shows every student assigned to the exam who has no attempt, with the reason when we know it."
            >
              <select
                value={selectedExamId}
                onChange={e => setSelectedExamId(e.target.value)}
                aria-label="Choose an exam"
                className="mt-4 px-3 py-2 border border-slate-200 rounded-lg text-sm outline-none bg-white max-w-xs w-full"
              >
                <option value="ALL">Choose an exam…</option>
                {exams.map(exam => (
                  <option key={exam.id} value={exam.id}>{exam.title}</option>
                ))}
              </select>
            </EmptyState>
          ) : (
            <>
              <div className="p-4 lsc-panel-header flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-sm font-semibold text-slate-800">{selectedExam.title}</div>
                  <div className="text-xs text-slate-500 mt-0.5">
                    {notAttempted.hasAssignments
                      ? `${notAttempted.attemptedCount} of ${notAttempted.eligible.length} assigned students have attempted · ${notAttempted.notAttempted.length} have not`
                      : 'No students or batches are assigned to this exam, so there is no list to show.'}
                  </div>
                </div>
                {notAttempted.notAttempted.length > 0 && (
                  <button type="button" onClick={handleExportNotAttemptedCsv} className="px-3 py-1.5 lsc-button-ghost text-xs inline-flex items-center gap-1.5">
                    <Download size={13} /> Download list (CSV)
                  </button>
                )}
              </div>
              {notAttempted.notAttempted.length === 0 ? (
                <EmptyState
                  icon={<CheckCircle2 size={22} className="text-teal-500" />}
                  title={notAttempted.hasAssignments ? 'Everyone has attempted' : 'Nothing to show'}
                  text={notAttempted.hasAssignments
                    ? 'Every student assigned to this exam has at least one attempt.'
                    : 'Assign students or batches to this exam on the Exams page.'}
                />
              ) : (
                <>
                  <div className="lsc-table-wrap">
                    <table className="w-full text-left text-sm lsc-grid">
                      <thead>
                        <tr>
                          <th className="pl-4 pr-3 py-2.5">Student</th>
                          <th className="px-3 py-2.5">Registration ID</th>
                          <th className="px-3 py-2.5 hidden md:table-cell">Batch</th>
                          <th className="px-3 py-2.5 hidden lg:table-cell">Mobile</th>
                          <th className="px-3 py-2.5 hidden sm:table-cell">Face ID</th>
                          <th className="px-3 py-2.5">Why no attempt</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {notAttemptedPaging.pageItems.map(s => {
                          const reason = reasonFor(s.id);
                          const isNoShow = reason.startsWith('No-show');
                          return (
                            <tr key={s.id} className="text-slate-700">
                              <td className="pl-4 pr-3 py-2.5 max-w-[240px]">
                                <div className="font-medium text-slate-900 truncate">{s.fullName}</div>
                                <div className="text-xs text-slate-500 truncate">{s.email || 'No email on file'}</div>
                              </td>
                              <td className="px-3 py-2.5 text-slate-600">{s.registrationId || '—'}</td>
                              <td className="px-3 py-2.5 text-slate-600 hidden md:table-cell">{s.batches.map(b => b.name).join(', ') || '—'}</td>
                              <td className="px-3 py-2.5 text-slate-600 hidden lg:table-cell whitespace-nowrap">{s.mobile ? `+${s.mobile}` : '—'}</td>
                              <td className="px-3 py-2.5 hidden sm:table-cell">
                                {s.enrolled
                                  ? <span className="text-teal-700 text-xs font-semibold">Enrolled</span>
                                  : <span className="text-slate-500 text-xs">Not enrolled</span>}
                              </td>
                              <td className="px-3 py-2.5">
                                <span className={`inline-block text-xs font-medium px-2 py-0.5 rounded-full ${isNoShow ? 'bg-slate-100 text-slate-600' : 'bg-amber-50 text-amber-800 border border-amber-200'}`}>
                                  {reason}
                                </span>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                  <Pagination state={notAttemptedPaging} label="students" />
                </>
              )}
            </>
          )}
        </div>
      )}

      {activeTab === 'analytics' && (
        <div className="lsc-panel overflow-hidden">
          {!selectedExam ? (
            <EmptyState
              icon={<BarChart3 size={22} className="text-slate-400" />}
              title="Choose an exam to see how each question performed"
              text="For every question: how many answered it correctly, how hard it was, and how long it took."
            >
              <select
                value={selectedExamId}
                onChange={e => setSelectedExamId(e.target.value)}
                aria-label="Choose an exam for question analytics"
                className="mt-4 px-3 py-2 border border-slate-200 rounded-lg text-sm outline-none bg-white max-w-xs w-full"
              >
                <option value="ALL">Choose an exam…</option>
                {exams.map(exam => (
                  <option key={exam.id} value={exam.id}>{exam.title}</option>
                ))}
              </select>
            </EmptyState>
          ) : (
            <>
              <div className="p-4 lsc-panel-header">
                <div className="text-sm font-semibold text-slate-800">{selectedExam.title}</div>
                <div className="text-xs text-slate-500 mt-0.5">
                  Correct = share of answers that were right. Difficulty = share that were wrong. Discrimination = how well the question separates stronger from weaker candidates (higher is better).
                </div>
              </div>
              {analyticsLoading && <div className="p-5 text-sm text-slate-500">Loading question analytics…</div>}
              {!analyticsLoading && analyticsError && (
                <div className="p-4">
                  <NoticeBar
                    notice={{ tone: 'error', text: `Couldn't load question analytics. ${analyticsError}` }}
                    action={{ label: 'Retry', onClick: () => setAnalyticsReloadNonce(n => n + 1) }}
                  />
                </div>
              )}
              {!analyticsLoading && !analyticsError && analytics.length === 0 && (
                <EmptyState
                  icon={<BarChart3 size={22} className="text-slate-400" />}
                  title="No analytics yet"
                  text="Question analytics appear once students have answered this exam."
                />
              )}
              {!analyticsLoading && analytics.length > 0 && (
                <>
                  <div className="lsc-table-wrap">
                    <table className="w-full text-left text-sm lsc-grid">
                      <thead>
                        <tr>
                          <th className="pl-4 pr-3 py-2.5">Question</th>
                          <th className="px-3 py-2.5 hidden md:table-cell">Type</th>
                          <th className="px-3 py-2.5 text-right">Answered</th>
                          <th className="px-3 py-2.5 min-w-[130px]">Correct</th>
                          <th className="px-3 py-2.5 text-right hidden sm:table-cell">Difficulty</th>
                          <th className="px-3 py-2.5 text-right hidden lg:table-cell">Discrimination</th>
                          <th className="px-3 py-2.5 text-right hidden lg:table-cell">Avg marks</th>
                          <th className="px-3 py-2.5 text-right pr-4">Avg time</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {analyticsPaging.pageItems.map(item => {
                          const pct = Math.round((Number(item.correctRate) || 0) * 100);
                          return (
                            <tr key={item.questionId} className="text-slate-700 align-top">
                              <td className="pl-4 pr-3 py-2.5 min-w-[260px]">
                                <div className="font-medium text-slate-900 break-words">{item.questionText}</div>
                                <div className="text-xs text-slate-500">{item.marks} mark{item.marks === 1 ? '' : 's'}</div>
                              </td>
                              <td className="px-3 py-2.5 hidden md:table-cell text-slate-600 whitespace-nowrap">{questionTypeLabel(item.questionType)}</td>
                              <td className="px-3 py-2.5 text-right tabular-nums">{item.attempts}</td>
                              <td className="px-3 py-2.5">
                                <div className="flex items-center gap-2">
                                  <div className="h-1.5 flex-1 rounded-full bg-slate-100 overflow-hidden" aria-hidden="true">
                                    <div className={`h-full rounded-full ${pct >= 70 ? 'bg-teal-500' : pct >= 40 ? 'bg-amber-500' : 'bg-rose-500'}`} style={{ width: `${pct}%` }} />
                                  </div>
                                  <span className="tabular-nums font-medium w-10 text-right">{pct}%</span>
                                </div>
                              </td>
                              <td className="px-3 py-2.5 text-right tabular-nums hidden sm:table-cell">{formatRate(item.difficulty)}</td>
                              <td className="px-3 py-2.5 text-right tabular-nums hidden lg:table-cell">{Number(item.discrimination || 0).toFixed(2)}</td>
                              <td className="px-3 py-2.5 text-right tabular-nums hidden lg:table-cell">{Number(item.avgAwardedMarks || 0).toFixed(2)}</td>
                              <td className="px-3 py-2.5 text-right tabular-nums pr-4">{formatSeconds(item.avgTimeSec)}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                  <Pagination state={analyticsPaging} label="questions" />
                </>
              )}
            </>
          )}
        </div>
      )}

      {activeTab === 'report' && (
        <div className="lsc-panel overflow-hidden">
          <div className="p-4 lsc-panel-header flex flex-col gap-3 lg:flex-row lg:items-end lg:justify-between">
            <div>
              <div className="text-sm font-semibold text-slate-800">Whole organisation</div>
              <div className="text-xs text-slate-500 mt-0.5">
                Every exam, batch and student together. This section has its own dates and does not follow the filters above.
              </div>
            </div>
            <div className="flex flex-wrap items-end gap-2">
              <div>
                <label htmlFor="report-from-date" className="block text-[11px] font-medium text-slate-600 mb-1">From</label>
                <input
                  id="report-from-date"
                  type="date"
                  value={reportFromDate}
                  max={reportToDate || undefined}
                  onChange={e => setReportFromDate(e.target.value)}
                  className="px-2 py-1.5 border border-slate-200 rounded-lg text-xs outline-none bg-white"
                />
              </div>
              <div>
                <label htmlFor="report-to-date" className="block text-[11px] font-medium text-slate-600 mb-1">To</label>
                <input
                  id="report-to-date"
                  type="date"
                  value={reportToDate}
                  min={reportFromDate || undefined}
                  onChange={e => setReportToDate(e.target.value)}
                  className="px-2 py-1.5 border border-slate-200 rounded-lg text-xs outline-none bg-white"
                />
              </div>
              <button
                type="button"
                onClick={() => loadOverallReport(reportFromDate, reportToDate)}
                disabled={reportLoading || (!reportFromDate && !reportToDate)}
                className="px-3 py-1.5 lsc-button-ghost text-xs"
              >
                {reportLoading ? 'Loading…' : 'Apply dates'}
              </button>
              {(reportFromDate || reportToDate) && (
                <button
                  type="button"
                  onClick={() => { setReportFromDate(''); setReportToDate(''); loadOverallReport('', ''); }}
                  disabled={reportLoading}
                  className="px-3 py-1.5 lsc-button-ghost text-xs"
                >
                  All dates
                </button>
              )}
              <button
                type="button"
                onClick={handleExportOverallReport}
                disabled={!report}
                className="px-3 py-1.5 lsc-button-primary text-xs inline-flex items-center gap-1.5"
              >
                <Printer size={13} /> Download PDF
              </button>
            </div>
          </div>
          {report?.dateFilter && (
            <div className="px-4 pt-3 text-xs text-slate-600">
              Showing activity from <strong>{report.dateFilter.from}</strong> to <strong>{report.dateFilter.to}</strong>.
            </div>
          )}
          {!report && (
            <div className="p-5 text-sm text-slate-500">
              {reportLoading ? 'Loading the overall report…' : 'No report data is available yet.'}
            </div>
          )}
          {report && (
            <div className="p-4 space-y-5">
              <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                <ReportMetric label="Sessions" value={report.summary.sessions} />
                <ReportMetric label="Completion" value={`${report.summary.completionRate}%`} />
                <ReportMetric label="Pass rate" value={`${report.summary.passRate}%`} />
                <ReportMetric label="Violations" value={report.summary.violations} tone={report.summary.violations > 0 ? 'danger' : 'neutral'} />
              </div>
              <p className="text-xs text-slate-500 -mt-2">
                This section counts every attempt: pass rate and average score are over completed attempts, and terminated attempts are counted separately.
                The Results section counts each student once (their latest attempt, a terminated one being a fail), so its figures can differ.
              </p>

              <div className="grid grid-cols-1 xl:grid-cols-2 gap-5">
                <ReportTable
                  title="By batch"
                  empty="No batches found."
                  headers={['Batch', 'Students', 'Attempts', 'Pass rate', 'Violations']}
                  rows={report.byBatch.map(row => [row.name, String(row.students), String(row.attempts), `${row.passRate}%`, String(row.violations)])}
                />
                <ReportTable
                  title="By exam"
                  empty="No exams found."
                  headers={['Exam', 'Status', 'Attempts', 'Avg score', 'Violations']}
                  rows={report.byExam.map(row => [row.title, row.status, String(row.attempts), `${row.avgPercent}%`, String(row.violations)])}
                />
              </div>

              <div className="grid grid-cols-1 xl:grid-cols-[1fr_1.2fr] gap-5">
                <div className="rounded-lg border border-slate-200 p-4">
                  <div className="text-sm font-semibold text-slate-800 flex items-center gap-2">
                    <ShieldAlert size={15} className="text-[#d93025]" /> Violations by type
                  </div>
                  <div className="mt-3 space-y-2">
                    {report.violationsByType.length === 0 && (
                      <div className="text-xs text-slate-500">No violations recorded.</div>
                    )}
                    {report.violationsByType.map(item => {
                      const max = Math.max(1, ...report.violationsByType.map(v => v.count));
                      return (
                        <div key={item.type} className="grid grid-cols-[140px_1fr_32px] items-center gap-2 text-xs">
                          <span className="text-slate-600 truncate" title={violationLabel(item.type)}>{violationLabel(item.type)}</span>
                          <div className="h-2 rounded-full bg-slate-100 overflow-hidden">
                            <div className="h-full rounded-full bg-[var(--lsc-primary)]" style={{ width: `${Math.max(5, (item.count / max) * 100)}%` }} />
                          </div>
                          <span className="font-semibold text-slate-800 text-right tabular-nums">{item.count}</span>
                        </div>
                      );
                    })}
                  </div>
                </div>
                <ReportTable
                  title="Students with most violations"
                  empty="No student activity yet."
                  headers={['Student', 'Batch', 'Attempts', 'Avg score', 'Violations']}
                  rows={report.byStudent.map(row => [row.name, row.batch || '-', String(row.attempts), `${row.avgPercent}%`, String(row.violations)])}
                />
              </div>

              <ReportTable
                title="Student feedback"
                empty="No feedback in this period."
                headers={['Student', 'Batch', 'Exam', 'Rating', 'Comment']}
                rows={scopedFeedback.map(item => [
                  item.studentName || item.studentId,
                  item.batch || '-',
                  item.examTitle || item.examId,
                  `${item.rating}/5`,
                  item.comment || '-',
                ])}
              />
            </div>
          )}
        </div>
      )}

    </div>

      {/* Overlays sit outside the spaced column: its child margins would push a fixed layer down. */}
      {renderPanel()}

      {confirmAsk && (
        <div className="fixed inset-0 z-[220] flex items-center justify-center bg-slate-900/40 p-4" role="alertdialog" aria-modal="true" aria-labelledby="results-confirm-title" aria-describedby="results-confirm-text">
          <div className="w-full max-w-md rounded-2xl bg-white shadow-xl border border-slate-200 p-5 space-y-3">
            <h3 id="results-confirm-title" className="text-base font-semibold text-slate-900">{confirmAsk.title}</h3>
            <p id="results-confirm-text" className="text-sm text-slate-600">{confirmAsk.text}</p>
            <div className="flex justify-end gap-2 pt-1">
              <button type="button" onClick={() => setConfirmAsk(null)} className="px-4 py-2 lsc-button-ghost text-sm">Cancel</button>
              <button
                type="button"
                autoFocus
                onClick={() => { const ask = confirmAsk; setConfirmAsk(null); ask.onYes(); }}
                className="px-4 py-2 lsc-button-primary text-sm"
              >
                {confirmAsk.action}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
};

const OUTCOME_BADGE: Record<Outcome, { label: string; tone: string }> = {
  PASS: { label: 'Pass', tone: 'bg-teal-100 text-teal-800 border-teal-200' },
  FAIL: { label: 'Fail', tone: 'bg-rose-100 text-rose-700 border-rose-200' },
  TERMINATED: { label: 'Terminated', tone: 'bg-rose-100 text-rose-700 border-rose-200' },
  PENDING: { label: 'Pending', tone: 'bg-amber-100 text-amber-800 border-amber-200' },
};

const OutcomeBadge = ({ outcome }: { outcome: Outcome }) => {
  const badge = OUTCOME_BADGE[outcome];
  return (
    <span className={`inline-flex items-center gap-1 text-xs font-semibold px-2 py-0.5 rounded-full border whitespace-nowrap ${badge.tone}`} title={OUTCOME_LABEL[outcome]}>
      {outcome === 'PASS' && <CheckCircle2 size={12} aria-hidden="true" />}
      {outcome === 'FAIL' && <XCircle size={12} aria-hidden="true" />}
      {outcome === 'TERMINATED' && <Ban size={12} aria-hidden="true" />}
      {badge.label}
    </span>
  );
};

const SortTh = ({ label, sortKey, sort, onSort, align = 'left', className = '' }: {
  label: string;
  sortKey: SortKey;
  sort: { key: SortKey; dir: 'asc' | 'desc' };
  onSort: (key: SortKey) => void;
  align?: 'left' | 'right';
  className?: string;
}) => {
  const active = sort.key === sortKey;
  return (
    <th
      scope="col"
      aria-sort={active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}
      className={`px-3 py-2.5 ${align === 'right' ? 'text-right' : ''} ${className}`}
    >
      <button
        type="button"
        onClick={() => onSort(sortKey)}
        className={`inline-flex items-center gap-1 uppercase tracking-[0.04em] font-semibold hover:text-slate-900 ${active ? 'text-slate-900' : ''}`}
      >
        {label}
        {active
          ? (sort.dir === 'asc' ? <ArrowUp size={12} aria-hidden="true" /> : <ArrowDown size={12} aria-hidden="true" />)
          : <ArrowUpDown size={12} className="opacity-40" aria-hidden="true" />}
      </button>
    </th>
  );
};

/** Type-to-find student filter: a plain dropdown is unusable with hundreds of students. */
const StudentPicker = ({ students, value, onChange, labelledBy }: {
  students: Student[];
  value: string;
  onChange: (id: string) => void;
  labelledBy: string;
}) => {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const ref = useRef<HTMLDivElement>(null);
  const selected = value === 'ALL' ? null : students.find(s => s.id === value) || null;
  const LIMIT = 50;

  useEffect(() => {
    if (!open) return;
    const onPointer = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const matches = useMemo(() => {
    const term = query.trim().toLowerCase();
    if (!term) return students;
    return students.filter(s =>
      s.fullName.toLowerCase().includes(term)
      || (s.registrationId || '').toLowerCase().includes(term)
      || (s.email || '').toLowerCase().includes(term));
  }, [students, query]);

  const choose = (id: string) => {
    onChange(id);
    setOpen(false);
    setQuery('');
  };

  return (
    <div className="relative" ref={ref}>
      <button
        type="button"
        id={`${labelledBy}-button`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-labelledby={`${labelledBy} ${labelledBy}-button`}
        onClick={() => setOpen(o => !o)}
        className="w-full px-3 py-2 border border-slate-200 rounded-lg text-sm bg-white flex items-center justify-between gap-2 text-left"
      >
        <span className={`truncate ${selected ? 'text-slate-900' : 'text-slate-700'}`}>
          {selected ? `${selected.fullName}${selected.registrationId ? ` · ${selected.registrationId}` : ''}` : 'All students'}
        </span>
        <ChevronDown size={15} className="text-slate-400 shrink-0" aria-hidden="true" />
      </button>
      {open && (
        <div className="lsc-menu absolute left-0 right-0 mt-1 z-30 p-2">
          <div className="relative">
            <Search className="absolute left-2.5 top-2.5 text-slate-400" size={14} aria-hidden="true" />
            <input
              type="search"
              autoFocus
              value={query}
              onChange={e => setQuery(e.target.value)}
              placeholder="Type a name or registration ID"
              aria-label="Find a student"
              className="w-full pl-8 pr-2 py-2 border border-slate-200 rounded-lg text-sm outline-none bg-white"
            />
          </div>
          <ul role="listbox" aria-labelledby={labelledBy} className="mt-2 max-h-64 overflow-y-auto">
            <li>
              <button
                type="button"
                role="option"
                aria-selected={value === 'ALL'}
                onClick={() => choose('ALL')}
                className={`w-full text-left px-3 py-2 rounded-lg text-sm hover:bg-slate-50 ${value === 'ALL' ? 'font-semibold text-[var(--lsc-primary-700)]' : 'text-slate-700'}`}
              >
                All students
              </button>
            </li>
            {matches.slice(0, LIMIT).map(s => (
              <li key={s.id}>
                <button
                  type="button"
                  role="option"
                  aria-selected={value === s.id}
                  onClick={() => choose(s.id)}
                  className={`w-full text-left px-3 py-2 rounded-lg hover:bg-slate-50 ${value === s.id ? 'bg-blue-50' : ''}`}
                >
                  <span className="block text-sm text-slate-900 truncate">{s.fullName}</span>
                  <span className="block text-xs text-slate-500 truncate">{[s.registrationId, s.batches.map(b => b.name).join(', ')].filter(Boolean).join(' · ') || '—'}</span>
                </button>
              </li>
            ))}
            {matches.length === 0 && <li className="px-3 py-3 text-sm text-slate-500">No student matches &ldquo;{query}&rdquo;.</li>}
            {matches.length > LIMIT && (
              <li className="px-3 py-2 text-xs text-slate-500">Showing the first {LIMIT} of {matches.length}. Keep typing to narrow the list.</li>
            )}
          </ul>
        </div>
      )}
    </div>
  );
};

const NOTICE_TONES: Record<'error' | 'success' | 'info', { box: string; icon: React.ReactNode }> = {
  error: { box: 'bg-rose-50 border-rose-200 text-rose-800', icon: <AlertCircle size={16} className="shrink-0 mt-0.5" /> },
  success: { box: 'bg-teal-50 border-teal-200 text-teal-800', icon: <CheckCircle2 size={16} className="shrink-0 mt-0.5" /> },
  info: { box: 'bg-blue-50 border-blue-200 text-blue-800', icon: <Info size={16} className="shrink-0 mt-0.5" /> },
};

const NoticeBar = ({ notice, onClose, action }: {
  notice: { tone: 'error' | 'success' | 'info'; text: string };
  onClose?: () => void;
  action?: { label: string; onClick: () => void };
}) => {
  const tone = NOTICE_TONES[notice.tone];
  return (
    <div role={notice.tone === 'error' ? 'alert' : 'status'} className={`flex items-start gap-2 px-3.5 py-3 rounded-lg border text-sm ${tone.box}`}>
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

const EmptyState = ({ icon, title, text, action, children }: {
  icon: React.ReactNode;
  title: string;
  text: string;
  action?: { label: string; onClick: () => void };
  children?: React.ReactNode;
}) => (
  <div className="flex flex-col items-center justify-center py-12 px-4 text-center">
    <div className="w-12 h-12 rounded-full bg-slate-100 flex items-center justify-center mb-3">{icon}</div>
    <div className="text-sm font-semibold text-slate-700">{title}</div>
    <div className="text-xs text-slate-500 mt-1 max-w-sm">{text}</div>
    {action && (
      <button type="button" onClick={action.onClick} className="mt-4 px-3 py-1.5 lsc-button-ghost text-xs">{action.label}</button>
    )}
    {children}
  </div>
);

const PanelFact = ({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone?: 'warm' }) => (
  <div className={`rounded-lg border p-3 ${tone === 'warm' ? 'border-amber-200 bg-amber-50/60' : 'border-slate-200'}`}>
    <div className="text-[11px] font-medium text-slate-500">{label}</div>
    <div className={`text-lg font-bold leading-tight mt-0.5 tabular-nums ${tone === 'warm' ? 'text-amber-800' : 'text-slate-900'}`}>{value}</div>
    {sub && <div className="text-[11px] text-slate-500 mt-0.5 truncate" title={sub}>{sub}</div>}
  </div>
);

const STAT_TONES: Record<string, { icon: string; value: string }> = {
  primary: { icon: 'bg-[var(--lsc-primary-50)] text-[var(--lsc-primary)]', value: 'text-slate-900' },
  success: { icon: 'bg-teal-50 text-teal-600', value: 'text-slate-900' },
  danger: { icon: 'bg-rose-50 text-rose-600', value: 'text-rose-700' },
  warm: { icon: 'bg-amber-50 text-amber-600', value: 'text-amber-700' },
  neutral: { icon: 'bg-slate-100 text-slate-500', value: 'text-slate-900' },
};

const StatTile = ({ icon, label, value, sub, tone = 'neutral' }: {
  icon: React.ReactNode;
  label: string;
  value: React.ReactNode;
  sub?: string;
  tone?: 'primary' | 'success' | 'danger' | 'warm' | 'neutral';
}) => {
  const t = STAT_TONES[tone] || STAT_TONES.neutral;
  return (
    <div className="lsc-panel p-3.5 flex flex-col gap-2 h-full">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-slate-500">{label}</span>
        <span className={`w-7 h-7 rounded-lg flex items-center justify-center shrink-0 ${t.icon}`}>{icon}</span>
      </div>
      <div className={`text-2xl font-bold leading-none tabular-nums ${t.value}`}>{value}</div>
      {sub && <div className="text-[11px] text-slate-500 truncate" title={sub}>{sub}</div>}
    </div>
  );
};

const ReportMetric = ({ label, value, tone = 'neutral' }: { label: string; value: React.ReactNode; tone?: 'neutral' | 'danger' }) => (
  <div className={`rounded-lg border p-3 ${tone === 'danger' ? 'border-orange-200 bg-orange-50' : 'border-slate-200 bg-white'}`}>
    <div className="text-xs font-medium text-slate-500">{label}</div>
    <div className={`mt-1 text-2xl font-semibold tabular-nums ${tone === 'danger' ? 'text-orange-700' : 'text-slate-900'}`}>{value}</div>
  </div>
);

const ReportTable = ({
  title,
  headers,
  rows,
  empty,
  pageSize = 8,
}: {
  title: string;
  headers: string[];
  rows: string[][];
  empty: string;
  pageSize?: number;
}) => {
  // Report tables are stacked several to a page, so they keep their own small fixed size instead of
  // following the global "Rows per page" preference.
  const paging = usePagination(rows, title, pageSize);

  return (
    <div className="rounded-lg border border-slate-200 overflow-hidden bg-white">
      <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between gap-3">
        <span className="text-sm font-semibold text-slate-800">{title}</span>
        {rows.length > 0 && <span className="text-[11px] text-slate-500">{rows.length} total</span>}
      </div>
      {rows.length === 0 ? (
        <div className="p-4 text-xs text-slate-500">{empty}</div>
      ) : (
        <>
          <div className="lsc-table-wrap">
            <table className="w-full text-left text-xs lsc-grid">
              <thead>
                <tr>
                  {headers.map(header => (
                    <th key={header} className="px-3 py-2">{header}</th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {paging.pageItems.map((row, idx) => (
                  <tr key={`${title}-${paging.page}-${idx}`} className="text-slate-700">
                    {row.map((cell, cellIdx) => (
                      <td key={`${title}-${paging.page}-${idx}-${cellIdx}`} className="px-3 py-2 max-w-[220px] truncate" title={cell}>
                        {cell}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <Pagination state={paging} label="rows" hidePageSize />
        </>
      )}
    </div>
  );
};
