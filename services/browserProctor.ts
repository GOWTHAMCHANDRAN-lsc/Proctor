/**
 * In-browser proctoring analysis — a line-by-line TypeScript port of python_ai/main.py's /analyze
 * (v7.0: FaceLandmarker + blendshapes, adaptive head-pose gaze, EfficientDet phone/objects with
 * the headset/watch geometry gates, temporal smoothing and the "virtual proctor" layer).
 *
 * It produces the SAME result object (field names, types and semantics) as the server, so the
 * violation pipeline in ExamTake.tsx consumes either engine unchanged. Every tunable below is a
 * copy of the Python constant of the same name; keep them in sync if the server ones change.
 *
 * Deliberate differences from the server (all documented in the result):
 *  - Identity (SFace) is NOT computed here: identityMatch is null and descriptor is [] — exactly
 *    what the server returns when no enrolled template is sent. The page checks identity on the
 *    server separately (see services/proctorEngine.ts).
 *  - The object detector runs on a subset of frames (the caller decides). A frame analysed without
 *    objects reports no phone / objects and leaves the object smoothing windows untouched, i.e. it
 *    is not an object reading at all (rather than a "nothing seen" reading).
 *  - The object model is EfficientDet-Lite0 (the server uses Lite2): 4.6 MB vs 23 MB and ~54 ms vs
 *    ~195 ms per frame in wasm, but LESS SENSITIVE — on one test frame Lite2 found a phone (0.69)
 *    that Lite0 did not. Same COCO labels, same score thresholds. To trade download/CPU for recall,
 *    copy efficientdet_lite2.tflite next to it and change OBJECT_MODEL.
 *
 * The MediaPipe runtime is loaded lazily (dynamic import + self-hosted wasm/models under
 * /mediapipe/), so none of it is in the main bundle and nothing loads for unproctored exams.
 */
import type {
  FaceLandmarker as FaceLandmarkerT,
  ObjectDetector as ObjectDetectorT,
  FaceLandmarkerResult,
  ObjectDetectorResult,
  NormalizedLandmark,
  Category,
} from '@mediapipe/tasks-vision';
import type { AnalyzeResult } from './aiProctor';

// ── Object classes we care about ──────────────────────────────────────────────
const PHONE_LABELS = new Set(['cell phone', 'mobile phone']);
const ANOMALY_LABELS: Record<string, string> = {
  book: 'a book or printed notes',
  laptop: 'a second laptop',
  tv: 'a second screen / monitor',
};

// ── Phone false-positive guards: headphones & wristwatches (see main.py) ─────
const PHONE_MIN_SCORE = 0.40;
const PHONE_FIRE_SCORE = 0.55;
const PHONE_MIN_ELONGATION = 1.60;
const PHONE_MIN_AREA_FRAC = 0.012;
const PHONE_HEAD_CONTAIN_MAX = 0.75;
const HEAD_PAD_FRAC = 0.20;

// ── Tunables ──────────────────────────────────────────────────────────────────
const BUFFER_LEN = 5;
const GAZE_YAW_MARGIN = 0.60;
const GAZE_WARMUP_FRAMES = 6;
const GAZE_PITCH_MARGIN = 0.28;
const BASELINE_NEAR = 0.10;
const BASELINE_EMA = 0.10;

// ── Blendshape (eye-tracking) tunables ────────────────────────────────────────
const EYE_GAZE_SIDE_MARGIN = 0.62;
const EYE_GAZE_DOWN_MARGIN = 0.75;
const EYE_CLOSED_MARGIN = 0.55;
const MOUTH_OPEN_MARGIN = 0.45;

