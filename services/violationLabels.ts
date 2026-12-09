/**
 * Plain-words names for proctoring events, shared by the exam page (evidence caption) and every
 * admin evidence screen, so "TAB_SWITCH" reads the same — and readable — everywhere.
 *
 * The stored `type` is constrained by the database enum, so device problems (camera unplugged,
 * screen sharing stopped) travel as an existing type plus `metadata.event`. The event wins over the
 * type when naming an incident: a camera that was unplugged is not "Face not visible".
 */

const TYPE_LABELS: Record<string, string> = {
  TAB_SWITCH: 'Left the exam window',
  NO_FACE: 'Face not visible',
  MULTIPLE_FACES: 'Another person in view',
  GAZE_AWAY: 'Looking away from the screen',
  AUDIO_DETECTED: 'Talking detected',
  FULLSCREEN_EXIT: 'Left fullscreen',
  COPY_PASTE: 'Copy / paste or print attempt',
  PHONE_DETECTED: 'Mobile phone in view',
  ANOMALY_OBJECT: 'Unauthorized item in view',
  LOCATION_CHANGE: 'Location changed',
  IDENTITY_CHANGE: 'Person may not match the candidate',
  SUSPICIOUS_BEHAVIOR: 'Suspicious behaviour pattern',
};

const EVENT_LABELS: Record<string, string> = {
  tab_hidden: 'Switched to another tab or app',
  tab_hidden_brief: 'Exam tab hidden briefly',
  window_blur: 'Exam window lost focus (another app)',
  fullscreen_exit: 'Left fullscreen',
  fullscreen_exit_brief: 'Left fullscreen briefly',
  camera_disconnected: 'Camera disconnected',
  microphone_disconnected: 'Microphone disconnected',
  screen_share_stopped: 'Screen sharing stopped',
  camera_feed_blank: 'Camera picture blank or covered',
  phone_unconfirmed: 'Possible phone (not confirmed)',
};

const REVIEW_REASON_LABELS: Record<string, string> = {
  device: 'Device / connection problem — not counted',
  ambiguous: 'AI reading for review — not counted',
  brief: 'Under the time threshold — not counted',
  unconfirmed: 'Seen only briefly — not counted',
  during_recovery: 'While reconnecting a device — not counted',
  policy: 'Recorded for review — not counted',
};

const humanize = (type: string): string => {
  const text = String(type || '').replace(/_/g, ' ').toLowerCase();
  return text.charAt(0).toUpperCase() + text.slice(1);
};

/** Plain-words name of one event / incident. */
export const violationDisplayLabel = (type: string, metadata?: Record<string, any> | null): string => {
  const event = typeof metadata?.event === 'string' ? (metadata.event as string) : '';
  if (event && EVENT_LABELS[event]) return EVENT_LABELS[event];
  return TYPE_LABELS[String(type || '').toUpperCase()] || humanize(type);
};

/** Why an incident was kept for review only (never counted toward a violation limit). */
export const reviewReasonLabel = (reason: string | null | undefined): string =>
  reason ? (REVIEW_REASON_LABELS[reason] || 'For review only — not counted') : 'For review only — not counted';

/** "Counted · warning 2 of 3" / "For review only" / '' (legacy event, unknown). */
export const countingLabel = (
  counted: boolean | null | undefined,
  warning?: { count: number; limit: number } | null,
  reviewReason?: string | null,
): string => {
  if (counted === true) return warning ? `Counted · warning ${warning.count} of ${warning.limit}` : 'Counted toward limit';
  if (counted === false) return reviewReasonLabel(reviewReason);
  return '';
};
