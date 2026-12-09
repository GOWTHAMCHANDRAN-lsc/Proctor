/**
 * Chooses WHERE each proctoring reading is computed and HOW OFTEN.
 *
 *  'browser' (normal): MediaPipe runs in the candidate's browser (services/browserProctor.ts) at
 *      ~1-2 readings/s, adapting to the device. Only identity goes to the server: one frame at
 *      start and then every 60 s (plus a short confirmation burst after a mismatch, so the page's
 *      "3 mismatches within 12 s" rule can still be met by real readings).
 *  'server' (fallback): the browser could not load or run the models (old device, no wasm/WebGL,
 *      repeated runtime errors, far too slow). Frames go to python_ai /analyze every 5 s, with
 *      exponential backoff on 429 / 5xx / network errors, and a short faster burst while something
 *      is wrong in frame so the page's confirmation rules can still be satisfied.
 *  'loading': models are downloading / compiling. No readings for the first 30 s (typically ready
 *      well before); after that, server readings at the fallback cadence until the models are up.
 *
 * Every reading carries `engine` so violations can record which engine saw them.
 */
import { analyzeFrameWithStatus, type AnalyzeResult } from './aiProctor';
import { SessionState, loadBrowserModels, runBrowserAnalysis, type BrowserModels } from './browserProctor';

export type EngineMode = 'loading' | 'browser' | 'server';

export interface EngineContext {
  sessionKey: string;
  enrollDescriptor: number[] | null;
  /** False while the server health check says the AI service is down. */
  serverAvailable: boolean;
}

// Browser cadence: start at ~1.4 Hz, run at up to 2 Hz on fast devices, ease to ~0.7 Hz when
// inference is slow (> 150 ms) or the tab is being throttled. Never slower than 1.5 s, so readings
// stay well inside the page's 4 s "gap resets every timer" rule.
const BROWSER_MIN_CYCLE_MS = 500;
const BROWSER_START_CYCLE_MS = 700;
const BROWSER_MAX_CYCLE_MS = 1500;
const SLOW_INFERENCE_MS = 150;
const FAST_INFERENCE_MS = 90;
const LATE_TIMER_MS = 400;           // a timer firing this late means the tab/CPU is struggling
const OBJECTS_EVERY_N = 3;           // object detector on every 3rd reading…
const OBJECT_BURST_MS = 10_000;      // …but on every reading for 10 s after a phone/object sighting
const TOO_SLOW_MEDIAN_MS = 2500;     // median inference above this ⇒ device can't keep up ⇒ server
const MAX_CONSECUTIVE_FAILURES = 3;
const LOAD_GRACE_MS = 30_000;        // wait this long for the models before using the server meanwhile
// Delegate to start with. CPU (wasm SIMD + XNNPACK): measured in headless Chrome its output is
// identical to the server's Python mediapipe 0.10.35 on the same frames (face count, yaw/pitch,
// blendshapes, detections), ~19 ms face + ~54 ms objects per frame. The GPU (WebGL) delegate was
// no faster at this frame size and returned WRONG results on an AMD/ANGLE-D3D11 GPU (object model
// reported "train" on every frame, face results diverged) — silent garbage is unacceptable for
// proctoring evidence. 'GPU' still works here (with CPU fallback) if ever wanted.
const PREFERRED_DELEGATE: 'GPU' | 'CPU' = 'CPU';

// Server fallback cadence.
const SERVER_INTERVAL_MS = 5000;
const SERVER_BURST_MS = 1500;
const SERVER_BURST_MAX = 10;         // consecutive burst readings before dropping back to 5 s
const SERVER_BACKOFF_MAX_MS = 30_000;

// Identity (server-side SFace) cadence in browser mode.
const IDENTITY_INTERVAL_MS = 60_000;
const IDENTITY_BURST_MS = 2000;
const IDENTITY_BURST_MAX = 8;
const IDENTITY_RETRY_MS = 15_000;    // after a failed / rejected identity call
const IDENTITY_START_JITTER_MS = 15_000; // spread the "at start" checks of a whole exam starting at once
const IDENTITY_FRESH_MS = 6000;      // an identity answer older than this is not attached to a reading
const SFACE_COSINE_MATCH = 0.363;    // python_ai main.py SFACE_COSINE_MATCH

const isBackoffStatus = (s: number) => s === 0 || s === 429 || s >= 500;

const cosine = (a: number[], b: number[]): number => {
  if (a.length !== b.length || !a.length) return -1;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  const c = dot / ((Math.sqrt(na) || 1) * (Math.sqrt(nb) || 1));
  return Number.isFinite(c) ? c : -1;
};

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};

export class ProctorEngine {
  mode: EngineMode = 'loading';
  /** Why the engine is on the server (for logs / diagnostics). */
  fallbackReason: string | null = null;
  delegate: 'GPU' | 'CPU' | null = null;
  lastInferenceMs: number | null = null;

  private models: BrowserModels | null = null;
  private readonly st = new SessionState();
  private disposed = false;
  private loadStartedAt = 0;
  private cpuRetried = false;