// ── Virtual-proctor tunables ──────────────────────────────────────────────────
const GLANCE_MIN_SEC = 0.7;
const GLANCE_WINDOW_SEC = 60.0;
const GLANCE_REPEAT_N = 5;
const TALK_MIN_SEC = 2.0;
const TALK_WINDOW_SEC = 90.0;
const TALK_REPEAT_N = 3;
const ABSENCE_ALERT_SEC = 20.0;
const PHONE_LOOKDOWN_CORR_SEC = 12.0;
const PATTERN_COOLDOWN_SEC = 45.0;
const RISK_HALF_LIFE_SEC = 240.0;
const RISK_ADD_COOLDOWN_SEC = 8.0;
const RISK_WEIGHTS: Record<string, number> = {
  PHONE_DETECTED: 30.0,
  MULTIPLE_FACES: 25.0,
  IDENTITY_CHANGE: 25.0,
  ANOMALY_OBJECT: 15.0,
  NO_FACE: 10.0,
  GAZE_AWAY: 5.0,
};
const RISK_WEIGHT_PATTERN_HIGH = 22.0;
const RISK_WEIGHT_PATTERN_MEDIUM = 14.0;

/** Python's round(x, 3) for display values (half-even vs half-up differs only on exact ties). */
const r3 = (x: number): number => Math.round(x * 1000) / 1000;

/** Bounded FIFO with Python deque(maxlen=n) semantics. */
class Deque<T> {
  items: T[] = [];
  constructor(private readonly maxlen: number) {}
  push(v: T) {
    this.items.push(v);
    if (this.items.length > this.maxlen) this.items.shift();
  }
  clear() { this.items = []; }
  get length() { return this.items.length; }
}

type Violation = AnalyzeResult['violations'][number];

/** Per-session adaptive state — mirrors main.py SessionState (one per exam page). */
export class SessionState {
  faceCounts = new Deque<number>(BUFFER_LEN);
  gazeFlags = new Deque<boolean>(BUFFER_LEN);
  phoneFlags = new Deque<boolean>(BUFFER_LEN);
  eyesClosedFlags = new Deque<boolean>(BUFFER_LEN);
  mouthOpenFlags = new Deque<boolean>(BUFFER_LEN);
  anomalyFlags = new Deque<boolean>(BUFFER_LEN);
  yawBaseline: number | null = null;
  pitchBaseline: number | null = null;
  yawWarmup: number[] = [];
  pitchWarmup: number[] = [];
  // Virtual-proctor memory. Times are monotonic seconds (performance.now()/1000).
  awaySince: number | null = null;
  awayFrames = 0;
  awayDown = false;
  glanceEvents = new Deque<[number, number, boolean]>(40); // (end_ts, dur, was_down)
  lastLookdownTs = 0; // 0 = never (same falsy sentinel as the Python 0.0)
  absentSince: number | null = null;
  talkSince: number | null = null;
  talkEvents = new Deque<number>(20);
  riskEvents = new Deque<[number, number]>(200);
  riskLastAdd: Record<string, number> = {};
  patternLast: Record<string, number> = {};
  observations = new Deque<[number, string]>(8); // (epoch ms, text)
}

const monotonic = (): number => performance.now() / 1000;

// ── Head pose from face landmarks ─────────────────────────────────────────────
const faceArea = (lm: NormalizedLandmark[]): number => {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const p of lm) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  return Math.max(0, (maxX - minX) * (maxY - minY));
};

/** (people_count, primary_index) — size-aware count, as main.py _count_people. */
export const countPeople = (all: NormalizedLandmark[][]): [number, number] => {
  if (!all.length) return [0, 0];
  const areas = all.map(faceArea);
  let primary = 0;
  for (let i = 1; i < areas.length; i++) if (areas[i] > areas[primary]) primary = i;
  const primaryArea = areas[primary];
  let extra = 0;
  for (let i = 0; i < areas.length; i++) {
    if (i !== primary && areas[i] >= Math.max(0.010, primaryArea * 0.20)) extra++;
  }
  return [1 + extra, primary];
};

/** (yaw_ratio, pitch_ratio) from nose / cheeks / forehead / chin, as main.py _head_pose. */
export const headPose = (lm: NormalizedLandmark[]): [number, number] => {
  const nose = lm[1], rightCheek = lm[234], leftCheek = lm[454], forehead = lm[10], chin = lm[152];
  const dl = Math.abs(nose.x - rightCheek.x);
  const dr = Math.abs(leftCheek.x - nose.x);
  const denom = (dl + dr) || 1e-6;
  const yaw = (dr - dl) / denom;
  const faceH = Math.abs(chin.y - forehead.y) || 1e-6;
  const pitch = (nose.y - forehead.y) / faceH;
  return [yaw, pitch];
};

