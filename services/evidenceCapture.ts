/**
 * Combined violation evidence: ONE image holding the candidate's camera AND their shared screen at the
 * moment of the event, with a caption band saying what happened, when, and to whom.
 *
 *   ┌──────────────────────────────┬───────────────────┐
 *   │                              │                   │   focus 'screen' (tab switch, fullscreen
 *   │   SCREEN (768 x 432)         │  CAMERA (512x432) │   exit, window blur, copy/paste): the
 *   │                              │                   │   screen is the big pane.
 *   ├──────────────────────────────┴───────────────────┤   focus 'camera' (face, gaze, phone, voice):
 *   │ Caption: what · warning · time · candidate (48px)│   camera 576 wide, screen 704 wide.
 *   └──────────────────────────────────────────────────┘
 *
 * 1280 x 480 JPEG at quality 0.7 (stepped down if needed) stays under ~250 KB, and travels in the
 * existing `snapshot` field — nothing server-side changes. With only one source (mobile: no screen
 * capture; or the share has stopped) the image is that pane alone plus the caption.
 *
 * Frames are taken with ImageCapture.grabFrame() when the browser has it — it reads the live track
 * directly, so it still works while the exam tab is hidden (exactly when a tab switch is captured) —
 * falling back to drawing the <video> element.
 */

export type EvidenceFocus = 'screen' | 'camera';

export interface EvidenceSources {
  cameraTrack?: MediaStreamTrack | null;
  cameraVideo?: HTMLVideoElement | null;
  screenTrack?: MediaStreamTrack | null;
  screenVideo?: HTMLVideoElement | null;
}

export interface EvidenceCaption {
  /** Plain-words event name, e.g. "Switched to another tab or app". */
  title: string;
  /** Optional second part of the title line, e.g. "Warning 2 of 3" or "for review only". */
  detail?: string;
  at: number;
  /** "Full Name (REG-ID)". */
  candidate: string;
}

type Frame = { source: CanvasImageSource; w: number; h: number; release?: () => void };

const W = 1280;
const CONTENT_H = 432;
const BAND_H = 48;
const MAX_DATA_URL_CHARS = 340_000; // ≈ 250 KB of JPEG bytes

const withTimeout = <T,>(p: Promise<T>, ms: number): Promise<T | null> =>
  new Promise(resolve => {
    const t = window.setTimeout(() => resolve(null), ms);
    p.then(v => { window.clearTimeout(t); resolve(v); }, () => { window.clearTimeout(t); resolve(null); });
  });

const grabTrackFrame = async (track: MediaStreamTrack | null | undefined): Promise<Frame | null> => {
  const IC = (window as any).ImageCapture;
  if (!IC || !track || track.readyState !== 'live' || track.kind !== 'video') return null;
  try {
    const capture = new IC(track);
    const bmp = await withTimeout<ImageBitmap>(capture.grabFrame(), 900);
    if (!bmp || !bmp.width || !bmp.height) return null;
    return { source: bmp, w: bmp.width, h: bmp.height, release: () => { try { bmp.close(); } catch { /* ignore */ } } };
  } catch {
    return null;
  }
};

const videoFrame = (video: HTMLVideoElement | null | undefined): Frame | null =>
  video && video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0
    ? { source: video, w: video.videoWidth, h: video.videoHeight }
    : null;

/**
 * Freeze a <video> frame into its own canvas so the evidence shows the moment it was grabbed even if
 * the image is composed a few seconds later (e.g. once a tab switch is confirmed).
 */
const freezeVideoFrame = (video: HTMLVideoElement | null | undefined): Frame | null => {
  const f = videoFrame(video);
  if (!f) return null;
  try {
    const scale = Math.min(1, 960 / Math.max(f.w, f.h));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(f.w * scale));
    c.height = Math.max(1, Math.round(f.h * scale));
    const ctx = c.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(f.source, 0, 0, c.width, c.height);
    return { source: c, w: c.width, h: c.height };
  } catch {
    return null;
  }
};

