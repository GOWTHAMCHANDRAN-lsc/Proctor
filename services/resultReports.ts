import { Exam, ExamResultRecord, SessionFeedback, Student } from '../types';
import { apiGet } from './api';
import { formatResultAnswer } from './answerFormat';
import { formatDateTimeInZone, formatScheduleShort, resolveExamTimezone, timezoneName } from './timezone';
import { formatEpisodeDuration, groupViolationEpisodes } from './violationEpisodes';
import { countingLabel, violationDisplayLabel } from './violationLabels';

/**
 * Everything the Results screen exports: the numbers behind its tiles, the printable reports, the
 * per-student PDFs and the CSV files.
 *
 * They live together so they cannot disagree. Each used to work its numbers out on its own, and the
 * same exam came out with a different pass rate on screen and on paper, a student who passed on a
 * second attempt was printed as TERMINATED, and violations were counted per student on one report
 * and per attempt on another. The rules, in one place:
 *
 *  - A student's result for an exam is their LATEST attempt (the server's attempt policy). Summary
 *    figures are worked out over those final attempts; earlier attempts are still listed.
 *  - A terminated attempt is a fail.
 *  - "Violations" are incidents (a sustained problem counts once), counted per attempt.
 *  - Times are shown in the exam's own timezone.
 */

export interface ReportData {
  exams: Exam[];
  students: Student[];
  results: ExamResultRecord[];
  /** Organisation printed on report headers, when known. */
  orgName?: string;
}

export interface ReportViolation {
  id: number | string;
  sessionId?: number | null;
  examId?: string;
  studentId?: string;
  timestamp: number;
  type: string;
  category?: string | null;
  confidence?: number | null;
  description?: string;
  snapshot?: string | null;
  hasSnapshot?: boolean;
  metadata?: Record<string, any> | null;
  /** Set once grouped: how long the incident lasted and how many raw events it produced. */
  episodeCount?: number;
  episodeMs?: number;
  /** The raw event whose evidence image stands for this incident (loaded only when printed). */
  snapshotId?: string | null;
  /** Whether the incident counted toward a violation limit (null = recorded before this was tagged). */
  counted?: boolean | null;
  /** "Counted · warning 2 of 3" / "For review only — not counted" / ''. */
  countingText?: string;
}

export type Outcome = 'PASS' | 'FAIL' | 'PENDING' | 'TERMINATED';

// ---------------------------------------------------------------------------------------------
// Results: one definition of score, outcome and summary
// ---------------------------------------------------------------------------------------------

export const outcomeOf = (r: ExamResultRecord): Outcome => {
  if (r.status === 'TERMINATED') return 'TERMINATED';
  if (r.finalPassed === null || r.finalPassed === undefined) return 'PENDING';
  return r.finalPassed ? 'PASS' : 'FAIL';
};

export const OUTCOME_LABEL: Record<Outcome, string> = {
  PASS: 'Pass',
  FAIL: 'Fail',
  PENDING: 'Pending grading',
  TERMINATED: 'Terminated (fail)',
};

/** The latest attempt of a student on an exam: the one that counts. */
export const isFinalAttempt = (r: ExamResultRecord): boolean =>
  !r.attemptCount || !r.attemptIndex || r.attemptIndex >= r.attemptCount;

export const resultPercent = (r: ExamResultRecord): number | null => {
  if (r.finalMaxScore && r.finalMaxScore > 0) return Math.round(((r.finalScore || 0) / r.finalMaxScore) * 100);
  if (r.maxScore && r.maxScore > 0) return Math.round(((r.totalScore || 0) / r.maxScore) * 100);
  return null;
};

const trimNumber = (n: number): string => String(Math.round(n * 100) / 100);

/** "18 / 25", or "-" when the attempt has no score. */
export const scoreText = (r: ExamResultRecord): string => {
  if (r.finalMaxScore && r.finalMaxScore > 0) return `${trimNumber(r.finalScore || 0)} / ${trimNumber(r.finalMaxScore)}`;
  if (r.maxScore && r.maxScore > 0) return `${trimNumber(r.totalScore || 0)} / ${trimNumber(r.maxScore)}`;
  return '-';
};

export const percentText = (r: ExamResultRecord): string => {
  const p = resultPercent(r);
  return p === null ? '-' : `${p}%`;
};

export const attemptText = (r: ExamResultRecord): string =>
  `${r.attemptIndex || 1}${r.attemptCount ? ` of ${r.attemptCount}` : ''}`;