  // browser timing
  private cycleMs = BROWSER_START_CYCLE_MS;
  private inferTimes: number[] = [];
  private runs = 0;
  private failures = 0;
  private objectCountdown = 0;
  private objectBurstUntil = 0;
  private expectedWakeAt = 0;

  // server fallback timing
  private serverIntervalMs = SERVER_INTERVAL_MS;
  private serverBurst = 0;
  private serverBurstActive = false;
  private serverInFlight = false;

  // identity (browser mode)
  private identityDue = 0;
  private identityBurst = 0;
  private identityInFlight = false;
  private identityFor: number[] | null = null;
  private pendingIdentity: { match: boolean; at: number } | null = null;

  constructor(private readonly log: (msg: string) => void = () => {}) {}

  /** Start loading the browser models (call once, after camera permission). Never throws. */
  async init(): Promise<void> {
    this.loadStartedAt = Date.now();
    await this.loadModels(PREFERRED_DELEGATE);
  }

  private async loadModels(prefer: 'GPU' | 'CPU') {
    this.mode = 'loading';
    try {
      const models = await loadBrowserModels(prefer);
      if (this.disposed) { models.close(); return; }
      this.models = models;
      this.delegate = models.delegate;
      this.mode = 'browser';
      this.failures = 0;
      this.runs = 0;
      this.inferTimes = [];
      this.log(`Proctor AI: browser engine ready (${models.delegate}${models.objects ? '' : ', no object model'}) in ${Date.now() - this.loadStartedAt} ms.`);
    } catch (e) {
      this.toServer(`model load failed: ${(e as Error)?.message || e}`);
    }
  }

  private toServer(reason: string) {
    if (this.mode === 'server') return;
    this.models?.close();
    this.models = null;
    this.mode = 'server';
    this.fallbackReason = reason;
    this.log(`Proctor AI: using server analysis (${reason}).`);
  }

  dispose() {
    this.disposed = true;
    this.models?.close();
    this.models = null;
  }

  /** Readings more than (4 s + this) apart break the page's continuous timers. */
  gapResetExtraMs(): number {
    // In fallback the nominal cadence is 5 s, so a 4 s rule would reset every timer on every
    // reading and nothing could ever be confirmed. Measure the gap against the nominal cadence.
    return this.mode === 'browser' ? 0 : SERVER_INTERVAL_MS;
  }

  /** One reading, or null when there is none this cycle. */
  async analyze(video: HTMLVideoElement, ctx: EngineContext): Promise<AnalyzeResult | null> {
    if (this.disposed) return null;
    if (this.mode === 'browser' && this.models) return this.analyzeInBrowser(video, ctx);
    if (this.mode === 'loading' && Date.now() - this.loadStartedAt < LOAD_GRACE_MS) return null;
    return this.analyzeOnServer(video, ctx);
  }

  /** How long to wait before the next reading, given how long this one took. */
  nextDelayMs(tookMs: number): number {
    let delay: number;
    if (this.mode === 'browser') {
      delay = Math.max(100, this.cycleMs - tookMs);
    } else if (this.mode === 'server' || Date.now() - this.loadStartedAt >= LOAD_GRACE_MS) {
      delay = Math.max(250, (this.serverBurstActive ? SERVER_BURST_MS : this.serverIntervalMs) - tookMs);
    } else {
      delay = 1000; // still loading: check again shortly
    }
    this.expectedWakeAt = Date.now() + delay;
    return delay;
  }