type EyeDir = 'left' | 'right' | 'down' | 'up' | 'center';

const blendshapeSignals = (cats: Category[]) => {
  const s: Record<string, number> = {};
  for (const c of cats) s[c.categoryName] = Number(c.score);
  const g = (k: string) => s[k] ?? 0;
  const lookLeft = (g('eyeLookOutRight') + g('eyeLookInLeft')) / 2;
  const lookRight = (g('eyeLookOutLeft') + g('eyeLookInRight')) / 2;
  const lookDown = (g('eyeLookDownLeft') + g('eyeLookDownRight')) / 2;
  const lookUp = (g('eyeLookUpLeft') + g('eyeLookUpRight')) / 2;
  // max(dirs, key=dirs.get): first maximum in insertion order wins ties.
  const dirs: Array<[Exclude<EyeDir, 'center'>, number]> = [['left', lookLeft], ['right', lookRight], ['down', lookDown], ['up', lookUp]];
  let [eyeDir, eyeMag] = dirs[0];
  for (const [d, v] of dirs) if (v > eyeMag) { eyeDir = d; eyeMag = v; }
  const eyeAway = lookLeft > EYE_GAZE_SIDE_MARGIN || lookRight > EYE_GAZE_SIDE_MARGIN || lookDown > EYE_GAZE_DOWN_MARGIN;
  const blink = (g('eyeBlinkLeft') + g('eyeBlinkRight')) / 2;
  const jaw = g('jawOpen');
  return {
    eyeAway,
    eyeMag: r3(eyeMag),
    eyeDir: (eyeMag > 0.25 ? eyeDir : 'center') as EyeDir,
    eyesClosed: blink > EYE_CLOSED_MARGIN,
    mouthOpen: jaw > MOUTH_OPEN_MARGIN,
    jawOpen: r3(jaw),
  };
};

// ── Object-box geometry ───────────────────────────────────────────────────────
type Box = [number, number, number, number];

const headBoxPx = (lm: NormalizedLandmark[], w: number, h: number, pad = HEAD_PAD_FRAC): Box => {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const p of lm) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  const x1 = minX * w, x2 = maxX * w, y1 = minY * h, y2 = maxY * h;
  const dx = (x2 - x1) * pad, dy = (y2 - y1) * pad;
  return [x1 - dx, y1 - dy, x2 + dx, y2 + dy];
};

const containment = (box: Box, region: Box): number => {
  const [bx1, by1, bx2, by2] = box;
  const [rx1, ry1, rx2, ry2] = region;
  const area = Math.max(0, bx2 - bx1) * Math.max(0, by2 - by1);
  if (area <= 0) return 0;
  const iw = Math.max(0, Math.min(bx2, rx2) - Math.max(bx1, rx1));
  const ih = Math.max(0, Math.min(by2, ry2) - Math.max(by1, ry1));
  return (iw * ih) / area;
};

const phoneBoxReason = (
  b: { originX: number; originY: number; width: number; height: number },
  frameW: number, frameH: number, headBox: Box | null,
): string | null => {
  const bw = Number(b.width), bh = Number(b.height);
  if (bw <= 0 || bh <= 0) return 'degenerate';
  if (Math.max(bw, bh) / Math.min(bw, bh) < PHONE_MIN_ELONGATION) return 'not-elongated';
  if (bw * bh < PHONE_MIN_AREA_FRAC * frameW * frameH) return 'too-small';
  if (headBox) {
    const x1 = Number(b.originX), y1 = Number(b.originY);
    if (containment([x1, y1, x1 + bw, y1 + bh], headBox) >= PHONE_HEAD_CONTAIN_MAX) return 'worn-on-head';
  }
  return null;
};