/** "34m 12s" between start and end, '' when the attempt has no end time. */
export const timeTakenText = (r: ExamResultRecord): string => {
  if (!r.endTime || !r.startTime || r.endTime <= r.startTime) return '';
  const s = Math.round((r.endTime - r.startTime) / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
};

export interface ResultsSummary {
  /** Every attempt in the set. */
  attempts: number;
  students: number;
  /** Final (latest) attempts: one per student per exam. The figures below are over these. */
  finals: number;
  passed: number;
  /** Includes terminated attempts. */
  failed: number;
  pending: number;
  terminated: number;
  /** passed / (passed + failed), 0-100; null when nothing has a verdict yet. */
  passRate: number | null;
  /** Mean of the final attempts' percentages; null when none is scored. */
  avgPercent: number | null;
  /** Incidents across every attempt in the set. */
  violations: number;
  top: ExamResultRecord | null;
}

export const summarizeResults = (rows: ExamResultRecord[]): ResultsSummary => {
  const finals = rows.filter(isFinalAttempt);
  let passed = 0;
  let failed = 0;
  let pending = 0;
  let terminated = 0;
  const percents: number[] = [];
  let top: ExamResultRecord | null = null;
  let topPct = -1;
  let topScore = -1;
  for (const r of finals) {
    const outcome = outcomeOf(r);
    if (outcome === 'PASS') passed += 1;
    else if (outcome === 'PENDING') pending += 1;
    else failed += 1;
    if (outcome === 'TERMINATED') terminated += 1;
    const pct = resultPercent(r);
    if (pct === null) continue;
    percents.push(pct);
    // Best percentage (raw marks are not comparable across exams), ties broken by raw score; a
    // terminated attempt is never the top one.
    const raw = r.finalScore || 0;
    if (outcome !== 'TERMINATED' && (pct > topPct || (pct === topPct && raw > topScore))) {
      top = r;
      topPct = pct;
      topScore = raw;
    }
  }
  const decided = passed + failed;
  return {
    attempts: rows.length,
    students: new Set(rows.map(r => r.studentId)).size,
    finals: finals.length,
    passed,
    failed,
    pending,
    terminated,
    passRate: decided > 0 ? Math.round((passed / decided) * 100) : null,
    avgPercent: percents.length ? Math.round(percents.reduce((a, b) => a + b, 0) / percents.length) : null,
    violations: rows.reduce((sum, r) => sum + (r.violationCount || 0), 0),
    top,
  };
};

/** Students assigned to an exam (directly or through a batch) and who among them never attempted. */
export const examRoster = (exam: Exam | undefined, students: Student[], results: ExamResultRecord[]) => {
  const assignedIds = new Set(exam?.assignedStudentIds || []);
  const assignedBatches = new Set((exam?.assignedBatchIds || []).map(Number));
  const hasAssignments = assignedIds.size > 0 || assignedBatches.size > 0;
  const eligible = students.filter(s => assignedIds.has(s.id) || s.batches.some(b => assignedBatches.has(b.id)));
  const attempted = new Set(results.filter(r => r.examId === exam?.id).map(r => r.studentId));
  const notAttempted = eligible.filter(s => !attempted.has(s.id)).sort((a, b) => a.fullName.localeCompare(b.fullName));
  return { eligible, notAttempted, hasAssignments, attemptedCount: eligible.length - notAttempted.length };
};

// ---------------------------------------------------------------------------------------------
// Violations: complete (paged), grouped into incidents, images loaded only when printed
// ---------------------------------------------------------------------------------------------

const VIOLATION_PAGE = 1000;
const VIOLATION_MAX_ROWS = 60000;

/**
 * Every incident for an exam, a student, or the whole company. Throws when the server cannot be
 * reached: a report must not print "no violations" because a request failed.
 */
export const fetchIncidents = async (filter: { examId?: string; studentId?: string } = {}): Promise<ReportViolation[]> => {
  const rows: ReportViolation[] = [];
  let firstPageHead: string | null = null;
  for (let offset = 0; offset < VIOLATION_MAX_ROWS; offset += VIOLATION_PAGE) {
    const params = new URLSearchParams({ limit: String(VIOLATION_PAGE), offset: String(offset), noSnapshots: '1' });
    if (filter.examId) params.set('examId', filter.examId);
    if (filter.studentId) params.set('studentId', filter.studentId);
    const data = await apiGet<{ violations: ReportViolation[] }>(`violations.php?${params.toString()}`);
    const page = Array.isArray(data?.violations) ? data.violations : [];
    if (page.length === 0) break;
    const head = String(page[0].id);
    // A server that ignores `offset` would hand back the first page again: stop instead of looping.
    if (offset > 0 && head === firstPageHead) break;
    if (offset === 0) firstPageHead = head;
    rows.push(...page);
    if (page.length < VIOLATION_PAGE) break;
  }
  return toIncidents(rows);
};

/**
 * Detector pings -> incidents. A 19-minute webcam failure belongs in a report once, with its
 * duration, not as 112 identical lines. The incident remembers which raw event carries its image.
 */
export const toIncidents = (raw: ReportViolation[]): ReportViolation[] => {
  const marked = raw.map(v => ({ ...v, snapshot: v.snapshot || (v.hasSnapshot ? `id:${v.id}` : null) }));
  return groupViolationEpisodes(marked).map(ep => {
    const snap = ep.snapshot ?? ep.first.snapshot ?? null;
    const isRef = typeof snap === 'string' && snap.startsWith('id:');
    return {
      ...ep.first,
      description: ep.description || ep.first.description,
      snapshot: isRef ? null : snap,
      snapshotId: isRef ? (snap as string).slice(3) : null,
      episodeCount: ep.count,
      episodeMs: ep.durationMs,
      counted: ep.counted,
      countingText: countingLabel(ep.counted, ep.warning, ep.reviewReason),
    };
  });
};

/** Evidence images come from candidates' browsers: only an inline image is ever put on a page. */
export const isImageDataUrl = (value: unknown): value is string =>
  typeof value === 'string' && /^data:image\/(png|jpe?g|webp|gif);base64,[A-Za-z0-9+/=\s]+$/.test(value);

/** Load the evidence images of the incidents about to be printed. Best effort: a report prints without them. */
export const loadSnapshots = async (incidents: ReportViolation[]): Promise<void> => {
  const need = incidents.filter(v => !v.snapshot && v.snapshotId);
  for (let i = 0; i < need.length; i += 100) {
    const chunk = need.slice(i, i + 100);
    try {
      const data = await apiGet<{ violations: ReportViolation[] }>(
        `violations.php?limit=500&ids=${chunk.map(v => encodeURIComponent(String(v.snapshotId))).join(',')}`
      );
      const byId = new Map<string, string | null>((data?.violations || []).map(v => [String(v.id), v.snapshot || null]));
      chunk.forEach(v => { v.snapshot = byId.get(String(v.snapshotId)) ?? null; });
    } catch {
      // images are optional
    }
  }
};

// Severity weights for an at-a-glance integrity score (100 = clean).
const VIOLATION_WEIGHTS: Record<string, number> = {
  IDENTITY_CHANGE: 16,
  PHONE_DETECTED: 14,
  MULTIPLE_FACES: 12,
  SUSPICIOUS_BEHAVIOR: 10, // AI-confirmed behaviour pattern: stronger than any single glance
  ANOMALY_OBJECT: 8,
  FULLSCREEN_EXIT: 6,
  TAB_SWITCH: 6,
  COPY_PASTE: 6,
  NO_FACE: 5,
  LOCATION_CHANGE: 5,
  AUDIO_DETECTED: 3,
  GAZE_AWAY: 2,
};

// Review-only entries that say nothing about conduct: a device problem, a reading under the time
// threshold, a lone unconfirmed sighting. They stay in the report as evidence but don't lower the score.
const NO_PENALTY_REVIEW_REASONS = new Set(['device', 'brief', 'unconfirmed', 'during_recovery']);

export const computeIntegrityScore = (vios: Array<{ type: string; metadata?: Record<string, any> | null }>): number => {
  let score = 100;
  vios.forEach(v => {
    if (NO_PENALTY_REVIEW_REASONS.has(String(v.metadata?.reviewReason ?? ''))) return;
    score -= (VIOLATION_WEIGHTS[v.type] ?? 4);
  });
  return Math.max(0, Math.min(100, Math.round(score)));
};

const integrityHex = (score: number): string => (score >= 80 ? '#067647' : score >= 55 ? '#b54708' : '#b42318');
const integrityRgb = (score: number): [number, number, number] => (score >= 80 ? [6, 118, 71] : score >= 55 ? [181, 71, 8] : [180, 35, 24]);

/** Plain-words name of a proctoring event (event-aware when the row's metadata is passed). */
export const violationLabel = (type: string, metadata?: Record<string, any> | null): string =>
  violationDisplayLabel(type, metadata);

const QUESTION_TYPE_LABELS: Record<string, string> = {
  MCQ: 'Multiple choice',
  TRUE_FALSE: 'True / false',
  YES_NO: 'Yes / no',
  MULTI_SELECT: 'Multi-select',
  FILL_BLANK: 'Fill in the blank',
  NUMERIC: 'Number',
  DATE: 'Date',
  TIME: 'Time',
  MATCHING: 'Matching',
  ORDERING: 'Ordering',
  DRAG_DROP: 'Drag and drop',
  SHORT_TEXT: 'Short answer',
  LONG_TEXT: 'Long answer',
  TEXT: 'Written answer',
};

export const questionTypeLabel = (type: string): string =>
  QUESTION_TYPE_LABELS[String(type || '').toUpperCase()] || violationLabel(type);

const sustainedNote = (v: ReportViolation): string => [
  (v.episodeCount ?? 1) > 1 && (v.episodeMs ?? 0) >= 1000
    ? `lasted ${formatEpisodeDuration(v.episodeMs || 0)}, ${v.episodeCount} detections`
    : '',
  v.countingText || '',
].filter(Boolean).join('; ');

const confidenceText = (v: ReportViolation): string =>
  v.confidence !== null && v.confidence !== undefined && Number.isFinite(Number(v.confidence))
    ? `${Math.round(Number(v.confidence) * 100)}%`
    : '-';

const bySession = (incidents: ReportViolation[]): Map<number, ReportViolation[]> => {
  const map = new Map<number, ReportViolation[]>();
  incidents.forEach(v => {
    if (v.sessionId === null || v.sessionId === undefined) return;
    const list = map.get(v.sessionId) || [];
    list.push(v);
    map.set(v.sessionId, list);
  });
  return map;
};

// ---------------------------------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------------------------------

// Spreadsheet apps run a cell that starts with = + - @ (or a tab/CR) as a formula. Names, free-text
// answers and feedback all flow into these files, so such cells get a leading apostrophe; plain
// numbers ("-1" marks) and the "-" placeholder are left alone.
const neutraliseCsvFormula = (str: string): string =>
  /^[=+\-@\t\r]/.test(str) && str !== '-' && !/^-?\d+(\.\d+)?%?$/.test(str) ? `'${str}` : str;

const csvEscape = (value: string | number | null | undefined): string => {
  if (value === null || value === undefined) return '';
  const str = neutraliseCsvFormula(String(value));
  return /[",\r\n]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
};

export const safeFileName = (value: string, fallback: string): string =>
  (value || '').replace(/[^\w\-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 80) || fallback;

export const fileStamp = (): string => new Date().toISOString().slice(0, 10);

const saveBlob = (blob: Blob, filename: string) => {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
};

export const downloadCsv = (filename: string, rows: Array<Array<string | number | null | undefined>>) => {
  const csv = rows.map(r => r.map(csvEscape).join(',')).join('\r\n');
  // BOM so Excel opens UTF-8 names correctly.
  saveBlob(new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8;' }), filename);
};

const findStudent = (data: ReportData, id: string) => data.students.find(s => s.id === id);
const findExam = (data: ReportData, id: string) => data.exams.find(e => e.id === id);
const batchNames = (s: Student | undefined): string => (s?.batches || []).map(b => b.name).join(', ');
const examTz = (exam: Exam | undefined): string => resolveExamTimezone(exam?.timezone);

// The results table download is an Excel file now: see resultSheets.ts (resultsSheet).

const answerOutcome = (a: ExamResultRecord['answers'][number]): string => {
  if (a.isCorrect === true) return 'Correct';
  if (a.isCorrect === false) return 'Incorrect';
  return a.awardedMarks === null || a.awardedMarks === undefined ? 'Pending' : 'Marked';
};

export const answerSheetCsvRows = (data: ReportData, r: ExamResultRecord): string[][] => {
  const exam = findExam(data, r.examId);
  const student = findStudent(data, r.studentId);
  const tz = examTz(exam);
  const rows: string[][] = [
    ['Exam', exam?.title || r.examId],
    ['Student', student?.fullName || r.studentId],
    ['Registration ID', student?.registrationId || ''],
    ['Attempt', attemptText(r)],
    ['Status', r.status],
    ['Result', OUTCOME_LABEL[outcomeOf(r)]],
    // Not "18 / 25": Excel opens that as the date 18-Jan... or Nov-60.
    ['Score', scoreText(r).replace(' / ', ' out of ')],
    ['Percent', percentText(r)],
    ['Started', formatScheduleShort(r.startTime, tz)],
    ['Finished', r.endTime ? formatScheduleShort(r.endTime, tz) : ''],
    ['Time Taken', timeTakenText(r)],
    ['Violations', String(r.violationCount ?? 0)],
    [],
    ['Q#', 'Question', 'Type', 'Answer', 'Correct Answer', 'Marks', 'Awarded', 'Correct?', 'Time Spent (s)'],
  ];
  r.answers.forEach((a, idx) => {
    const { answerText, correctText } = formatResultAnswer(a);
    rows.push([
      String(idx + 1),
      a.questionText,
      String(a.questionType || ''),
      answerText === '—' ? '' : answerText,
      correctText === '—' ? '' : correctText,
      String(a.marks),
      a.awardedMarks === null || a.awardedMarks === undefined ? '' : String(a.awardedMarks),
      a.isCorrect === null || a.isCorrect === undefined ? '' : (a.isCorrect ? 'Yes' : 'No'),
      a.timeSpentSec === null || a.timeSpentSec === undefined ? '' : String(a.timeSpentSec),
    ]);
  });
  return rows;
};

export const notAttemptedCsvRows = (
  list: Student[],
  reasons: Record<string, { reason: string; lastActivity: number | null }>,
  tz: string,
  fallbackReason: string,
): string[][] => [
  ['Name', 'Registration ID', 'Email', 'Batch', 'Face ID Enrolled', 'Reason', 'Last Activity', 'Mobile'],
  ...list.map(s => {
    const last = reasons[s.id]?.lastActivity;
    return [
      s.fullName,
      s.registrationId,
      s.email || '',
      batchNames(s),
      s.enrolled ? 'Yes' : 'No',
      reasons[s.id]?.reason || fallbackReason,
      last ? formatScheduleShort(last, tz) : '',
      s.mobile ? `+${s.mobile}` : '',
    ];
  }),
];

// ---------------------------------------------------------------------------------------------
// Roster
// ---------------------------------------------------------------------------------------------

export interface RosterRow {
  student: Student;
  exams: number;
  attempts: number;
  avg: number | null;
  passed: number;
  violations: number;
}

/**
 * One line per student. Violations come from the results themselves (incidents per attempt, counted
 * by the server), so nothing is cut off at "the newest 2000 events" and no images are downloaded
 * just to count them.
 */
export const rosterRows = (data: ReportData): RosterRow[] => {
  const byStudent = new Map<string, ExamResultRecord[]>();
  data.results.forEach(r => {
    const list = byStudent.get(r.studentId) || [];
    list.push(r);
    byStudent.set(r.studentId, list);
  });
  return data.students.map(student => {
    const rs = byStudent.get(student.id) || [];
    const finals = rs.filter(isFinalAttempt);
    const percents = finals.map(resultPercent).filter((x): x is number => x !== null);
    return {
      student,
      exams: finals.length,
      attempts: rs.length,
      avg: percents.length ? Math.round(percents.reduce((a, b) => a + b, 0) / percents.length) : null,
      passed: finals.filter(r => outcomeOf(r) === 'PASS').length,
      violations: rs.reduce((sum, r) => sum + (r.violationCount || 0), 0),
    };
  }).sort((a, b) => (b.violations - a.violations) || ((b.avg ?? -1) - (a.avg ?? -1)) || a.student.fullName.localeCompare(b.student.fullName));
};

export const rosterCsvRows = (rows: RosterRow[]): string[][] => [
  ['Name', 'Registration ID', 'Email', 'Batch', 'Face ID Enrolled', 'Attempts', 'Avg Score %', 'Passed', 'Violations', 'Exams Attempted', 'Mobile'],
  ...rows.map(r => [
    r.student.fullName,
    r.student.registrationId,
    r.student.email || '',
    batchNames(r.student),
    r.student.enrolled ? 'Yes' : 'No',
    String(r.attempts),
    r.avg === null ? '' : String(r.avg),
    // Not "1/3": Excel opens that as the date 1-Mar.
    `${r.passed} of ${r.exams}`,
    String(r.violations),
    String(r.exams),
    r.student.mobile ? `+${r.student.mobile}` : '',
  ]),
];

// ---------------------------------------------------------------------------------------------
// Printable (HTML) reports
// ---------------------------------------------------------------------------------------------

export const escapeHtml = (value: unknown): string => String(value ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;');

const PRINT_STYLE = `
  * { box-sizing: border-box; }
  body { font-family: Arial, Helvetica, sans-serif; margin: 24px; color: #101828; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  h1 { margin: 0; font-size: 22px; }
  h2 { font-size: 14px; margin: 22px 0 10px; color: #344054; page-break-after: avoid; break-after: avoid; }
  h2 small { font-weight: 400; color: #667085; font-size: 11px; }
  .brand { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; border-bottom: 3px solid #1a73e8; padding-bottom: 14px; }
  .brand .org { font-weight: 700; color: #1a73e8; text-align: right; white-space: nowrap; }
  .sub { color: #667085; font-size: 12px; margin-top: 4px; overflow-wrap: anywhere; }
  .grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px; margin: 18px 0; }
  .metric { border: 1px solid #d8e0ef; border-radius: 8px; padding: 10px; background: #f8faff; page-break-inside: avoid; break-inside: avoid; }
  /* Direct children only: a pill inside the value must not pick up the label's styling. */
  .metric > span { display: block; font-size: 9px; text-transform: uppercase; color: #667085; letter-spacing: 1px; }
  .metric > strong { display: block; font-size: 20px; margin-top: 4px; }
  .metric > em { display: block; font-style: normal; font-size: 9px; color: #667085; margin-top: 3px; }
  table { width: 100%; border-collapse: collapse; font-size: 10px; }
  thead { display: table-header-group; }
  tr { page-break-inside: avoid; break-inside: avoid; }
  /* Narrow columns keep whole words ("Completed", not "Comp / leted"); only free text may break anywhere. */
  th, td { border: 1px solid #d8e0ef; padding: 6px; vertical-align: top; text-align: left; overflow-wrap: break-word; }
  th { background: #eef2ff; color: #344054; text-transform: uppercase; font-size: 8px; letter-spacing: .06em; white-space: nowrap; }
  td.c, th.c { text-align: center; }
  td.nowrap { white-space: nowrap; }
  td.wrap { overflow-wrap: anywhere; min-width: 110px; }
  .bar-row { display: grid; grid-template-columns: 170px 1fr 36px; gap: 8px; align-items: center; font-size: 10px; margin: 7px 0; page-break-inside: avoid; break-inside: avoid; }
  .bar { height: 8px; border-radius: 999px; background: #edf1f8; overflow: hidden; }
  .bar i { display: block; height: 100%; border-radius: 999px; background: #1a73e8; }
  .bar-row strong { text-align: right; }
  .snap { width: 240px; max-width: 100%; height: auto; max-height: 140px; object-fit: contain; background: #0f172a; border-radius: 4px; border: 1px solid #d8e0ef; display: block; }
  .muted { color: #98a2b3; }
  .risk { color: #b42318; font-weight: 700; }
  .ok { color: #067647; font-weight: 700; }
  .warn { color: #b54708; font-weight: 700; }
  .pill { display: inline-block; padding: 3px 10px; border-radius: 999px; font-weight: 700; color: #fff; font-size: 14px; }
  .note { font-size: 10px; color: #667085; margin: 8px 0 0; }
  .dossier { page-break-after: always; break-after: page; }
  .dossier:last-child { page-break-after: auto; break-after: auto; }
  .toolbar { display: flex; align-items: center; gap: 12px; margin: -8px 0 18px; padding: 10px 12px; border: 1px solid #d2e3fc; background: #e8f0fe; border-radius: 8px; font-size: 12px; color: #174ea6; }
  .toolbar button { font: inherit; font-weight: 700; padding: 7px 14px; border: 0; border-radius: 6px; background: #1a73e8; color: #fff; cursor: pointer; }
  @page { margin: 12mm; }
  @media print { body { margin: 0; } .toolbar { display: none; } }
`;

const PRINT_TOOLBAR = `
  <div class="toolbar">
    <button type="button" onclick="window.print()">Print / Save as PDF</button>
    <span>To keep a file, choose &ldquo;Save as PDF&rdquo; as the printer in the print window.</span>
  </div>`;

export const wrapPrintDocument = (title: string, body: string): string => `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8" /><title>${escapeHtml(title)}</title><style>${PRINT_STYLE}</style></head>
  <body>${PRINT_TOOLBAR}${body}</body>
</html>`;

export interface ReportWindow {
  /** Put the finished report in the window and start printing once its images are in. */
  show: (html: string) => void;
  /** Close the window (the report could not be built). */
  close: () => void;
}

/**
 * Open the window a report will appear in. Call this straight from the click, BEFORE loading any
 * data: a browser only allows a new window for a few seconds after the click, so opening it once the
 * data had arrived got large reports blocked as pop-ups. Returns null when the browser blocked it.
 */
export const openReportWindow = (title: string): ReportWindow | null => {
  const win = window.open('', '_blank');
  if (!win) return null;
  win.document.open();
  win.document.write(`<!doctype html><html lang="en"><head><meta charset="utf-8" /><title>${escapeHtml(title)}</title></head>
    <body style="font-family:Arial,Helvetica,sans-serif;margin:48px;color:#344054">
      <p style="font-size:15px;font-weight:700;margin:0 0 6px">Preparing the report&hellip;</p>
      <p style="font-size:13px;margin:0;color:#667085">This window fills in by itself. Large reports can take a moment.</p>
    </body></html>`);
  win.document.close();

  return {
    show: (html: string) => {
      win.document.open();
      win.document.write(html);
      win.document.close();
      let printed = false;
      const print = () => {
        if (printed) return;
        printed = true;
        try {
          win.focus();
          win.print();
        } catch {
          // the window was closed before it could print
        }
      };
      // Printing straight away used to leave evidence images blank: wait for them (4 s at most).
      const pending = Array.from(win.document.images || []).filter(img => !img.complete);
      if (pending.length === 0) {
        window.setTimeout(print, 250);
        return;
      }
      let left = pending.length;
      const settled = () => { left -= 1; if (left <= 0) window.setTimeout(print, 100); };
      pending.forEach(img => {
        img.addEventListener('load', settled, { once: true });
        img.addEventListener('error', settled, { once: true });
      });
      window.setTimeout(print, 4000);
    },
    close: () => {
      try {
        win.close();
      } catch {
        // already closed
      }
    },
  };
};

const brandBlock = (title: string, lines: string[], orgName?: string): string => `
  <div class="brand">
    <div>
      <h1>${escapeHtml(title)}</h1>
      ${lines.filter(Boolean).map(line => `<div class="sub">${line}</div>`).join('')}
    </div>
    <div class="org">${escapeHtml(orgName || 'LSC')}</div>
  </div>`;

const generatedLine = (): string => `Generated ${escapeHtml(new Date().toLocaleString())}`;

const metric = (label: string, value: string | number, hint = '', tone = ''): string =>
  `<div class="metric"><span>${escapeHtml(label)}</span><strong${tone ? ` class="${tone}"` : ''}>${escapeHtml(value)}</strong>${hint ? `<em>${escapeHtml(hint)}</em>` : ''}</div>`;

const distributionBars = (incidents: ReportViolation[]): string => {
  const counts = new Map<string, number>();
  incidents.forEach(v => counts.set(v.type, (counts.get(v.type) || 0) + 1));
  const max = Math.max(1, ...Array.from(counts.values()));
  return Array.from(counts.entries()).sort((a, b) => b[1] - a[1]).map(([type, count]) => `
    <div class="bar-row">
      <span>${escapeHtml(violationLabel(type))}</span>
      <div class="bar"><i style="width:${Math.max(4, (count / max) * 100)}%"></i></div>
      <strong>${count}</strong>
    </div>`).join('');
};

const snapshotCell = (v: ReportViolation): string =>
  isImageDataUrl(v.snapshot) ? `<img class="snap" src="${escapeHtml(v.snapshot)}" alt="Evidence image" />` : '<span class="muted">-</span>';

const typeCell = (v: ReportViolation): string => {
  const note = sustainedNote(v);
  return `${escapeHtml(violationLabel(v.type, v.metadata))}${note ? ` <span class="muted">(${escapeHtml(note)})</span>` : ''}`;
};

const outcomeCell = (r: ExamResultRecord): string => {
  const outcome = outcomeOf(r);
  if (outcome === 'PASS') return '<span class="ok">PASS</span>';
  if (outcome === 'PENDING') return '<span class="muted">PENDING</span>';
  return `<span class="risk">${outcome === 'TERMINATED' ? 'FAIL (terminated)' : 'FAIL'}</span>`;
};

const statusText = (r: ExamResultRecord): string => (r.status === 'TERMINATED' ? 'Terminated' : r.status === 'COMPLETED' ? 'Completed' : 'In progress');

const percentOrDash = (value: number | null): string => (value === null ? '-' : `${value}%`);

/** "9 Oct 2026, 6:49 pm" in the given timezone: the compact form report tables use. */
const shortDateTime = (epoch: number, tz: string): string => {
  if (!epoch) return '-';
  return new Date(epoch).toLocaleString('en-GB', {
    day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true, timeZone: tz,
  });
};

/** "36% (5 / 14)" */
const scoreCell = (r: ExamResultRecord): string => {
  const pct = resultPercent(r);
  return pct === null ? '-' : `<strong>${pct}%</strong> <span class="muted">(${escapeHtml(scoreText(r))})</span>`;
};

// ---- Overall (enterprise) report ------------------------------------------------------------

export interface OverallReport {
  generatedAt: number;
  dateFilter: { from: string; to: string } | null;
  summary: {
    exams: number; students: number; sessions: number; completed: number; terminated: number;
    violations: number; completionRate: number; passRate: number; avgPercent: number;
  };
  byExam: Array<{ id: string; title: string; status: string; attempts: number; completed: number; terminated: number; passed: number; passRate: number; avgPercent: number; violations: number }>;
  byBatch: Array<{ id: number; name: string; students: number; attempts: number; completed: number; terminated: number; passed: number; passRate: number; avgPercent: number; violations: number }>;
  byStudent: Array<{ id: string; name: string; registrationId: string; batch?: string | null; attempts: number; completed: number; terminated: number; passed: number; passRate: number; avgPercent: number; violations: number }>;
  violationsByType: Array<{ type: string; count: number }>;
  violationTimeline: Array<{ date: string; count: number }>;
  recentViolations: Array<{ id: number; sessionId: number; examTitle: string; studentName: string; registrationId: string; batch?: string | null; timestamp: number; type: string; description: string }>;
}

export type FeedbackRow = SessionFeedback & { examTitle?: string; studentName?: string; registrationId?: string; batch?: string | null };

/** Feedback inside the report's date range (the feedback list itself is not date-filtered). */
export const feedbackInRange = (feedback: FeedbackRow[], range: { from: string; to: string } | null): FeedbackRow[] => {
  if (!range) return feedback;
  const from = Date.parse(`${range.from}T00:00:00`);
  const to = Date.parse(`${range.to}T23:59:59.999`);
  return feedback.filter(f => (!Number.isFinite(from) || f.createdAt >= from) && (!Number.isFinite(to) || f.createdAt <= to));
};

const cappedHeading = (title: string, shown: number, total: number, what: string): string =>
  `<h2>${escapeHtml(title)}${total > shown ? ` <small>(${shown} of ${total} ${escapeHtml(what)})</small>` : ''}</h2>`;

const tableOrEmpty = (head: string[], rows: string[], empty: string, centered: number[] = []): string => `
  <table>
    <thead><tr>${head.map((h, i) => `<th${centered.includes(i) ? ' class="c"' : ''}>${escapeHtml(h)}</th>`).join('')}</tr></thead>
    <tbody>${rows.length ? rows.join('') : `<tr><td colspan="${head.length}" class="muted">${escapeHtml(empty)}</td></tr>`}</tbody>
  </table>`;

export const buildOverallReportHtml = (report: OverallReport, feedback: FeedbackRow[], orgName?: string): string => {
  const scopedFeedback = feedbackInRange(feedback, report.dateFilter);
  const exams = report.byExam.slice(0, 200);
  const batches = report.byBatch.slice(0, 200);
  const studentsShown = report.byStudent.slice(0, 50);
  const violationsShown = report.recentViolations.slice(0, 50);
  const feedbackShown = scopedFeedback.slice(0, 30);
  const maxType = Math.max(1, ...report.violationsByType.map(v => v.count));
  const bars = report.violationsByType.map(item => `
    <div class="bar-row">
      <span>${escapeHtml(violationLabel(item.type))}</span>
      <div class="bar"><i style="width:${Math.max(4, (item.count / maxType) * 100)}%"></i></div>
      <strong>${item.count}</strong>
    </div>`).join('');
  const period = report.dateFilter
    ? `Period: ${escapeHtml(report.dateFilter.from)} to ${escapeHtml(report.dateFilter.to)}`
    : 'Period: all dates';

  const body = `
    ${brandBlock('Overall Results Report', [period, `Generated ${escapeHtml(new Date(report.generatedAt).toLocaleString())}`], orgName)}
    <div class="grid">
      ${metric('Exams', report.summary.exams)}
      ${metric('Students', report.summary.students)}
      ${metric('Sessions', report.summary.sessions)}
      ${metric('Completion', `${report.summary.completionRate}%`, `${report.summary.completed} completed, ${report.summary.terminated} terminated`)}
      ${metric('Pass Rate', `${report.summary.passRate}%`, 'of completed attempts')}
      ${metric('Average Score', `${report.summary.avgPercent}%`, 'of completed attempts')}
      ${metric('Terminated', report.summary.terminated, '', report.summary.terminated > 0 ? 'risk' : '')}
      ${metric('Violations', report.summary.violations, 'incidents', report.summary.violations > 0 ? 'risk' : '')}
    </div>
    <p class="note">This report counts every attempt. Pass rate and average score are over completed attempts; terminated attempts are counted separately.</p>
    <h2>Violations by Type</h2>
    ${bars || '<p class="muted">No violations recorded.</p>'}
    ${cappedHeading('Exams', exams.length, report.byExam.length, 'exams')}
    ${tableOrEmpty(['Exam', 'Status', 'Attempts', 'Completed', 'Terminated', 'Pass Rate', 'Avg Score', 'Violations'], exams.map(item => `
      <tr><td class="wrap">${escapeHtml(item.title)}</td><td>${escapeHtml(item.status)}</td><td class="c">${item.attempts}</td><td class="c">${item.completed}</td><td class="c">${item.terminated}</td><td class="c">${item.passRate}%</td><td class="c">${item.avgPercent}%</td><td class="c${item.violations > 0 ? ' risk' : ''}">${item.violations}</td></tr>`), 'No exams found.', [2, 3, 4, 5, 6, 7])}
    ${cappedHeading('Batches', batches.length, report.byBatch.length, 'batches')}
    ${tableOrEmpty(['Batch', 'Students', 'Attempts', 'Completed', 'Terminated', 'Pass Rate', 'Avg Score', 'Violations'], batches.map(item => `
      <tr><td>${escapeHtml(item.name)}</td><td class="c">${item.students}</td><td class="c">${item.attempts}</td><td class="c">${item.completed}</td><td class="c">${item.terminated}</td><td class="c">${item.passRate}%</td><td class="c">${item.avgPercent}%</td><td class="c${item.violations > 0 ? ' risk' : ''}">${item.violations}</td></tr>`), 'No batches found.', [1, 2, 3, 4, 5, 6, 7])}
    ${cappedHeading('Students With Most Violations', studentsShown.length, report.byStudent.length, 'students')}
    ${tableOrEmpty(['Student', 'Registration', 'Batch', 'Attempts', 'Pass Rate', 'Avg Score', 'Violations'], studentsShown.map(item => `
      <tr><td>${escapeHtml(item.name)}</td><td>${escapeHtml(item.registrationId)}</td><td>${escapeHtml(item.batch || '-')}</td><td class="c">${item.attempts}</td><td class="c">${item.passRate}%</td><td class="c">${item.avgPercent}%</td><td class="c${item.violations > 0 ? ' risk' : ''}">${item.violations}</td></tr>`), 'No student activity yet.', [3, 4, 5, 6])}
    ${cappedHeading('Latest Violations', violationsShown.length, report.recentViolations.length, 'most recent')}
    ${tableOrEmpty(['Time', 'Type', 'Student', 'Exam', 'Description'], violationsShown.map(item => `
      <tr><td class="nowrap">${escapeHtml(new Date(item.timestamp).toLocaleString())}</td><td>${escapeHtml(violationLabel(item.type))}</td><td>${escapeHtml(item.studentName)}${item.registrationId ? ` <span class="muted">${escapeHtml(item.registrationId)}</span>` : ''}</td><td class="wrap">${escapeHtml(item.examTitle)}</td><td class="wrap">${escapeHtml(item.description)}</td></tr>`), 'No violations recorded.')}
    <p class="note">Times in this table are in this computer's local time.</p>
    ${cappedHeading('Student Feedback', feedbackShown.length, scopedFeedback.length, 'most recent')}
    ${tableOrEmpty(['Time', 'Student', 'Batch', 'Exam', 'Rating', 'Comment'], feedbackShown.map(item => `
      <tr><td class="nowrap">${escapeHtml(new Date(item.createdAt).toLocaleString())}</td><td>${escapeHtml(item.studentName || item.studentId)}</td><td>${escapeHtml(item.batch || '-')}</td><td class="wrap">${escapeHtml(item.examTitle || item.examId)}</td><td class="c">${escapeHtml(item.rating)}/5</td><td class="wrap">${escapeHtml(item.comment || '')}</td></tr>`), 'No feedback submitted.', [4])}`;

  return wrapPrintDocument('Overall Results Report', body);
};

// ---- Student dossier ------------------------------------------------------------------------

const formatEnrolledAt = (value: string | number | null | undefined): string => {
  if (value === null || value === undefined || value === '') return '';
  const asNumber = Number(value);
  const date = Number.isFinite(asNumber) && String(value).trim() !== '' && asNumber > 0
    ? new Date(asNumber < 1e12 ? asNumber * 1000 : asNumber)
    // MySQL "YYYY-MM-DD HH:MM:SS" is UTC on this platform.
    : new Date(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(String(value)) ? `${String(value).replace(' ', 'T')}Z` : String(value));
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
};

/** One student's dossier as a <div class="dossier"> (the single and combined exports share it). */
export const buildDossierSection = (data: ReportData, studentId: string, incidentsInput: ReportViolation[], timelineCap: number): string => {
  const student = findStudent(data, studentId);
  const incidents = [...incidentsInput].sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
  const studentResults = data.results
    .filter(r => r.studentId === studentId)
    .sort((a, b) => (a.startTime || 0) - (b.startTime || 0));
  const summary = summarizeResults(studentResults);
  const integrity = computeIntegrityScore(incidents);

  const attemptRows = studentResults.map(r => {
    const exam = findExam(data, r.examId);
    return `
      <tr>
        <td class="wrap">${escapeHtml(exam?.title || r.examId)}</td>
        <td class="c nowrap">${escapeHtml(attemptText(r))}</td>
        <td class="c nowrap">${outcomeCell(r)}</td>
        <td class="c nowrap">${scoreCell(r)}</td>
        <td class="c${(r.violationCount || 0) > 0 ? ' risk' : ''}">${r.violationCount ?? 0}</td>
        <td class="nowrap">${escapeHtml(shortDateTime(r.startTime, examTz(exam)))}</td>
        <td class="nowrap">${escapeHtml(timeTakenText(r) || '-')}</td>
      </tr>`;
  });

  const shown = incidents.slice(0, timelineCap);
  const timelineRows = shown.map(v => {
    const exam = v.examId ? findExam(data, v.examId) : undefined;
    return `
      <tr>
        <td class="nowrap">${escapeHtml(shortDateTime(v.timestamp, examTz(exam)))}</td>
        <td>${typeCell(v)}</td>
        <td class="wrap">${escapeHtml(exam?.title || v.examId || '-')}</td>
        <td class="c">${confidenceText(v)}</td>
        <td class="wrap">${escapeHtml(v.description || '')}</td>
        <td>${snapshotCell(v)}</td>
      </tr>`;
  });

  const identity = [student?.fullName || studentId, student?.registrationId, student?.email, student?.mobile ? `+${student.mobile}` : '']
    .filter(Boolean).map(escapeHtml).join(' &middot; ');
  const enrolledOn = formatEnrolledAt(student?.enrolledAt);
  const faceId = student?.enrolled ? `Enrolled${enrolledOn ? ` (${escapeHtml(enrolledOn)})` : ''}` : 'Not enrolled';

  return `
    <div class="dossier">
      ${brandBlock('Student Proctoring Dossier', [
        identity,
        `Batch: ${escapeHtml(batchNames(student) || '-')} &middot; Face ID: ${faceId} &middot; ${generatedLine()}`,
      ], data.orgName)}
      <div class="grid">
        ${metric('Exams Attempted', summary.finals, summary.attempts > summary.finals ? `${summary.attempts} attempts in all` : '')}
        ${metric('Passed', `${summary.passed}/${summary.finals}`, 'latest attempt of each exam')}
        ${metric('Average Score', percentOrDash(summary.avgPercent))}
        ${metric('Terminated Attempts', studentResults.filter(r => r.status === 'TERMINATED').length)}
        ${metric('Violations', incidents.length, 'incidents', incidents.length > 0 ? 'risk' : '')}
        <div class="metric"><span>Integrity Score</span><strong><span class="pill" style="background:${integrityHex(integrity)}">${integrity}/100</span></strong></div>
      </div>
      <h2>Exam Attempts</h2>
      ${tableOrEmpty(['Exam', 'Attempt', 'Result', 'Score', 'Violations', 'Started', 'Time taken'], attemptRows, 'No attempts recorded.', [1, 2, 3, 4])}
      <h2>Violations by Type</h2>
      ${distributionBars(incidents) || '<p class="muted">No violations recorded for this student.</p>'}
      ${cappedHeading('Integrity Timeline', shown.length, incidents.length, 'latest incidents')}
      ${tableOrEmpty(['Time', 'Type', 'Exam', 'Confidence', 'Description', 'Evidence'], timelineRows, 'No violations recorded.', [3])}
      <p class="note">Times are shown in each exam's own timezone. A sustained problem is listed once, with how long it lasted.</p>
    </div>`;
};

// ---- Exam report ----------------------------------------------------------------------------

export interface QuestionAnalyticsRow {
  questionId: string;
  questionText: string;
  questionType: string;
  marks: number;
  attempts: number;
  gradedAttempts: number;
  correctRate: number;
  difficulty: number;
  avgAwardedMarks: number;
  avgTimeSec: number;
  discrimination: number;
}

const ratePercent = (value: number): string => `${Math.round((Number(value) || 0) * 100)}%`;

export const buildExamReportHtml = (
  data: ReportData,
  exam: Exam,
  incidents: ReportViolation[],
  analytics: QuestionAnalyticsRow[],
  feedback: FeedbackRow[],
): string => {
  const tz = examTz(exam);
  const examResults = data.results
    .filter(r => r.examId === exam.id)
    .sort((a, b) => {
      const an = findStudent(data, a.studentId)?.fullName || a.studentId;
      const bn = findStudent(data, b.studentId)?.fullName || b.studentId;
      return an.localeCompare(bn) || (a.startTime || 0) - (b.startTime || 0);
    });
  const summary = summarizeResults(examResults);
  const roster = examRoster(exam, data.students, data.results);
  const examFeedback = feedback.filter(f => f.examId === exam.id);
  const ratings = examFeedback.map(f => Number(f.rating)).filter(n => Number.isFinite(n) && n > 0);
  const avgRating = ratings.length ? (ratings.reduce((a, b) => a + b, 0) / ratings.length).toFixed(1) : null;
  const incidentsBySession = bySession(incidents);

  const resultRows = examResults.map(r => {
    const student = findStudent(data, r.studentId);
    const own = incidentsBySession.get(r.sessionId) || [];
    // The fetched incidents and the result's own count agree; the result's count is the fallback.
    const count = own.length || (r.violationCount ?? 0);
    const final = isFinalAttempt(r);
    return `
      <tr${final ? '' : ' class="muted"'}>
        <td>${escapeHtml(student?.fullName || r.studentId)}</td>
        <td class="nowrap">${escapeHtml(student?.registrationId || '')}</td>
        <td>${escapeHtml(batchNames(student) || '-')}</td>
        <td class="c nowrap">${escapeHtml(attemptText(r))}${final ? '' : ' (earlier)'}</td>
        <td class="c nowrap">${outcomeCell(r)}</td>
        <td class="c nowrap">${scoreCell(r)}</td>
        <td class="c${count > 0 ? ' risk' : ''}">${count}</td>
        <td class="c">${computeIntegrityScore(own)}</td>
        <td class="nowrap">${escapeHtml(shortDateTime(r.startTime, tz))}</td>
      </tr>`;
  });

  const notAttemptedRows = roster.notAttempted.slice(0, 500).map(s => `
    <tr><td>${escapeHtml(s.fullName)}</td><td class="nowrap">${escapeHtml(s.registrationId)}</td><td>${escapeHtml(batchNames(s) || '-')}</td><td class="wrap">${escapeHtml(s.email || '-')}</td><td class="nowrap">${s.mobile ? `+${escapeHtml(s.mobile)}` : '-'}</td></tr>`);

  const analyticsRows = analytics.map((q, idx) => `
    <tr>
      <td class="c">${idx + 1}</td>
      <td class="wrap">${escapeHtml(q.questionText)}</td>
      <td class="nowrap">${escapeHtml(questionTypeLabel(q.questionType))}</td>
      <td class="c">${q.attempts}</td>
      <td class="c">${ratePercent(q.correctRate)}</td>
      <td class="c">${ratePercent(q.difficulty)}</td>
      <td class="c">${Math.round(Number(q.avgTimeSec) || 0)}s</td>
    </tr>`);

  const logShown = [...incidents].sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0)).slice(0, 60);
  const violationRows = logShown.map(v => {
    const student = v.studentId ? findStudent(data, v.studentId) : undefined;
    return `
      <tr>
        <td class="nowrap">${escapeHtml(shortDateTime(v.timestamp, tz))}</td>
        <td>${escapeHtml(student?.fullName || v.studentId || '-')}</td>
        <td>${typeCell(v)}</td>
        <td class="c">${confidenceText(v)}</td>
        <td class="wrap">${escapeHtml(v.description || '')}</td>
        <td>${snapshotCell(v)}</td>
      </tr>`;
  });

  const feedbackRows = examFeedback.map(f => {
    const student = findStudent(data, f.studentId);
    const part = (n: number | null | undefined) => (n ? `${n}/5` : '-');
    return `
      <tr>
        <td class="nowrap">${escapeHtml(shortDateTime(f.createdAt, tz))}</td>
        <td>${escapeHtml(student?.fullName || f.studentName || f.studentId)}</td>
        <td class="c">${part(f.rating)}</td>
        <td class="c">${part(f.clarityRating)}</td>
        <td class="c">${part(f.platformRating)}</td>
        <td class="wrap">${escapeHtml(f.comment || '')}</td>
      </tr>`;
  });

  const schedule = exam.startTime && exam.endTime
    ? `${escapeHtml(formatDateTimeInZone(exam.startTime, tz))} to ${escapeHtml(formatDateTimeInZone(exam.endTime, tz))}`
    : '';
  const facts = [
    exam.status ? `Status: ${escapeHtml(exam.status)}` : '',
    exam.durationMinutes ? `Duration: ${exam.durationMinutes} min` : '',
    exam.passPercent !== undefined && exam.passPercent !== null ? `Pass mark: ${exam.passPercent}%` : '',
  ].filter(Boolean).join(' &middot; ');

  const body = `
    ${brandBlock('Exam Report', [
      `<strong>${escapeHtml(exam.title || exam.id)}</strong>`,
      facts,
      schedule ? `Window: ${schedule}` : '',
      `Times in ${escapeHtml(timezoneName(tz))} &middot; ${generatedLine()}`,
    ], data.orgName)}
    <div class="grid">
      ${roster.hasAssignments ? metric('Assigned Students', roster.eligible.length, `${roster.notAttempted.length} did not attempt`) : ''}
      ${metric('Students Attempted', summary.students, summary.attempts > summary.finals ? `${summary.attempts} attempts in all` : '')}
      ${metric('Passed', summary.passed, 'latest attempt', 'ok')}
      ${metric('Failed', summary.failed, summary.terminated > 0 ? `incl. ${summary.terminated} terminated` : '', summary.failed > 0 ? 'risk' : '')}
      ${summary.pending > 0 ? metric('Pending Grading', summary.pending, 'no result yet', 'warn') : ''}
      ${metric('Pass Rate', percentOrDash(summary.passRate), 'of graded students')}
      ${metric('Average Score', percentOrDash(summary.avgPercent))}
      ${metric('Violations', incidents.length, 'incidents', incidents.length > 0 ? 'risk' : '')}
      ${metric('Feedback', examFeedback.length, avgRating ? `average ${avgRating}/5` : '')}
    </div>

    <h2>Student Results</h2>
    ${tableOrEmpty(['Student', 'Reg. ID', 'Batch', 'Attempt', 'Result', 'Score', 'Violations', 'Integrity', 'Started'], resultRows, 'No attempts recorded for this exam.', [3, 4, 5, 6, 7])}
    <p class="note">A student's result is their latest attempt. Earlier attempts are listed in grey and are not counted in the figures above.</p>

    ${roster.hasAssignments ? `
      ${cappedHeading('Did Not Attempt', notAttemptedRows.length, roster.notAttempted.length, 'students')}
      ${tableOrEmpty(['Student', 'Reg. ID', 'Batch', 'Email', 'Mobile'], notAttemptedRows, 'Every assigned student attempted this exam.')}` : ''}

    <h2>Question Analytics</h2>
    ${tableOrEmpty(['#', 'Question', 'Type', 'Answered', 'Correct', 'Difficulty', 'Avg Time'], analyticsRows, 'No analytics available.', [0, 3, 4, 5, 6])}

    <h2>Violations by Type</h2>
    ${distributionBars(incidents) || '<p class="muted">No violations recorded for this exam.</p>'}

    ${cappedHeading('Violation Log', logShown.length, incidents.length, 'latest incidents')}
    ${tableOrEmpty(['Time', 'Student', 'Type', 'Confidence', 'Description', 'Evidence'], violationRows, 'No violations recorded.', [3])}

    <h2>Student Feedback</h2>
    ${tableOrEmpty(['Time', 'Student', 'Overall', 'Clarity', 'Platform', 'Comment'], feedbackRows, 'No feedback submitted.', [2, 3, 4])}`;

  return wrapPrintDocument(`Exam Report - ${exam.title || exam.id}`, body);
};

// ---- Roster report --------------------------------------------------------------------------

export const buildRosterReportHtml = (data: ReportData, rows: RosterRow[]): string => {
  const enrolled = data.students.filter(s => s.enrolled).length;
  const flagged = rows.filter(r => r.violations > 0).length;
  const averages = rows.map(r => r.avg).filter((x): x is number => x !== null);
  const cohortAvg = averages.length ? Math.round(averages.reduce((a, b) => a + b, 0) / averages.length) : null;
  const active = rows.filter(r => r.attempts > 0).length;

  const bodyRows = rows.map(r => `
    <tr>
      <td>${escapeHtml(r.student.fullName)}</td>
      <td class="nowrap">${escapeHtml(r.student.registrationId)}</td>
      <td>${escapeHtml(batchNames(r.student) || '-')}</td>
      <td class="c">${r.student.enrolled ? 'Yes' : 'No'}</td>
      <td class="c">${r.exams}</td>
      <td class="c">${r.attempts}</td>
      <td class="c">${percentOrDash(r.avg)}</td>
      <td class="c">${r.exams > 0 ? `${r.passed}/${r.exams}` : '-'}</td>
      <td class="c${r.violations > 0 ? ' risk' : ''}">${r.violations}</td>
    </tr>`);

  const body = `
    ${brandBlock('Student Roster Report', [`${data.students.length} students &middot; ${generatedLine()}`], data.orgName)}
    <div class="grid">
      ${metric('Students', data.students.length, `${active} have attempted an exam`)}
      ${metric('Face ID Enrolled', `${enrolled}/${data.students.length}`)}
      ${metric('Average Score', percentOrDash(cohortAvg), 'mean of student averages')}
      ${metric('Students With Violations', flagged, '', flagged > 0 ? 'risk' : '')}
    </div>
    ${tableOrEmpty(['Name', 'Reg. ID', 'Batch', 'Face ID', 'Exams', 'Attempts', 'Avg Score', 'Passed', 'Violations'], bodyRows, 'No students found.', [3, 4, 5, 6, 7, 8])}
    <p class="note">Average and Passed use each exam's latest attempt. Violations are incidents across all of the student's attempts.</p>`;

  return wrapPrintDocument('Student Roster Report', body);
};

// ---- Answer sheet ---------------------------------------------------------------------------

export const buildAnswerSheetHtml = (data: ReportData, r: ExamResultRecord): string => {
  const exam = findExam(data, r.examId);
  const student = findStudent(data, r.studentId);
  const tz = examTz(exam);
  const outcome = outcomeOf(r);

  const rows = r.answers.map((a, idx) => {
    const { answerText, correctText } = formatResultAnswer(a);
    const awarded = a.awardedMarks === null || a.awardedMarks === undefined ? '-' : trimNumber(a.awardedMarks);
    const verdict = answerOutcome(a);
    const tone = verdict === 'Correct' ? 'ok' : verdict === 'Incorrect' ? 'risk' : 'muted';
    return `
      <tr>
        <td class="c">${idx + 1}</td>
        <td class="wrap">${escapeHtml(a.questionText)}</td>
        <td class="wrap">${answerText === '—' ? '<span class="muted">Not answered</span>' : escapeHtml(answerText)}</td>
        <td class="wrap">${correctText === '—' ? '<span class="muted">-</span>' : escapeHtml(correctText)}</td>
        <td class="c nowrap">${awarded} / ${a.marks}</td>
        <td class="c nowrap"><span class="${tone}">${verdict}</span></td>
      </tr>`;
  });

  const identity = [student?.fullName || r.studentId, student?.registrationId, batchNames(student)].filter(Boolean).map(escapeHtml).join(' &middot; ');
  const body = `
    ${brandBlock('Answer Sheet', [
      `<strong>${escapeHtml(exam?.title || r.examId)}</strong>`,
      identity,
      `Started ${escapeHtml(formatScheduleShort(r.startTime, tz))} &middot; ${generatedLine()}`,
    ], data.orgName)}
    <div class="grid">
      ${metric('Result', outcome === 'PASS' ? 'PASS' : outcome === 'PENDING' ? 'PENDING' : 'FAIL', outcome === 'TERMINATED' ? 'attempt terminated' : '', outcome === 'PASS' ? 'ok' : outcome === 'PENDING' ? 'warn' : 'risk')}
      ${metric('Score', scoreText(r), percentText(r))}
      ${metric('Attempt', attemptText(r), isFinalAttempt(r) ? 'counts as the final result' : 'an earlier attempt')}
      ${metric('Time Taken', timeTakenText(r) || '-', typeof r.answeredCount === 'number' ? `${r.answeredCount} questions answered` : '')}
    </div>
    ${r.status === 'TERMINATED' && r.terminationReason ? `<p class="note risk">Terminated: ${escapeHtml(r.terminationReason)}</p>` : ''}
    <h2>Answers</h2>
    ${tableOrEmpty(['#', 'Question', 'Answer', 'Correct Answer', 'Marks', 'Result'], rows, 'No answers recorded for this attempt.', [0, 4, 5])}`;

  return wrapPrintDocument(`Answer Sheet - ${safeFileName(exam?.title || 'exam', 'exam')} - ${safeFileName(student?.fullName || 'student', 'student')}`, body);
};

// ---------------------------------------------------------------------------------------------
// Per-student PDF (jsPDF), bundled into a ZIP by the Results screen
// ---------------------------------------------------------------------------------------------

const PDF_PRIMARY: [number, number, number] = [26, 115, 232];
const PDF_INK: [number, number, number] = [16, 24, 40];
const PDF_MUTED: [number, number, number] = [102, 112, 133];
const PDF_GREEN: [number, number, number] = [6, 118, 71];
const PDF_RED: [number, number, number] = [180, 35, 24];
const PDF_AMBER: [number, number, number] = [181, 71, 8];

// jsPDF's built-in fonts only know Latin-1. One character outside it (a curly quote pasted from Word,
// the rupee sign, an arrow) makes jsPDF write the WHOLE string as spaced-out gibberish, so every text
// that goes into a PDF passes through here first.
// Written as \u escapes on purpose: several of these characters are invisible or look like ASCII.
const PDF_CHAR_MAP: Record<string, string> = {
  // single quotes and primes
  '\u2018': "'", '\u2019': "'", '\u201A': "'", '\u201B': "'", '\u2032': "'",
  // double quotes
  '\u201C': '"', '\u201D': '"', '\u201E': '"', '\u2033': '"',
  // hyphens, dashes, minus
  '\u2010': '-', '\u2011': '-', '\u2012': '-', '\u2013': '-', '\u2014': '-', '\u2015': '-', '\u2212': '-',
  // ellipsis, bullets
  '\u2026': '...', '\u2022': '*', '\u25CF': '*', '\u25E6': '-',
  // arrows
  '\u2192': '->', '\u2190': '<-', '\u2194': '<->', '\u21D2': '=>',
  // comparison signs
  '\u2264': '<=', '\u2265': '>=', '\u2260': '!=', '\u2248': '~',
  // rupee, euro, trademark, Greek letters seen in question text
  '\u20B9': 'Rs.', '\u20AC': 'EUR ', '\u2122': '(TM)', '\u03C0': '(pi)', '\u0394': 'delta ', '\u03BC': 'u',
  // ticks and crosses
  '\u2713': 'yes', '\u2714': 'yes', '\u2717': 'no', '\u2718': 'no',
  // special spaces
  '\u00A0': ' ', '\u2002': ' ', '\u2003': ' ', '\u2009': ' ', '\u202F': ' ',
  // zero-width characters
  '\u200B': '', '\u200C': '', '\u200D': '', '\uFEFF': '',
};

export const pdfSafe = (value: unknown): string =>
  String(value ?? '').replace(/[^\x00-\xFF]/g, ch => PDF_CHAR_MAP[ch] ?? '?');

const outcomeRgb = (outcome: Outcome | 'NOT ATTEMPTED'): [number, number, number] =>
  outcome === 'PASS' ? PDF_GREEN : outcome === 'PENDING' || outcome === 'NOT ATTEMPTED' ? PDF_AMBER : PDF_RED;

/**
 * One student's report for one exam, drawn onto `doc` (a fresh jsPDF A4 document in points).
 * `incidents` are that student's incidents for this exam, with images already loaded.
 */
export const buildStudentExamPdf = (
  doc: any,
  autoTable: any,
  data: ReportData,
  studentId: string,
  exam: Exam,
  incidents: ReportViolation[],
  opts: { notAttemptedReason?: string } = {},
): void => {
  const tz = examTz(exam);
  const student = findStudent(data, studentId);
  const studentResults = data.results
    .filter(r => r.examId === exam.id && r.studentId === studentId)
    .sort((a, b) => (a.startTime || 0) - (b.startTime || 0));
  const sorted = [...incidents].sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
  const incidentsBySession = bySession(sorted);

  const pageW = doc.internal.pageSize.getWidth();
  const pageH = doc.internal.pageSize.getHeight();
  const margin = 40;
  const contentW = pageW - margin * 2;
  const bottom = pageH - 44; // keeps the footer line clear
  let y = 0;

  const tableEnd = (fallback: number): number => (doc.lastAutoTable?.finalY ?? fallback);
  /** Start a new page when fewer than `needed` points are left; returns the y to draw at. */
  const room = (needed: number): number => {
    if (y + needed > bottom) {
      doc.addPage();
      y = margin;
    }
    return y;
  };
  const heading = (text: string, gapBefore = 20) => {
    y += gapBefore;
    room(60); // never leave a heading alone at the foot of a page
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(11);
    doc.setTextColor(...PDF_INK);
    doc.text(pdfSafe(text), margin, y);
    y += 6;
  };
  const tableDefaults = { margin: { left: margin, right: margin, bottom: 44 } };

  // ---- Header ----
  doc.setFillColor(...PDF_PRIMARY);
  doc.rect(0, 0, pageW, 6, 'F');
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(18);
  doc.setTextColor(...PDF_INK);
  doc.text('Student Exam Report', margin, 34);
  doc.setFontSize(11);
  doc.setTextColor(...PDF_PRIMARY);
  doc.text(pdfSafe(data.orgName || 'LSC').slice(0, 40), pageW - margin, 32, { align: 'right' });
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(10);
  doc.setTextColor(...PDF_MUTED);
  // A long exam title wraps instead of running off the page.
  const titleLines: string[] = doc.splitTextToSize(pdfSafe(exam.title || exam.id), contentW).slice(0, 3);
  doc.text(titleLines, margin, 50);
  y = 50 + (titleLines.length - 1) * 12 + 13;
  doc.setFontSize(8.5);
  doc.text(pdfSafe(`Generated ${new Date().toLocaleString()} · Times in ${timezoneName(tz)}`), margin, y);
  y += 10;

  // ---- Identity ----
  autoTable(doc, {
    ...tableDefaults,
    startY: y,
    theme: 'plain',
    styles: { fontSize: 9, cellPadding: 3, textColor: PDF_INK, overflow: 'linebreak' },
    columnStyles: {
      0: { fontStyle: 'bold', textColor: PDF_MUTED, cellWidth: 80 },
      1: { cellWidth: contentW / 2 - 80 },
      2: { fontStyle: 'bold', textColor: PDF_MUTED, cellWidth: 80 },
      3: { cellWidth: contentW / 2 - 80 },
    },
    body: [
      ['Name', pdfSafe(student?.fullName || studentId), 'Registration', pdfSafe(student?.registrationId || '-')],
      ['Email', pdfSafe(student?.email || '-'), 'Batch', pdfSafe(batchNames(student) || '-')],
      ['Face ID', student?.enrolled ? 'Enrolled' : 'Not enrolled', 'Attempts', String(studentResults.length)],
    ],
  });
  y = tableEnd(y + 50);

  // ---- Summary: the latest attempt is the result ----
  const finalAttempt = studentResults.length ? studentResults[studentResults.length - 1] : null;
  const finalOutcome: Outcome | 'NOT ATTEMPTED' = finalAttempt ? outcomeOf(finalAttempt) : 'NOT ATTEMPTED';
  const integrity = computeIntegrityScore(sorted);
  const outcomeWord = finalOutcome === 'NOT ATTEMPTED' ? 'NOT ATTEMPTED'
    : finalOutcome === 'PASS' ? 'PASS'
    : finalOutcome === 'PENDING' ? 'PENDING'
    : finalOutcome === 'TERMINATED' ? 'FAIL (terminated)' : 'FAIL';
  autoTable(doc, {
    ...tableDefaults,
    startY: y + 8,
    head: [['Result', 'Score', 'Violations', 'Integrity']],
    body: [[
      outcomeWord,
      finalAttempt ? `${percentText(finalAttempt)}  (${scoreText(finalAttempt)})` : '-',
      String(sorted.length),
      `${integrity}/100`,
    ]],
    styles: { fontSize: 11, halign: 'center', cellPadding: 6, fontStyle: 'bold', textColor: PDF_INK },
    headStyles: { fillColor: [238, 242, 255], textColor: PDF_MUTED, fontSize: 8, halign: 'center' },
    didParseCell: (cell: any) => {
      if (cell.section !== 'body') return;
      if (cell.column.index === 0) cell.cell.styles.textColor = outcomeRgb(finalOutcome);
      if (cell.column.index === 3) cell.cell.styles.textColor = integrityRgb(integrity);
    },
  });
  y = tableEnd(y + 50);
  if (studentResults.length > 1) {
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8);
    doc.setTextColor(...PDF_MUTED);
    doc.text(`The result is the latest of ${studentResults.length} attempts.`, margin, y + 12);
    y += 12;
  }

  // ---- Attempts ----
  heading('Exam Attempts');
  if (studentResults.length === 0) {
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(10);
    doc.setTextColor(...PDF_AMBER);
    const lines: string[] = doc.splitTextToSize(
      pdfSafe(`This student was assigned the exam but did not attempt it.${opts.notAttemptedReason ? ` ${opts.notAttemptedReason}` : ''}`),
      contentW,
    );
    doc.text(lines, margin, y + 12);
    y += 12 + lines.length * 12;
  } else {
    autoTable(doc, {
      ...tableDefaults,
      startY: y,
      head: [['Attempt', 'Status', 'Score', 'Percent', 'Result', 'Violations', 'Started', 'Time taken']],
      body: studentResults.map(r => [
        attemptText(r),
        statusText(r),
        scoreText(r),
        percentText(r),
        outcomeOf(r) === 'PASS' ? 'PASS' : outcomeOf(r) === 'PENDING' ? 'PENDING' : 'FAIL',
        String((incidentsBySession.get(r.sessionId) || []).length || (r.violationCount ?? 0)),
        pdfSafe(formatDateTimeInZone(r.startTime, tz)),
        timeTakenText(r) || '-',
      ]),
      styles: { fontSize: 8.5, cellPadding: 4, overflow: 'linebreak' },
      headStyles: { fillColor: PDF_PRIMARY, textColor: [255, 255, 255], fontSize: 8 },
      alternateRowStyles: { fillColor: [248, 250, 255] },
      didParseCell: (cell: any) => {
        if (cell.section === 'body' && cell.column.index === 4) {
          cell.cell.styles.textColor = cell.cell.raw === 'PASS' ? PDF_GREEN : cell.cell.raw === 'PENDING' ? PDF_AMBER : PDF_RED;
          cell.cell.styles.fontStyle = 'bold';
        }
      },
    });
    y = tableEnd(y + 40);
    studentResults.filter(r => r.status === 'TERMINATED' && r.terminationReason).forEach(r => {
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(8);
      doc.setTextColor(...PDF_RED);
      const lines: string[] = doc.splitTextToSize(pdfSafe(`Attempt ${r.attemptIndex || 1} terminated: ${r.terminationReason}`), contentW);
      room(lines.length * 10 + 6);
      doc.text(lines, margin, y + 11);
      y += lines.length * 10 + 3;
    });
  }

  // ---- Answer sheet of each attempt ----
  studentResults.forEach(r => {
    if (!r.answers || r.answers.length === 0) return;
    heading(`Answer Sheet - Attempt ${attemptText(r)} (${scoreText(r)}, ${percentText(r)})`);
    autoTable(doc, {
      ...tableDefaults,
      startY: y,
      head: [['#', 'Question', 'Answer', 'Correct answer', 'Marks', 'Result']],
      body: r.answers.map((a, idx) => {
        const { answerText, correctText } = formatResultAnswer(a);
        const awarded = a.awardedMarks === null || a.awardedMarks === undefined ? '-' : trimNumber(a.awardedMarks);
        return [
          String(idx + 1),
          pdfSafe(a.questionText),
          answerText === '—' ? 'Not answered' : pdfSafe(answerText),
          correctText === '—' ? '-' : pdfSafe(correctText),
          `${awarded}/${a.marks}`,
          answerOutcome(a),
        ];
      }),
      styles: { fontSize: 8, cellPadding: 3, valign: 'top', overflow: 'linebreak' },
      headStyles: { fillColor: [238, 242, 255], textColor: PDF_MUTED, fontSize: 7.5 },
      columnStyles: {
        0: { cellWidth: 22, halign: 'center' },
        1: { cellWidth: contentW - 22 - 115 - 115 - 40 - 48 },
        2: { cellWidth: 115 },
        3: { cellWidth: 115 },
        4: { cellWidth: 40, halign: 'center' },
        5: { cellWidth: 48, halign: 'center' },
      },
      didParseCell: (cell: any) => {
        if (cell.section !== 'body') return;
        if (cell.column.index === 5) {
          cell.cell.styles.textColor = cell.cell.raw === 'Correct' ? PDF_GREEN : cell.cell.raw === 'Incorrect' ? PDF_RED : PDF_MUTED;
        }
        if (cell.column.index === 2 && cell.cell.raw === 'Not answered') cell.cell.styles.textColor = PDF_MUTED;
      },
    });
    y = tableEnd(y + 40);
  });

  // ---- Violations ----
  if (sorted.length > 0) {
    const typeCounts = new Map<string, number>();
    sorted.forEach(v => typeCounts.set(v.type, (typeCounts.get(v.type) || 0) + 1));
    heading('Proctoring Violations');
    autoTable(doc, {
      ...tableDefaults,
      startY: y,
      head: [['Type', 'Incidents']],
      body: Array.from(typeCounts.entries()).sort((a, b) => b[1] - a[1]).map(([t, c]) => [violationLabel(t), String(c)]),
      styles: { fontSize: 8.5, cellPadding: 4 },
      headStyles: { fillColor: PDF_RED, textColor: [255, 255, 255], fontSize: 8 },
      columnStyles: { 1: { cellWidth: 70, halign: 'center' } },
    });
    y = tableEnd(y + 30);

    const shown = sorted.slice(0, 60);
    y += 10;
    autoTable(doc, {
      ...tableDefaults,
      startY: y,
      head: [[`Time${sorted.length > shown.length ? ` (latest ${shown.length} of ${sorted.length})` : ''}`, 'Type', 'Conf.', 'Description']],
      body: shown.map(v => {
        const note = sustainedNote(v);
        return [
          pdfSafe(formatDateTimeInZone(v.timestamp, tz)),
          pdfSafe(violationLabel(v.type, v.metadata) + (note ? ` (${note})` : '')),
          confidenceText(v),
          pdfSafe(v.description || '-'),
        ];
      }),
      styles: { fontSize: 7.5, cellPadding: 3, overflow: 'linebreak', valign: 'top' },
      headStyles: { fillColor: [238, 242, 255], textColor: PDF_MUTED, fontSize: 7.5 },
      columnStyles: { 0: { cellWidth: 105 }, 1: { cellWidth: 110 }, 2: { cellWidth: 34, halign: 'center' } },
    });
    y = tableEnd(y + 30);

    // Evidence images, two to a row: combined camera + screen evidence is wide (1280x480), so each
    // image is fitted into its cell keeping its own aspect ratio (older camera-only images are 4:3).
    const snaps = sorted.filter(v => isImageDataUrl(v.snapshot)).slice(0, 24);
    if (snaps.length > 0) {
      const cols = 2;
      const gap = 10;
      const imgW = (contentW - gap * (cols - 1)) / cols;
      const imgH = imgW * 0.45;
      const rowH = imgH + 18;
      y += 20;
      // Keep the heading with its first row of images.
      if (y + 16 + rowH > bottom) { doc.addPage(); y = margin; }
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(11);
      doc.setTextColor(...PDF_INK);
      doc.text('Evidence Images', margin, y);
      y += 10;
      snaps.forEach((v, i) => {
        const col = i % cols;
        if (col === 0 && i > 0) y += rowH;
        if (col === 0 && y + rowH > bottom) { doc.addPage(); y = margin; }
        const x = margin + col * (imgW + gap);
        const src = String(v.snapshot);
        const m = /^data:image\/(\w+);/.exec(src);
        let fmt = (m ? m[1] : 'jpeg').toUpperCase();
        if (fmt === 'JPG') fmt = 'JPEG';
        try {
          let dw = imgW;
          let dh = imgH;
          try {
            const props = doc.getImageProperties(src);
            const scale = Math.min(imgW / Math.max(1, props.width), imgH / Math.max(1, props.height));
            dw = props.width * scale;
            dh = props.height * scale;
          } catch {
            // unknown size: fill the cell
          }
          doc.addImage(src, fmt, x + (imgW - dw) / 2, y + (imgH - dh) / 2, dw, dh);
        } catch {
          doc.setDrawColor(226, 232, 240);
          doc.rect(x, y, imgW, imgH);
        }
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(6.5);
        doc.setTextColor(...PDF_MUTED);
        doc.text(pdfSafe(`${violationLabel(v.type, v.metadata)} · ${formatDateTimeInZone(v.timestamp, tz)}${v.countingText ? ` · ${v.countingText}` : ''}`).slice(0, 110), x, y + imgH + 8);
      });
      y += rowH;
    }
  }

  // ---- Footer on every page ----
  const pageCount = doc.internal.getNumberOfPages();
  const footerLeft: string = doc.splitTextToSize(pdfSafe(`${student?.fullName || studentId} · ${exam.title || ''}`), contentW - 80)[0] || '';
  for (let p = 1; p <= pageCount; p++) {
    doc.setPage(p);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7);
    doc.setTextColor(...PDF_MUTED);
    doc.text(footerLeft, margin, pageH - 18);
    doc.text(`Page ${p} of ${pageCount}`, pageW - margin, pageH - 18, { align: 'right' });
  }
};
