/**
 * Evidence clips (exam recording mode CLIPS).
 *
 * Instead of uploading a continuous recording, the exam page records the combined (screen + camera)
 * stream in self-contained ~15 s SEGMENTS: every segmentMs the running MediaRecorder is stopped and a
 * fresh one started, so each segment is a complete, independently playable WebM (MP4 on Safari).
 * Only the last two finished segments are kept in memory.
 *
 * When an incident is recorded, requestClip() opens a clip made of the previous segment, the
 * current one and the NEXT one (≈ 30-45 s around the event). Once the next segment has finished the
 * clip's segments are handed to onClip() and uploaded together (api/recordings.php action CLIP).
 *
 *   segments:  … | k-1 | k (event) | k+1 | …     clip = [k-1, k, k+1]
 *
 * Throttling (per candidate):
 *   • one clip per incident (an incident id is never clipped twice);
 *   • at most one new clip per minGapMs (60 s) — EXCEPT for a new counted incident;
 *   • an incident that happens while a clip is still collecting joins that clip (and extends it by
 *     one segment, up to maxParts) instead of opening an overlapping one.
 *
 * Nothing here throws into the exam page; a browser without MediaRecorder simply never clips.
 */

export interface ClipSegment {
  index: number;
  blob: Blob;
  startedAt: number;
  endedAt: number;
}

export interface ClipIncident {
  incidentId: string;
  type: string;
  countsTowardLimit: boolean;
  at: number;
}

export interface ClipUpload {
  primary: ClipIncident;
  incidents: ClipIncident[];
  parts: ClipSegment[];
  mimeType: string;
  startedAt: number;
  endedAt: number;
}

export interface EvidenceClipRecorderOptions {
  mimeType?: string;
  videoBitsPerSecond: number;
  audioBitsPerSecond?: number;
  segmentMs?: number;
  minGapMs?: number;
  maxParts?: number;
  maxBytes?: number;
  onClip: (clip: ClipUpload) => Promise<void>;
}

interface PendingClip {
  first: number;
  last: number;
  primary: ClipIncident;
  incidents: ClipIncident[];
  segments: Map<number, ClipSegment>;
}

const DEFAULT_SEGMENT_MS = 15_000;
const DEFAULT_MIN_GAP_MS = 60_000;
const DEFAULT_MAX_PARTS = 5;
const DEFAULT_MAX_BYTES = 7_500_000; // server cap is 8 MB per clip

export class EvidenceClipRecorder {
  private readonly stream: MediaStream;
  private readonly opts: Required<Omit<EvidenceClipRecorderOptions, 'mimeType' | 'audioBitsPerSecond'>> & Pick<EvidenceClipRecorderOptions, 'mimeType' | 'audioBitsPerSecond'>;
  private recorder: MediaRecorder | null = null;
  private recorderDone: Promise<void> | null = null;
  private segIndex = -1;
  private ring: ClipSegment[] = [];
  private pending: PendingClip | null = null;
  private clipped = new Set<string>();
  private lastClipAt = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;
  private uploads = new Set<Promise<void>>();
  private outputMime = '';

  constructor(stream: MediaStream, options: EvidenceClipRecorderOptions) {
    this.stream = stream;
    this.opts = {
      segmentMs: DEFAULT_SEGMENT_MS,
      minGapMs: DEFAULT_MIN_GAP_MS,
      maxParts: DEFAULT_MAX_PARTS,
      maxBytes: DEFAULT_MAX_BYTES,
      ...options,
    };
  }

  /** Start segment recording. False when this browser cannot record the stream. */
  start(): boolean {
    if (this.stopped || this.recorder) return !!this.recorder;
    if (typeof MediaRecorder === 'undefined' || this.stream.getTracks().length === 0) return false;
    if (!this.startSegment()) return false;
    this.timer = setInterval(() => this.rotate(), this.opts.segmentMs);
    return true;
  }

  get active(): boolean {
    return !!this.recorder && !this.stopped;
  }