const sustained = (flags: Deque<boolean>, needFrac = 0.6): [boolean, number] => {
  if (!flags.length) return [false, 0];
  const frac = flags.items.filter(Boolean).length / flags.length;
  return [flags.length >= 2 && frac >= needFrac, frac];
};

// ── Virtual proctor ───────────────────────────────────────────────────────────
const observe = (st: SessionState, text: string) => {
  const wall = Date.now();
  const last = st.observations.items[st.observations.length - 1];
  if (last && last[1] === text) {
    st.observations.items[st.observations.length - 1] = [wall, text];
    return;
  }
  st.observations.push([wall, text]);
};

const patternReady = (st: SessionState, now: number, name: string): boolean => {
  if (now - (st.patternLast[name] ?? -Infinity) < PATTERN_COOLDOWN_SEC) return false;
  st.patternLast[name] = now;
  return true;
};

const addRisk = (st: SessionState, now: number, key: string, weight: number) => {
  if (now - (st.riskLastAdd[key] ?? -Infinity) < RISK_ADD_COOLDOWN_SEC) return;
  st.riskLastAdd[key] = now;
  st.riskEvents.push([now, weight]);
};

const riskScore = (st: SessionState, now: number): number => {
  let total = 0;
  for (const [ts, w] of st.riskEvents.items) total += w * Math.pow(0.5, (now - ts) / RISK_HALF_LIFE_SEC);
  return Math.min(100, total);
};

