import React, { useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Crosshair, Download, Film, Play, X } from 'lucide-react';
import { apiGet } from '../../services/api';
import { violationDisplayLabel } from '../../services/violationLabels';
import type { EvidenceClip } from '../../types';

/**
 * Evidence clips on the admin screens (exam recording mode "Evidence clips").
 *
 * A clip is the 15 s segments recorded around an incident (previous + current + next, ≈ 30-45 s).
 * Each segment is its own playable file, so the player plays the parts back to back.
 */

const clipCache = new Map<string, { clip: EvidenceClip | null; at: number }>();
const clipInFlight = new Set<string>();
// A clip reaches the server 15-30 s after its incident: "no clip yet" is re-asked after this long.
const NO_CLIP_RECHECK_MS = 25_000;

const remember = (clips: EvidenceClip[], asked: string[]) => {
  const now = Date.now();
  const found = new Set<string>();
  clips.forEach(clip => (clip.incidentIds || []).forEach(id => {
    clipCache.set(id, { clip, at: now });
    found.add(id);
  }));
  asked.forEach(id => { if (!found.has(id)) clipCache.set(id, { clip: null, at: now }); });
};

/**
 * Clips for the given incidents (undefined = still loading, null = none). An incident younger than
 * five minutes without a clip is asked about again every 30 s — its clip arrives 15-45 s after it.
 */
export const useIncidentClips = (incidents: Array<{ incidentId?: string | null; at?: number }>): Record<string, EvidenceClip | null | undefined> => {
  const recentIds = new Set<string>();
  const ids = new Set<string>();
  const now0 = Date.now();
  incidents.forEach(i => {
    if (!i.incidentId) return;
    ids.add(i.incidentId);
    if (typeof i.at === 'number' && now0 - i.at < 5 * 60_000) recentIds.add(i.incidentId);
  });
  const key = Array.from(ids).sort().join(',');
  const recentKey = Array.from(recentIds).sort().join(',');
  const [version, setVersion] = useState(0);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!recentKey) return;
    const id = window.setInterval(() => setTick(t => t + 1), 30_000);
    return () => window.clearInterval(id);
  }, [recentKey]);
  useEffect(() => {
    const now = Date.now();
    const recent = new Set(recentKey ? recentKey.split(',') : []);
    const missing = (key ? key.split(',') : []).filter(id => {
      if (clipInFlight.has(id)) return false;
      const hit = clipCache.get(id);
      return !hit || (hit.clip === null && recent.has(id) && now - hit.at > NO_CLIP_RECHECK_MS);
    });
    if (missing.length === 0) return;
    let alive = true;
    missing.forEach(id => clipInFlight.add(id));
    (async () => {
      for (let i = 0; i < missing.length; i += 100) {
        const chunk = missing.slice(i, i + 100);
        try {
          const data = await apiGet<{ clips: EvidenceClip[] }>(`recordings.php?mode=clips&incidentIds=${chunk.map(encodeURIComponent).join(',')}`);
          remember(data?.clips || [], chunk);
        } catch {
          // leave uncached: asked again on the next render that needs it
        } finally {
          chunk.forEach(id => clipInFlight.delete(id));
        }
      }
      if (alive) setVersion(v => v + 1);
    })();
    return () => { alive = false; };
  }, [key, recentKey, tick]);
  void version;
  const out: Record<string, EvidenceClip | null | undefined> = {};
  (key ? key.split(',') : []).forEach(id => { out[id] = clipCache.get(id)?.clip; });
  return out;
};

/** The clip covering an incident: by incident id, else by time within the same attempt. */
export const findClipForIncident = (
  clips: EvidenceClip[],
  incidentId: string | null | undefined,
  at: number,
  sessionId?: number | null,
): EvidenceClip | null => {
  if (incidentId) {
    const byId = clips.find(c => (c.incidentIds || []).includes(incidentId));
    if (byId) return byId;
  }
  return clips.find(c =>
    (sessionId == null || c.sessionId == null || c.sessionId === sessionId)
    && c.startedAt != null && c.endedAt != null && at >= c.startedAt && at <= c.endedAt) || null;
};

export const clipLabel = (clip: EvidenceClip): string =>
  clip.violationType ? violationDisplayLabel(clip.violationType, null) : 'Evidence clip';

const formatSize = (bytes: number) => (bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);

const formatClock = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

export const PlayClipButton: React.FC<{ clip: EvidenceClip | null | undefined; onPlay: (clip: EvidenceClip) => void; className?: string }> = ({ clip, onPlay, className }) => {
  if (!clip) return null;
  const seconds = clip.startedAt && clip.endedAt ? Math.round((clip.endedAt - clip.startedAt) / 1000) : null;
  return (
    <button
      type="button"
      onClick={() => onPlay(clip)}
      className={`inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 ${className || ''}`}
      title="Play the video recorded around this incident"
    >
      <Play size={12} className="text-[var(--lsc-primary)]" /> Play clip{seconds ? ` (${seconds}s)` : ''}
    </button>
  );
};