const getFrame = async (track?: MediaStreamTrack | null, video?: HTMLVideoElement | null): Promise<Frame | null> => {
  // A hidden tab may not repaint its <video> elements — read the track itself first in that case.
  if (typeof document !== 'undefined' && document.hidden) {
    return (await grabTrackFrame(track)) || freezeVideoFrame(video);
  }
  return freezeVideoFrame(video) || (await grabTrackFrame(track));
};

/** Camera + screen frames frozen at one moment, composed into an image later. */
export interface EvidenceFrames {
  camera: Frame | null;
  screen: Frame | null;
}

/** Grab both frames NOW (the moment of the event). Never throws. */
export const grabEvidenceFrames = async (sources: EvidenceSources): Promise<EvidenceFrames> => {
  try {
    const [camera, screen] = await Promise.all([
      getFrame(sources.cameraTrack, sources.cameraVideo),
      getFrame(sources.screenTrack, sources.screenVideo),
    ]);
    return { camera, screen };
  } catch {
    return { camera: null, screen: null };
  }
};

/** Release frames that will not be composed (e.g. a blur that turned out to be harmless). */
export const releaseEvidenceFrames = (frames: EvidenceFrames | null | undefined) => {
  frames?.camera?.release?.();
  frames?.screen?.release?.();
};

const drawContain = (ctx: CanvasRenderingContext2D, f: Frame, x: number, y: number, w: number, h: number) => {
  const scale = Math.min(w / f.w, h / f.h);
  const dw = Math.round(f.w * scale);
  const dh = Math.round(f.h * scale);
  try {
    ctx.drawImage(f.source, x + Math.round((w - dw) / 2), y + Math.round((h - dh) / 2), dw, dh);
  } catch {
    // a frame that can't be drawn just leaves the pane dark
  }
};

const paneTag = (ctx: CanvasRenderingContext2D, text: string, x: number, y: number) => {
  ctx.font = 'bold 13px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
  const tw = ctx.measureText(text).width;
  ctx.fillStyle = 'rgba(15,23,42,0.78)';
  ctx.fillRect(x + 8, y + 8, tw + 14, 22);
  ctx.fillStyle = '#ffffff';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, x + 15, y + 19);
};

const fitText = (ctx: CanvasRenderingContext2D, text: string, maxW: number): string => {
  if (ctx.measureText(text).width <= maxW) return text;
  let t = text;
  while (t.length > 1 && ctx.measureText(`${t}…`).width > maxW) t = t.slice(0, -1);
  return `${t}…`;
};

/** Output tuning. Defaults = violation evidence (1280 wide, quality 0.7 stepping down, ≤ ~250 KB). */
export interface ComposeOptions {
  /** JPEG qualities tried in order until the image fits maxChars. */
  qualities?: number[];
  /** Data-URL length budget. */
  maxChars?: number;
  /** Output scale (e.g. 0.75 → 960 x 360 for the evidence timeline). */
  scale?: number;
  /** 'neutral' = slate caption band (routine timeline snapshot) instead of the red incident band. */
  tone?: 'alert' | 'neutral';
}

/** Evidence-clip mode timeline snapshot: 960 x 360, ~40-80 KB. */
export const TIMELINE_SNAPSHOT_OPTIONS: ComposeOptions = {
  qualities: [0.55, 0.45, 0.35],
  maxChars: 110_000,
  scale: 0.75,
  tone: 'neutral',
};

/**
 * Build the combined evidence image from already-grabbed frames (and release them). Returns a JPEG
 * data URL, or undefined when neither the camera nor the screen could be read (never throws).
 */