const virtualProctor = (
  st: SessionState, now: number,
  a: { faceCount: number; awayRaw: boolean; eyeDir: EyeDir; pitchDown: boolean; mouthOpen: boolean; phoneDetected: boolean },
  violations: Violation[],
): NonNullable<AnalyzeResult['proctor']> => {
  // 1) Gaze episodes
  if (a.faceCount === 1 && a.awayRaw) {
    if (st.awaySince === null) {
      st.awaySince = now;
      st.awayFrames = 0;
      st.awayDown = false;
    }
    st.awayFrames += 1;
    if (a.eyeDir === 'down' || a.pitchDown) st.awayDown = true;
  } else if (st.awaySince !== null) {
    const dur = now - st.awaySince;
    if (st.awayFrames >= 2 && dur >= GLANCE_MIN_SEC) {
      st.glanceEvents.push([now, dur, st.awayDown]);
      if (st.awayDown) st.lastLookdownTs = now;
    }
    st.awaySince = null;
    st.awayFrames = 0;
    st.awayDown = false;
  }

  // 2) Repeated glances
  const recent = st.glanceEvents.items.filter(g => now - g[0] <= GLANCE_WINDOW_SEC);
  if (recent.length >= GLANCE_REPEAT_N && patternReady(st, now, 'repeated_glances')) {
    const downHeavy = recent.filter(g => g[2]).length >= Math.max(2, Math.floor(recent.length / 2));
    const severity = downHeavy ? 'high' : 'medium';
    const desc = `Candidate repeatedly glanced ${downHeavy ? 'down' : 'away from the screen'} `
      + `${recent.length} times in the last minute`
      + (downHeavy ? ' — consistent with reading notes or using a device below the camera.'
        : ' — possible reference to unauthorized material.');
    violations.push({
      type: 'SUSPICIOUS_BEHAVIOR',
      description: desc,
      confidence: r3(Math.min(0.95, 0.6 + 0.05 * recent.length)),
      metadata: { severity, pattern: 'repeated_glances', count: recent.length, windowSec: Math.trunc(GLANCE_WINDOW_SEC) },
    });
    addRisk(st, now, 'pattern:repeated_glances', severity === 'high' ? RISK_WEIGHT_PATTERN_HIGH : RISK_WEIGHT_PATTERN_MEDIUM);
    observe(st, `Glanced ${downHeavy ? 'down' : 'away'} ${recent.length}× in the last minute`);
  }

  // 3) Extended absence
  if (a.faceCount === 0) {
    if (st.absentSince === null) st.absentSince = now;
    const absentFor = now - st.absentSince;
    if (absentFor >= ABSENCE_ALERT_SEC && patternReady(st, now, 'extended_absence')) {
      violations.push({
        type: 'SUSPICIOUS_BEHAVIOR',
        description: `Candidate has been away from the camera for ${Math.trunc(absentFor)} seconds.`,
        confidence: 0.9,
        metadata: { severity: 'high', pattern: 'extended_absence', absentSec: Math.trunc(absentFor) },
      });
      addRisk(st, now, 'pattern:extended_absence', RISK_WEIGHT_PATTERN_HIGH);
      observe(st, `Away from camera for ${Math.trunc(absentFor)}s`);
    }
  } else {
    st.absentSince = null;
  }

  // 4) Talking while alone
  if (a.faceCount === 1 && a.mouthOpen) {
    if (st.talkSince === null) st.talkSince = now;
  } else if (st.talkSince !== null) {
    if (now - st.talkSince >= TALK_MIN_SEC) st.talkEvents.push(now);
    st.talkSince = null;
  }
  const recentTalk = st.talkEvents.items.filter(t => now - t <= TALK_WINDOW_SEC);
  if (recentTalk.length >= TALK_REPEAT_N && patternReady(st, now, 'talking_alone')) {
    violations.push({
      type: 'SUSPICIOUS_BEHAVIOR',
      description: 'Candidate appears to be talking repeatedly while alone in frame — possible communication with someone off-camera.',
      confidence: 0.8,
      metadata: { severity: 'medium', pattern: 'talking_alone', episodes: recentTalk.length, windowSec: Math.trunc(TALK_WINDOW_SEC) },
    });
    addRisk(st, now, 'pattern:talking_alone', RISK_WEIGHT_PATTERN_MEDIUM);
    observe(st, 'Talking while alone in frame');
  }

  // 5) Phone right after a look-down
  if (a.phoneDetected && st.lastLookdownTs
      && now - st.lastLookdownTs <= PHONE_LOOKDOWN_CORR_SEC
      && patternReady(st, now, 'phone_after_lookdown')) {
    violations.push({
      type: 'SUSPICIOUS_BEHAVIOR',
      description: 'A phone appeared in frame moments after the candidate looked down — likely active phone use.',
      confidence: 0.92,
      metadata: { severity: 'high', pattern: 'phone_after_lookdown' },
    });
    addRisk(st, now, 'pattern:phone_after_lookdown', RISK_WEIGHT_PATTERN_HIGH);
    observe(st, 'Phone seen right after looking down');
  }

  // 6) Risk accounting for base detections
  for (const v of violations) {
    const vtype = v.type || '';
    if (vtype in RISK_WEIGHTS) {
      addRisk(st, now, vtype, RISK_WEIGHTS[vtype]);
      if (vtype === 'PHONE_DETECTED') observe(st, 'Phone visible in frame');
      else if (vtype === 'MULTIPLE_FACES') observe(st, 'Second person in frame');
      else if (vtype === 'IDENTITY_CHANGE') observe(st, 'Person may not match enrolled candidate');
    }
  }

  const score = riskScore(st, now);
  const level = score >= 60 ? 'high' : score >= 30 ? 'medium' : 'low';
  const obs = st.observations.items.slice(-4).map(([ts, text]) => ({ ts: Math.trunc(ts), text }));
  return {
    risk: Math.round(score),
    level,
    note: obs.length ? obs[obs.length - 1].text : null,
    observations: obs,
  };
};

/**
 * Port of main.py _analyze_frame for a session (st is always present in the browser).
 * `objects` is null when the object detector was not run on this frame.
 */