/** Modal player: the clip's parts back to back, with a jump to the incident moment. */
export const EvidenceClipPlayer: React.FC<{
  clip: EvidenceClip | null;
  title?: string;
  candidate?: string;
  exam?: string;
  onClose: () => void;
}> = ({ clip, title, candidate, exam, onClose }) => {
  const [part, setPart] = useState(0);
  const [failed, setFailed] = useState(false);
  const pendingSeekRef = useRef<number | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null);

  useEffect(() => { setPart(0); setFailed(false); pendingSeekRef.current = null; }, [clip?.id]);
  useEffect(() => {
    if (!clip) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [clip, onClose]);
  if (!clip) return null;

  const parts = clip.parts || [];
  const current = parts[part];
  const label = title || clipLabel(clip);
  // The part holding the incident moment (part start times are the candidate's clock, like eventAt).
  const eventPart = clip.eventAt != null
    ? parts.findIndex(p => p.startedAt != null && p.endedAt != null && clip.eventAt! >= p.startedAt && clip.eventAt! <= p.endedAt)
    : -1;

  const jumpToIncident = () => {
    if (eventPart < 0 || clip.eventAt == null) return;
    const offset = Math.max(0, (clip.eventAt - (parts[eventPart].startedAt || clip.eventAt)) / 1000 - 2);
    setFailed(false);
    if (eventPart === part && videoRef.current) {
      try { videoRef.current.currentTime = offset; void videoRef.current.play().catch(() => {}); } catch { /* not seekable */ }
    } else {
      pendingSeekRef.current = offset;
      setPart(eventPart);
    }
  };

  return (
    <div className="fixed inset-0 z-[310] bg-slate-950/80 flex items-center justify-center p-2 sm:p-4" onClick={onClose}>
      <div
        className="bg-white rounded-xl shadow-2xl w-full max-w-5xl max-h-[96vh] flex flex-col overflow-hidden"
        onClick={e => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={`Evidence clip: ${label}`}
      >
        <div className="flex items-start justify-between gap-3 p-3 sm:p-4 border-b border-slate-200">
          <div className="min-w-0">
            <h4 className="font-semibold text-slate-900 text-base flex items-center gap-2"><Film size={16} className="text-[var(--lsc-primary)]" /> {label}</h4>
            <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs text-slate-600">
              {candidate && <span><span className="text-slate-400">Candidate:</span> {candidate}</span>}
              {exam && <span><span className="text-slate-400">Exam:</span> {exam}</span>}
              {clip.eventAt != null && <span><span className="text-slate-400">Incident:</span> {new Date(clip.eventAt).toLocaleString()}</span>}
              {clip.startedAt != null && clip.endedAt != null && (
                <span><span className="text-slate-400">Clip:</span> {formatClock(clip.endedAt - clip.startedAt)} · {formatSize(clip.sizeBytes)}</span>
              )}
              <span className={clip.countsTowardLimit ? 'font-semibold text-rose-700' : 'text-slate-500'}>
                {clip.countsTowardLimit ? 'Counted toward a limit' : 'For review only — not counted'}
              </span>
              {clip.incidentIds.length > 1 && <span className="text-slate-500">covers {clip.incidentIds.length} incidents</span>}
            </div>
          </div>
          <button type="button" onClick={onClose} className="p-2 rounded-lg text-slate-600 hover:bg-slate-100" title="Close (Esc)" aria-label="Close">
            <X size={18} />
          </button>
        </div>
        <div className="flex-1 min-h-0 bg-black flex items-center justify-center">
          {!current ? (
            <p className="text-sm text-slate-300 py-16">This clip has no video.</p>
          ) : failed ? (
            <div className="flex flex-col items-center gap-3 py-16 text-white">
              <p className="text-sm text-slate-300">This part could not be played in the browser.</p>
              <a href={`${current.url}&dl=1`} download className="inline-flex items-center gap-1 text-xs px-4 py-2 rounded-lg bg-white/10 hover:bg-white/20 border border-white/20">
                <Download size={13} /> Download to play in VLC
              </a>
            </div>
          ) : (
            <video
              key={`${clip.id}-${part}`}
              ref={videoRef}
              src={current.url}
              controls
              autoPlay
              playsInline
              preload="auto"
              className="w-full h-auto max-h-[72vh]"
              onLoadedMetadata={() => {
                const seek = pendingSeekRef.current;
                pendingSeekRef.current = null;
                if (seek != null && videoRef.current) {
                  try { videoRef.current.currentTime = seek; } catch { /* not seekable */ }
                }
              }}
              onEnded={() => { if (part < parts.length - 1) setPart(part + 1); }}
              onError={() => setFailed(true)}
            />
          )}
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 p-3 border-t border-slate-200 text-xs">
          <div className="flex items-center gap-1">
            <button type="button" disabled={part === 0} onClick={() => { setFailed(false); setPart(part - 1); }} className="p-1.5 rounded-lg border border-slate-200 disabled:opacity-40" aria-label="Previous part">
              <ChevronLeft size={14} />
            </button>
            <span className="px-2 text-slate-600">Part {Math.min(part + 1, parts.length)} of {parts.length}{eventPart === part ? ' · incident' : ''}</span>
            <button type="button" disabled={part >= parts.length - 1} onClick={() => { setFailed(false); setPart(part + 1); }} className="p-1.5 rounded-lg border border-slate-200 disabled:opacity-40" aria-label="Next part">
              <ChevronRight size={14} />
            </button>
            {eventPart >= 0 && (
              <button type="button" onClick={jumpToIncident} className="ml-2 inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-200 text-slate-700 hover:bg-slate-50">
                <Crosshair size={12} /> Jump to incident
              </button>
            )}
          </div>
          {current && (
            <a href={`${current.url}&dl=1`} download className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-200 text-slate-700 hover:bg-slate-50">
              <Download size={12} /> Download part {part + 1}
            </a>
          )}
        </div>
      </div>
    </div>
  );
};