export const composeEvidence = (
  frames: EvidenceFrames,
  focus: EvidenceFocus,
  caption: EvidenceCaption,
  options?: ComposeOptions,
): string | undefined => {
  const cam = frames.camera;
  const scr = frames.screen;
  try {
    if (!cam && !scr) return undefined;

    // Pane geometry (see the diagram above).
    let width: number;
    let camPane: { x: number; w: number } | null = null;
    let scrPane: { x: number; w: number } | null = null;
    if (cam && scr) {
      width = W;
      if (focus === 'screen') { scrPane = { x: 0, w: 768 }; camPane = { x: 768, w: 512 }; }
      else { camPane = { x: 0, w: 576 }; scrPane = { x: 576, w: 704 }; }
    } else if (cam) {
      width = 640;
      camPane = { x: 0, w: 640 };
    } else {
      width = 768;
      scrPane = { x: 0, w: 768 };
    }

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = CONTENT_H + BAND_H;
    const ctx = canvas.getContext('2d');
    if (!ctx) return undefined;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.fillStyle = '#0f172a';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    if (scr && scrPane) {
      drawContain(ctx, scr, scrPane.x, 0, scrPane.w, CONTENT_H);
      paneTag(ctx, 'SCREEN', scrPane.x, 0);
    }
    if (cam && camPane) {
      if (scrPane) { // divider between the panes
        ctx.fillStyle = '#334155';
        ctx.fillRect(camPane.x === 0 ? camPane.w - 1 : camPane.x, 0, 2, CONTENT_H);
      }
      drawContain(ctx, cam, camPane.x, 0, camPane.w, CONTENT_H);
      paneTag(ctx, 'CAMERA', camPane.x, 0);
    }

    // Caption band.
    const y0 = CONTENT_H;
    const neutral = options?.tone === 'neutral';
    ctx.fillStyle = neutral ? '#1e293b' : '#7f1d1d';
    ctx.fillRect(0, y0, canvas.width, BAND_H);
    ctx.fillStyle = neutral ? '#f8fafc' : '#fef2f2';
    ctx.textBaseline = 'alphabetic';
    ctx.font = 'bold 16px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
    const line1 = caption.detail ? `${caption.title} — ${caption.detail}` : caption.title;
    ctx.fillText(fitText(ctx, line1, canvas.width - 24), 12, y0 + 20);
    ctx.font = '13px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
    ctx.fillStyle = neutral ? '#cbd5e1' : '#fecaca';
    let when = '';
    try {
      when = new Date(caption.at).toLocaleString(undefined, {
        year: 'numeric', month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', timeZoneName: 'short',
      });
    } catch {
      when = new Date(caption.at).toISOString();
    }
    const source = cam && scr ? 'camera + screen' : cam ? 'camera only (screen not available)' : 'screen only (camera not available)';
    ctx.fillText(fitText(ctx, `${when} · ${caption.candidate} · ${source}`, canvas.width - 24), 12, y0 + 39);

    let out: HTMLCanvasElement = canvas;
    const scale = options?.scale;
    if (scale && scale > 0 && scale < 1) {
      const small = document.createElement('canvas');
      small.width = Math.max(1, Math.round(canvas.width * scale));
      small.height = Math.max(1, Math.round(canvas.height * scale));
      const sctx = small.getContext('2d');
      if (sctx) {
        sctx.imageSmoothingEnabled = true;
        sctx.imageSmoothingQuality = 'high';
        sctx.drawImage(canvas, 0, 0, small.width, small.height);
        out = small;
      }
    }

    // Keep the image within the evidence budget: step the quality down if a busy frame came out big.
    const qualities = options?.qualities?.length ? options.qualities : [0.7, 0.58, 0.46, 0.36];
    const maxChars = options?.maxChars ?? MAX_DATA_URL_CHARS;
    for (let i = 0; i < qualities.length; i++) {
      const url = out.toDataURL('image/jpeg', qualities[i]);
      if (url.length <= maxChars || i === qualities.length - 1) return url;
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    releaseEvidenceFrames(frames);
  }
};

/** Grab + compose in one go: the evidence image for an event happening right now. */
export const captureCombinedEvidence = async (
  sources: EvidenceSources,
  focus: EvidenceFocus,
  caption: EvidenceCaption,
): Promise<string | undefined> => composeEvidence(await grabEvidenceFrames(sources), focus, caption);