export const analyzeDetections = (
  st: SessionState,
  faces: Pick<FaceLandmarkerResult, 'faceLandmarks' | 'faceBlendshapes'>,
  objects: Pick<ObjectDetectorResult, 'detections'> | null,
  w: number,
  h: number,
): AnalyzeResult => {
  const [faceCount, primaryIdx] = countPeople(faces.faceLandmarks);
  st.faceCounts.push(faceCount);

  const violations: Violation[] = [];
  let lookingAway = false;
  let headYaw = 0;
  let headPitch = 0;
  let eyesClosed = false;
  let mouthOpen = false;
  let eyeDir: EyeDir = 'center';
  let eyeMag = 0;
  let gazeSource: 'head' | 'none' = 'none';
  let awayRaw = false;
  let pitchDown = false;

  if (faceCount === 0) {
    const emptyRun = st.faceCounts.length >= 3 && st.faceCounts.items.every(c => c === 0);
    if (emptyRun) {
      violations.push({
        type: 'NO_FACE',
        description: 'No face detected in the camera frame.',
        confidence: 0.92,
        metadata: { severity: 'medium' },
      });
    }
    st.gazeFlags.clear();
  } else if (faceCount >= 2) {
    violations.push({
      type: 'MULTIPLE_FACES',
      description: `${faceCount} people detected in frame. Only the candidate is allowed.`,
      confidence: 0.95,
      metadata: { severity: 'high', faceCount },
    });
  }

  if (faceCount >= 1) {
    const landmarks = faces.faceLandmarks[primaryIdx];
    [headYaw, headPitch] = headPose(landmarks);

    let eyesClosedRaw = false;
    let mouthOpenRaw = false;
    const bs = faces.faceBlendshapes;
    if (bs && bs.length && primaryIdx < bs.length) {
      const sig = blendshapeSignals(bs[primaryIdx].categories);
      eyesClosedRaw = sig.eyesClosed;
      mouthOpenRaw = sig.mouthOpen;
      eyeDir = sig.eyeDir;
      eyeMag = sig.eyeMag;
    }

    let yawDev = 0;
    let pitchDev = 0;
    let gazeFrac = 0;
    if (st.yawBaseline === null) {
      st.yawWarmup.push(headYaw);
      st.pitchWarmup.push(headPitch);
      if (st.yawWarmup.length >= GAZE_WARMUP_FRAMES) {
        const ys = [...st.yawWarmup].sort((x, y) => x - y);
        const ps = [...st.pitchWarmup].sort((x, y) => x - y);
        st.yawBaseline = ys[Math.floor(ys.length / 2)];
        st.pitchBaseline = ps[Math.floor(ps.length / 2)];
      }
      pitchDown = false;
      awayRaw = false;
      st.gazeFlags.push(false);
      lookingAway = false;
      gazeFrac = 0;
    } else {
      yawDev = Math.abs(headYaw - st.yawBaseline);
      // Python `pitch_baseline or head_pitch`: a 0.0 baseline is falsy there too.
      pitchDev = headPitch - (st.pitchBaseline || headPitch);
      if (yawDev < BASELINE_NEAR) {
        st.yawBaseline = (1 - BASELINE_EMA) * st.yawBaseline + BASELINE_EMA * headYaw;
        st.pitchBaseline = (1 - BASELINE_EMA) * (st.pitchBaseline || headPitch) + BASELINE_EMA * headPitch;
      }
      const headAway = yawDev > GAZE_YAW_MARGIN || pitchDev > GAZE_PITCH_MARGIN;
      pitchDown = pitchDev > GAZE_PITCH_MARGIN;
      awayRaw = headAway;
      st.gazeFlags.push(awayRaw);
      [lookingAway, gazeFrac] = sustained(st.gazeFlags, 0.6);
    }

    st.eyesClosedFlags.push(eyesClosedRaw);
    st.mouthOpenFlags.push(mouthOpenRaw);
    [eyesClosed] = sustained(st.eyesClosedFlags, 0.6);
    [mouthOpen] = sustained(st.mouthOpenFlags, 0.5);

    if (lookingAway) {
      gazeSource = 'head';
      violations.push({
        type: 'GAZE_AWAY',
        description: 'Candidate appears to be looking away from the screen.',
        confidence: r3(Math.min(0.95, 0.6 + gazeFrac * 0.35)),
        metadata: { severity: 'low', yawDev: r3(yawDev), pitchDev: r3(pitchDev), eyeDir, eyeMag, source: gazeSource },
      });
    }
    // Identity (SFace) runs on the server — see the module header.
  }

  // ── Objects ──
  const headBox = faceCount >= 1 ? headBoxPx(faces.faceLandmarks[primaryIdx], w, h) : null;
  let phoneRaw = false;
  let phoneBest = 0;
  const phoneRejects: string[] = [];
  const anomalyObjects: Array<{ label: string; score: number }> = [];
  let phoneDetected = false;
  let anomalyConfirmed = false;
  if (objects) {
    for (const det of objects.detections) {
      const cat = det.categories[0];
      if (!cat) continue;
      const name = (cat.categoryName || '').toLowerCase().trim();
      const score = Number(cat.score);
      if (PHONE_LABELS.has(name) && score >= PHONE_MIN_SCORE) {
        const reason = det.boundingBox ? phoneBoxReason(det.boundingBox, w, h, headBox) : 'degenerate';
        if (reason) {
          phoneRejects.push(reason);
          continue;
        }
        phoneRaw = true;
        phoneBest = Math.max(phoneBest, score);
      } else if (name in ANOMALY_LABELS && score >= 0.50) {
        anomalyObjects.push({ label: name, score: r3(score) });
      }
    }
    st.phoneFlags.push(phoneRaw);
    const [sustainedPhone] = sustained(st.phoneFlags, 0.6);
    phoneDetected = phoneBest >= PHONE_FIRE_SCORE || sustainedPhone;

    st.anomalyFlags.push(anomalyObjects.length > 0);
    const [sustainedAnom] = sustained(st.anomalyFlags, 0.6);
    anomalyConfirmed = anomalyObjects.length > 0 && sustainedAnom;
  }
  if (phoneDetected) {
    violations.push({
      type: 'PHONE_DETECTED',
      description: 'A mobile phone was detected in the camera frame.',
      confidence: r3(Math.max(phoneBest, 0.6)),
      metadata: { severity: 'high', score: r3(phoneBest) },
    });
  }
  if (anomalyConfirmed) {
    const labels = Array.from(new Set(anomalyObjects.map(o => ANOMALY_LABELS[o.label]))).sort().join(', ');
    violations.push({
      type: 'ANOMALY_OBJECT',
      description: `Unauthorized item detected in frame: ${labels}.`,
      confidence: r3(Math.max(...anomalyObjects.map(o => o.score))),
      metadata: { severity: 'medium', objects: anomalyObjects },
    });
  }

  const proctor = virtualProctor(st, monotonic(), {
    faceCount, awayRaw, eyeDir, pitchDown, mouthOpen, phoneDetected,
  }, violations);

  return {
    faceCount,
    lookingAway,
    headYaw: r3(headYaw),
    headPitch: r3(headPitch),
    eyeGazeAway: false, // gaze is head-driven only (server: gazeSource is never eyes/both)
    eyeDir,
    eyeMag,
    eyesClosed,
    mouthOpen,
    gazeSource,
    phoneDetected,
    phoneIgnored: Array.from(new Set(phoneRejects)).sort(),
    anomalyObjects: anomalyConfirmed ? anomalyObjects : [],
    identityMatch: null,
    descriptor: [],
    violations,
    proctor,
    engine: 'browser',
  };
};