  // ── browser ────────────────────────────────────────────────────────────────
  private analyzeInBrowser(video: HTMLVideoElement, ctx: EngineContext): AnalyzeResult | null {
    const models = this.models!;
    const now = Date.now();
    // Tab/CPU struggling: our timer fired much later than asked.
    if (this.expectedWakeAt && now - this.expectedWakeAt > LATE_TIMER_MS) {
      this.cycleMs = Math.min(BROWSER_MAX_CYCLE_MS, this.cycleMs + 250);
    }
    const withObjects = !!models.objects && (this.objectCountdown <= 0 || now < this.objectBurstUntil);
    this.objectCountdown = withObjects ? OBJECTS_EVERY_N - 1 : this.objectCountdown - 1;

    let result: AnalyzeResult | null;
    const t0 = performance.now();
    try {
      result = runBrowserAnalysis(models, this.st, video, withObjects);
    } catch (e) {
      this.failures += 1;
      if (this.failures >= MAX_CONSECUTIVE_FAILURES) {
        if (this.delegate === 'GPU' && !this.cpuRetried) {  // only when PREFERRED_DELEGATE is 'GPU'
          // GPU delegate broke at runtime (lost WebGL context, driver bug): retry once on CPU.
          this.cpuRetried = true;
          this.models?.close();
          this.models = null;
          this.log('Proctor AI: GPU inference failing, retrying on CPU.');
          void this.loadModels('CPU');
        } else {
          this.toServer(`inference failing: ${(e as Error)?.message || e}`);
        }
      }
      return null;
    }
    const took = performance.now() - t0;
    this.failures = 0;
    this.runs += 1;
    this.lastInferenceMs = Math.round(took);
    if (!result) return null;

    // The first couple of runs include GPU shader compilation / wasm warm-up: don't judge them.
    if (this.runs > 2) {
      this.inferTimes.push(took);
      if (this.inferTimes.length > 5) this.inferTimes.shift();
      if (took > SLOW_INFERENCE_MS) this.cycleMs = Math.min(BROWSER_MAX_CYCLE_MS, this.cycleMs + 250);
      else if (took < FAST_INFERENCE_MS) this.cycleMs = Math.max(BROWSER_MIN_CYCLE_MS, this.cycleMs - 100);
      if (this.inferTimes.length >= 5 && median(this.inferTimes) > TOO_SLOW_MEDIAN_MS) {
        this.toServer(`device too slow (median ${Math.round(median(this.inferTimes))} ms per frame)`);
      }
    }

    // A phone / object seen (even unconfirmed) → run the object model on every reading for a while,
    // so the page's "3 sightings within 8 s" confirmation is made on real readings.
    if (withObjects) {
      const rawPhone = this.st.phoneFlags.items[this.st.phoneFlags.length - 1];
      const rawAnomaly = this.st.anomalyFlags.items[this.st.anomalyFlags.length - 1];
      if (rawPhone || rawAnomaly) this.objectBurstUntil = now + OBJECT_BURST_MS;
    }

    this.identityStep(video, ctx, result);
    if (this.pendingIdentity && now - this.pendingIdentity.at <= IDENTITY_FRESH_MS) {
      result.identityMatch = this.pendingIdentity.match;
    }
    this.pendingIdentity = null; // each server identity answer is attached to at most one reading
    return result;
  }

  /** Server-side identity check: at start, every 60 s, and in a short burst after a mismatch. */
  private identityStep(video: HTMLVideoElement, ctx: EngineContext, reading: AnalyzeResult) {
    const desc = ctx.enrollDescriptor;
    if (!desc || desc.length < 128 || !ctx.serverAvailable || this.identityInFlight) return;
    if (desc !== this.identityFor) {
      // New / changed template: check soon (the "at start" check), jittered so a whole exam
      // starting together doesn't hit the server in the same second.
      this.identityFor = desc;
      this.identityDue = Date.now() + Math.random() * IDENTITY_START_JITTER_MS;
      this.identityBurst = 0;
    }
    // The server only verifies frames with exactly one person; wait for one rather than waste a call.
    if (Date.now() < this.identityDue || reading.faceCount !== 1) return;

    this.identityInFlight = true;
    const sentFor = desc;
    void analyzeFrameWithStatus(video, desc, `${ctx.sessionKey}|id`, { skipObjects: true })
      .then(({ result, status }) => {
        const now = Date.now();
        if (!result) {
          this.identityDue = now + (isBackoffStatus(status) ? IDENTITY_RETRY_MS : IDENTITY_INTERVAL_MS);
          return;
        }
        if (sentFor !== this.identityFor) return; // template changed meanwhile
        if (typeof result.identityMatch === 'boolean') {
          this.pendingIdentity = { match: result.identityMatch, at: now };
        }
        const live = Array.isArray(result.descriptor) ? result.descriptor : [];
        const frameMismatch = live.length >= 128 && cosine(live, sentFor) < SFACE_COSINE_MATCH;
        if ((frameMismatch || result.identityMatch === false) && this.identityBurst < IDENTITY_BURST_MAX) {
          this.identityBurst += 1;
          this.identityDue = now + IDENTITY_BURST_MS;
        } else {
          this.identityBurst = 0;
          this.identityDue = now + IDENTITY_INTERVAL_MS;
        }
      })
      .catch(() => { this.identityDue = Date.now() + IDENTITY_RETRY_MS; })
      .finally(() => { this.identityInFlight = false; });
  }

  // ── server fallback ────────────────────────────────────────────────────────
  private async analyzeOnServer(video: HTMLVideoElement, ctx: EngineContext): Promise<AnalyzeResult | null> {
    if (!ctx.serverAvailable || this.serverInFlight) return null;
    this.serverInFlight = true;
    try {
      const { result, status } = await analyzeFrameWithStatus(video, ctx.enrollDescriptor, ctx.sessionKey);
      if (!result) {
        if (isBackoffStatus(status)) {
          this.serverIntervalMs = Math.min(SERVER_BACKOFF_MAX_MS, this.serverIntervalMs * 2);
        }
        this.serverBurstActive = false;
        return null;
      }
      this.serverIntervalMs = SERVER_INTERVAL_MS;
      const somethingWrong = result.faceCount !== 1 || result.lookingAway || result.phoneDetected
        || (result.anomalyObjects?.length ?? 0) > 0 || result.identityMatch === false;
      if (somethingWrong && this.serverBurst < SERVER_BURST_MAX) {
        this.serverBurst += 1;
        this.serverBurstActive = true;
      } else {
        if (!somethingWrong) this.serverBurst = 0;
        this.serverBurstActive = false;
      }
      return result;
    } finally {
      this.serverInFlight = false;
    }
  }
}
