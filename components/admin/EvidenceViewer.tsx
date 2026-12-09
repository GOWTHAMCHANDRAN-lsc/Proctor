import React, { useEffect, useState } from 'react';
import { Download, X, ZoomIn, ZoomOut } from 'lucide-react';
import { apiGet } from '../../services/api';
import { formatEpisodeDuration } from '../../services/violationEpisodes';

/**
 * Evidence images on the admin screens.
 *
 * Violation evidence is a combined camera + screen JPEG (~1280x480, 100-250 KB), so feeds poll
 * without images (noSnapshots=1) and fetch only the ones on screen, by id, through this cache.
 */

const imageCache = new Map<string, string | null>();
const inFlight = new Set<string>();

/** Only an inline image from a candidate's browser is ever rendered. */
export const isEvidenceImage = (value: unknown): value is string =>
  typeof value === 'string' && /^data:image\/(png|jpe?g|webp|gif);base64,/.test(value);

/** Evidence images for the given violation ids (undefined = still loading, null = none). */
export const useEvidenceImages = (ids: Array<string | number>): Record<string, string | null | undefined> => {
  const key = ids.map(String).join(',');
  const [, setVersion] = useState(0);
  useEffect(() => {
    const missing = Array.from(new Set(key ? key.split(',') : []))
      .filter(id => id && !imageCache.has(id) && !inFlight.has(id));
    if (missing.length === 0) return;
    let alive = true;
    missing.forEach(id => inFlight.add(id));
    (async () => {
      for (let i = 0; i < missing.length; i += 100) {
        const chunk = missing.slice(i, i + 100);
        try {
          const data = await apiGet<{ violations: Array<{ id: number | string; snapshot?: string | null }> }>(
            `violations.php?limit=${chunk.length}&ids=${chunk.map(encodeURIComponent).join(',')}`
          );
          const byId = new Map((data?.violations || []).map(v => [String(v.id), v.snapshot ?? null]));
          chunk.forEach(id => imageCache.set(id, isEvidenceImage(byId.get(id)) ? (byId.get(id) as string) : null));
        } catch {
          // leave uncached: retried on the next render that asks for it
        } finally {
          chunk.forEach(id => inFlight.delete(id));
        }
      }
      if (alive) setVersion(v => v + 1);
    })();
    return () => { alive = false; };
  }, [key]);
  const out: Record<string, string | null | undefined> = {};
  (key ? key.split(',') : []).forEach(id => { out[id] = imageCache.get(id); });
  return out;
};

export interface EvidenceDetails {
  src: string;
  title: string;
  /** Incident start. */
  at: number;
  durationMs?: number;
  count?: number;
  candidate?: string;
  exam?: string;
  description?: string;
  /** "Counted · warning 2 of 3" / "For review only — not counted". */
  counting?: string;
  severity?: string;
}

/** A large, clickable evidence preview. */
export const EvidenceThumb: React.FC<{
  src: string | null | undefined;
  loading?: boolean;
  alt: string;
  onOpen: () => void;
  className?: string;
}> = ({ src, loading, alt, onOpen, className }) => {
  if (!src) {
    return loading ? (
      <div className={`rounded-lg border border-slate-200 bg-slate-100 animate-pulse aspect-[8/3] ${className || ''}`} aria-label="Loading evidence image" />
    ) : null;
  }
  return (
    <button
      type="button"
      onClick={onOpen}
      className={`group relative block rounded-lg overflow-hidden border border-slate-200 bg-slate-900 hover:ring-2 hover:ring-blue-300 focus:outline-none focus:ring-2 focus:ring-blue-400 ${className || ''}`}
      title="Click to enlarge"
    >
      <img src={src} alt={alt} loading="lazy" className="w-full h-auto block" />
      <span className="absolute right-2 top-2 inline-flex items-center gap-1 rounded-md bg-slate-900/75 px-2 py-1 text-[10px] font-semibold text-white opacity-90 group-hover:opacity-100">
        <ZoomIn size={12} /> Enlarge
      </span>
    </button>
  );
};

/** Click-to-zoom evidence viewer with the incident's details. Esc / backdrop click closes. */
export const EvidenceLightbox: React.FC<{ evidence: EvidenceDetails | null; onClose: () => void }> = ({ evidence, onClose }) => {
  const [zoomed, setZoomed] = useState(false);
  useEffect(() => { setZoomed(false); }, [evidence?.src]);
  useEffect(() => {
    if (!evidence) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [evidence, onClose]);
  if (!evidence) return null;

  const fileName = `evidence-${new Date(evidence.at).toISOString().replace(/[:.]/g, '-')}.jpg`;
  return (
    <div className="fixed inset-0 z-[300] bg-slate-950/80 flex items-center justify-center p-2 sm:p-4" onClick={onClose}>
      <div
        className="bg-white rounded-xl shadow-2xl w-full max-w-[1400px] max-h-[96vh] flex flex-col overflow-hidden"
        onClick={e => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={`Evidence: ${evidence.title}`}
      >
        <div className="flex items-start justify-between gap-3 p-3 sm:p-4 border-b border-slate-200">
          <div className="min-w-0">
            <h4 className="font-semibold text-slate-900 text-base">{evidence.title}</h4>
            <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs text-slate-600">
              {evidence.candidate && <span><span className="text-slate-400">Candidate:</span> {evidence.candidate}</span>}
              {evidence.exam && <span><span className="text-slate-400">Exam:</span> {evidence.exam}</span>}
              <span><span className="text-slate-400">Started:</span> {new Date(evidence.at).toLocaleString()}</span>
              {typeof evidence.durationMs === 'number' && evidence.durationMs >= 1000 && (
                <span><span className="text-slate-400">Duration:</span> {formatEpisodeDuration(evidence.durationMs)}</span>
              )}
              {typeof evidence.count === 'number' && evidence.count > 1 && (
                <span><span className="text-slate-400">Detections:</span> {evidence.count}</span>
              )}
              {evidence.severity && <span><span className="text-slate-400">Severity:</span> {evidence.severity}</span>}
            </div>
            {evidence.counting && (
              <div className="mt-1 text-xs font-semibold text-slate-700">{evidence.counting}</div>
            )}
          </div>
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={() => setZoomed(z => !z)}
              className="p-2 rounded-lg text-slate-600 hover:bg-slate-100"
              title={zoomed ? 'Fit to window' : 'Actual size'}
              aria-label={zoomed ? 'Fit to window' : 'Actual size'}
            >
              {zoomed ? <ZoomOut size={18} /> : <ZoomIn size={18} />}
            </button>
            <a
              href={evidence.src}
              download={fileName}
              className="p-2 rounded-lg text-slate-600 hover:bg-slate-100"
              title="Download image"
              aria-label="Download image"
            >
              <Download size={18} />
            </a>
            <button type="button" onClick={onClose} className="p-2 rounded-lg text-slate-600 hover:bg-slate-100" title="Close (Esc)" aria-label="Close">
              <X size={18} />
            </button>
          </div>
        </div>
        <div className={`flex-1 min-h-0 bg-slate-900 ${zoomed ? 'overflow-auto' : 'overflow-hidden flex items-center justify-center'}`}>
          <img
            src={evidence.src}
            alt={`Evidence: ${evidence.title}`}
            onClick={() => setZoomed(z => !z)}
            className={zoomed ? 'max-w-none cursor-zoom-out' : 'max-w-full max-h-[78vh] object-contain cursor-zoom-in'}
          />
        </div>
        {evidence.description && (
          <div className="p-3 sm:p-4 border-t border-slate-200 text-sm text-slate-600">{evidence.description}</div>
        )}
      </div>
    </div>
  );
};