// ── Model runtime (lazy) ──────────────────────────────────────────────────────
const ASSET_BASE = `${(import.meta as any).env?.BASE_URL ?? '/'}mediapipe/`.replace(/\/{2,}/g, '/');
const OBJECT_MODEL = 'efficientdet_lite0.tflite';
/**
 * Must equal the exact @mediapipe/tasks-vision version in package.json: the wasm is served with a
 * year-long immutable cache, so a version upgrade must come with a NEW directory
 * (public/mediapipe/wasm-<version>, copied from node_modules/@mediapipe/tasks-vision/wasm) — a
 * cached old wasm under a reused path would break the new JS loader.
 */
const WASM_DIR = 'wasm-0.10.35';
/** Same input size the server sees (aiProctor.captureFrameBase64 downscales to ≤ 512 px). */
const MAX_DIM = 512;

export interface BrowserModels {
  face: FaceLandmarkerT;
  objects: ObjectDetectorT | null;
  delegate: 'GPU' | 'CPU';
  close(): void;
}

/**
 * Load FaceLandmarker (+ ObjectDetector) from the app's own origin. With prefer='GPU' tries the
 * WebGL delegate first and falls back to CPU (wasm SIMD) if GPU init fails; the engine uses CPU
 * (see PREFERRED_DELEGATE in proctorEngine.ts for why). Throws when neither works; the caller
 * then uses server analysis. The object detector is optional: if only it fails, faces still run.
 */