  private startSegment(): boolean {
    let rec: MediaRecorder;
    try {
      const options: MediaRecorderOptions = {
        videoBitsPerSecond: this.opts.videoBitsPerSecond,
        audioBitsPerSecond: this.opts.audioBitsPerSecond,
      };
      if (this.opts.mimeType) options.mimeType = this.opts.mimeType;
      try {
        rec = new MediaRecorder(this.stream, options);
      } catch {
        rec = new MediaRecorder(this.stream);
      }
      const index = ++this.segIndex;
      const startedAt = Date.now();
      const chunks: Blob[] = [];
      rec.ondataavailable = e => { if (e.data && e.data.size > 0) chunks.push(e.data); };
      rec.onerror = e => console.error('Evidence segment recorder error', e);
      this.recorderDone = new Promise<void>(resolve => {
        rec.onstop = () => {
          try {
            const type = rec.mimeType || this.opts.mimeType || chunks[0]?.type || 'video/webm';
            if (!this.outputMime) this.outputMime = type;
            if (chunks.length > 0) this.segmentFinished({ index, blob: new Blob(chunks, { type }), startedAt, endedAt: Date.now() });
          } catch (err) {
            console.error('Evidence segment could not be finalised', err);
          }
          resolve();
        };
      });
      rec.start(); // no timeslice: one self-contained file per segment
      this.recorder = rec;
      return true;
    } catch (err) {
      console.error('Evidence segment recorder could not start', err);
      return false;
    }
  }

  /** Close the running segment and open the next one (the new recorder starts first: no gap). */
  private rotate() {
    if (this.stopped) return;
    const old = this.recorder;
    this.recorder = null;
    if (!this.startSegment()) {
      // Could not open a new segment (stream ended?) — keep the old one running.
      this.recorder = old;
      return;
    }
    try {
      if (old && old.state !== 'inactive') old.stop();
    } catch { /* ignore */ }
  }

  private segmentFinished(seg: ClipSegment) {
    this.ring.push(seg);
    while (this.ring.length > 2) this.ring.shift();
    const p = this.pending;
    if (!p) return;
    if (seg.index >= p.first && seg.index <= p.last) p.segments.set(seg.index, seg);
    if (seg.index >= p.last) this.dispatch();
  }

  /**
   * Ask for a clip around an incident that has just been recorded. Returns true when the incident
   * will be covered by a clip (new or one already collecting).
   */
  requestClip(incident: ClipIncident): boolean {
    if (this.stopped || !this.recorder || !incident.incidentId) return false;
    if (this.clipped.has(incident.incidentId)) return true;
    const s = this.segIndex;
    const p = this.pending;
    if (p) {
      // Covered by the clip that is still collecting: join it (and extend it by one segment so
      // there is still footage after this event, while it stays under maxParts).
      p.incidents.push(incident);
      if (s >= p.last && p.last - p.first + 1 < this.opts.maxParts) p.last = s + 1;
      this.clipped.add(incident.incidentId);
      return true;
    }
    const now = Date.now();
    if (!incident.countsTowardLimit && now - this.lastClipAt < this.opts.minGapMs) return false;
    const prev = this.ring.find(seg => seg.index === s - 1);
    const pending: PendingClip = {
      first: prev ? s - 1 : s,
      last: s + 1,
      primary: incident,
      incidents: [incident],
      segments: new Map(),
    };
    if (prev) pending.segments.set(prev.index, prev);
    this.pending = pending;
    this.lastClipAt = now;
    this.clipped.add(incident.incidentId);
    return true;
  }

  private dispatch() {
    const p = this.pending;
    this.pending = null;
    if (!p || p.segments.size === 0) return;
    let parts = Array.from(p.segments.values()).sort((a, b) => a.index - b.index);
    // Stay under the upload cap: drop the oldest footage first (the event and after matter most).
    const size = () => parts.reduce((sum, seg) => sum + seg.blob.size, 0);
    while (parts.length > 1 && size() > this.opts.maxBytes) parts = parts.slice(1);
    if (size() > this.opts.maxBytes) return;
    const clip: ClipUpload = {
      primary: p.primary,
      incidents: p.incidents,
      parts,
      mimeType: this.outputMime || parts[0].blob.type || 'video/webm',
      startedAt: parts[0].startedAt,
      endedAt: parts[parts.length - 1].endedAt,
    };
    const job = this.opts.onClip(clip).catch(err => console.error('Evidence clip upload failed', err));
    this.uploads.add(job);
    void job.finally(() => { this.uploads.delete(job); });
  }

  /**
   * Stop recording. The running segment is closed and any clip still collecting is sent with the
   * footage it has (e.g. the incident that ended the exam). Resolves once uploads have settled.
   */
  async stop(): Promise<void> {
    if (this.stopped) {
      await Promise.allSettled(Array.from(this.uploads));
      return;
    }
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    const rec = this.recorder;
    const done = this.recorderDone;
    this.recorder = null;
    try {
      if (rec && rec.state !== 'inactive') rec.stop();
    } catch { /* ignore */ }
    if (done) {
      await Promise.race([done, new Promise<void>(resolve => setTimeout(resolve, 3000))]);
    }
    if (this.pending) this.dispatch();
    this.ring = [];
    await Promise.allSettled(Array.from(this.uploads));
  }
}
