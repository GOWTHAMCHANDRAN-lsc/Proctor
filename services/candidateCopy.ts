/**
 * What the CANDIDATE reads when a proctoring event is shown to them (toast and warning card): one
 * friendly, second-person line per event type. Display only — the description recorded with the
 * event (the evidence text admins see) is unchanged, and nothing here affects detection, counting
 * or limits.
 *
 * Kept in one table so the same event always reads the same way (e.g. the two different
 * "left the exam" texts for a hidden tab and for focus on another app are now one message).
 */

const TYPE_COPY: Record<string, string> = {
  TAB_SWITCH: 'You left the exam window. Please stay on this page until you submit.',
  FULLSCREEN_EXIT: 'You left fullscreen. Please return to fullscreen to continue.',
  COPY_PASTE: 'Copying, pasting, printing and screenshots are turned off during this exam.',
  NO_FACE: "We can't see your face. Please stay in front of the camera.",
  MULTIPLE_FACES: 'Someone else seems to be in view. Please make sure you are alone.',
  GAZE_AWAY: 'Please keep your eyes on the screen.',
  AUDIO_DETECTED: 'We heard talking near your microphone. Please keep the room quiet.',
  PHONE_DETECTED: 'A phone seems to be in view. Please put it away.',
  ANOMALY_OBJECT: "An item that isn't allowed seems to be in view. Please remove it.",
  IDENTITY_CHANGE: "We couldn't confirm it's you on camera. Please face the camera in good light.",
  LOCATION_CHANGE: 'Your location seems to have changed during the exam.',
  SUSPICIOUS_BEHAVIOR: 'Please keep your attention on the exam.',
};

const EVENT_COPY: Record<string, string> = {
  camera_disconnected: 'Your camera was disconnected. Please reconnect it and refresh the page.',
  microphone_disconnected: 'Your microphone was disconnected. Please reconnect it and refresh the page.',
  screen_share_stopped: 'Screen sharing stopped. The exam is paused until you share your entire screen again.',
  camera_feed_blank: 'Your camera picture is blank or covered. Please check your camera.',
};

/** The candidate-facing line for an event; falls back to the recorded description. */
export const candidateViolationMessage = (
  type: string,
  metadata?: Record<string, any> | null,
  fallback = '',
): string => {
  const event = typeof metadata?.event === 'string' ? (metadata.event as string) : '';
  if (event && EVENT_COPY[event]) return EVENT_COPY[event];
  return TYPE_COPY[String(type || '').toUpperCase()] || fallback;
};

// Headings on the candidate's warning card: neutral, never accusatory (the admin labels in
// violationLabels.ts say e.g. "Person may not match the candidate").
const TITLE_OVERRIDES: Record<string, string> = {
  IDENTITY_CHANGE: 'Face check',
  SUSPICIOUS_BEHAVIOR: 'Attention check',
  LOCATION_CHANGE: 'Location check',
  ANOMALY_OBJECT: 'Item in view',
};

/** Candidate-facing heading for an event: the shared label unless it reads as an accusation. */
export const candidateViolationTitle = (type: string, adminLabel: string): string =>
  TITLE_OVERRIDES[String(type || '').toUpperCase()] || adminLabel;