export const loadBrowserModels = async (prefer: 'GPU' | 'CPU' = 'GPU'): Promise<BrowserModels> => {
  if (typeof WebAssembly !== 'object') throw new Error('WebAssembly unavailable');
  const vision = await import('@mediapipe/tasks-vision');
  const fileset = await vision.FilesetResolver.forVisionTasks(`${ASSET_BASE}${WASM_DIR}`);
  const makeFace = (delegate: 'GPU' | 'CPU') => vision.FaceLandmarker.createFromOptions(fileset, {
    baseOptions: { modelAssetPath: `${ASSET_BASE}models/face_landmarker.task`, delegate },
    runningMode: 'IMAGE', // the server analyses independent frames (no tracking) — match it
    outputFacialTransformationMatrixes: false, // not used by the analysis (the server doesn't read it either)
    outputFaceBlendshapes: true,
    numFaces: 3,
    minFaceDetectionConfidence: 0.5,
    minFacePresenceConfidence: 0.5,
  });
  const makeObjects = (delegate: 'GPU' | 'CPU') => vision.ObjectDetector.createFromOptions(fileset, {
    baseOptions: { modelAssetPath: `${ASSET_BASE}models/${OBJECT_MODEL}`, delegate },
    runningMode: 'IMAGE',
    scoreThreshold: 0.30,
    maxResults: 15,
  });

  let delegate: 'GPU' | 'CPU' = prefer;
  let face: FaceLandmarkerT;
  try {
    face = await makeFace(delegate);
  } catch (e) {
    if (delegate === 'CPU') throw e;
    delegate = 'CPU';
    face = await makeFace(delegate);
  }
  let objects: ObjectDetectorT | null = null;
  try {
    objects = await makeObjects(delegate);
  } catch {
    try { objects = delegate === 'GPU' ? await makeObjects('CPU') : null; } catch { objects = null; }
  }
  return {
    face,
    objects,
    delegate,
    close() {
      try { face.close(); } catch { /* already closed */ }
      try { objects?.close(); } catch { /* already closed */ }
    },
  };
};

let frameCanvas: HTMLCanvasElement | null = null;

/** Draw the current video frame at ≤ 512 px (same geometry the server receives). */
export const grabFrame = (video: HTMLVideoElement): HTMLCanvasElement | null => {
  const vw = video.videoWidth || 320;
  const vh = video.videoHeight || 240;
  const scale = Math.min(1, MAX_DIM / Math.max(vw, vh));
  const c = frameCanvas || (frameCanvas = document.createElement('canvas'));
  const w = Math.max(1, Math.round(vw * scale));
  const h = Math.max(1, Math.round(vh * scale));
  if (c.width !== w) c.width = w;
  if (c.height !== h) c.height = h;
  const ctx = c.getContext('2d');
  if (!ctx) return null;
  ctx.drawImage(video, 0, 0, w, h);
  return c;
};

/** Run the models on one frame and analyse it. Throws on a model/runtime failure. */
export const runBrowserAnalysis = (
  models: BrowserModels,
  st: SessionState,
  video: HTMLVideoElement,
  withObjects: boolean,
): AnalyzeResult | null => {
  const frame = grabFrame(video);
  if (!frame) return null;
  const faces = models.face.detect(frame);
  const objects = withObjects && models.objects ? models.objects.detect(frame) : null;
  return analyzeDetections(st, faces, objects, frame.width, frame.height);
};
