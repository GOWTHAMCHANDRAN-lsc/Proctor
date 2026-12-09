import React, { useEffect, useMemo, useState } from 'react';
import { ShieldAlert, X } from 'lucide-react';
import { apiGet } from '../../services/api';
import { formatEpisodeDuration, groupViolationEpisodes } from '../../services/violationEpisodes';
import { countingLabel, violationDisplayLabel } from '../../services/violationLabels';
import { EvidenceLightbox, EvidenceThumb, useEvidenceImages, type EvidenceDetails } from './EvidenceViewer';
import { EvidenceClipPlayer, PlayClipButton, findClipForIncident } from './EvidenceClipPlayer';
import type { EvidenceClip } from '../../types';

interface Row {
  id: number | string;
  sessionId?: number | null;
  examId: string;
  studentId: string;
  type: string;
  timestamp: number;
  description?: string;
  snapshot?: string | null;
  hasSnapshot?: boolean;
  metadata?: Record<string, any> | null;
}

/**
 * One attempt's proctoring incidents with their evidence (combined camera + screen images), grouped
 * the same way as every other admin screen. Opened from the Monitoring session list.
 */
export const IncidentEvidenceDialog: React.FC<{
  examId: string;
  studentId: string;
  /** Attempt start; events before it (an earlier attempt) are left out. */
  fromTs: number;
  /** Start of a newer attempt, if any. */
  toTs?: number | null;
  candidate: string;
  examTitle: string;
  onClose: () => void;
}> = ({ examId, studentId, fromTs, toTs, candidate, examTitle, onClose }) => {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [evidenceView, setEvidenceView] = useState<EvidenceDetails | null>(null);
  // Evidence clips of this candidate's attempts (exam recording mode "Evidence clips").
  const [clips, setClips] = useState<EvidenceClip[]>([]);
  const [clipView, setClipView] = useState<{ clip: EvidenceClip; title: string } | null>(null);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const params = new URLSearchParams({ examId, studentId, limit: '2000', noSnapshots: '1' });
        const data = await apiGet<{ violations: Row[] }>(`violations.php?${params.toString()}`);
        if (!alive) return;
        const list = (data?.violations || []).filter(v =>
          v.timestamp >= fromTs - 60_000 && (!toTs || v.timestamp < toTs));
        setRows(list);
      } catch {
        if (alive) setError('Could not load the proctoring events for this attempt.');
      }
    })();
    return () => { alive = false; };
  }, [examId, studentId, fromTs, toTs]);

  useEffect(() => {
    let alive = true;
    const params = new URLSearchParams({ mode: 'clips', examId, studentId });
    apiGet<{ clips: EvidenceClip[] }>(`recordings.php?${params.toString()}`)
      .then(data => { if (alive) setClips(data?.clips || []); })
      .catch(() => { /* no clips: the button just stays hidden */ });
    return () => { alive = false; };
  }, [examId, studentId]);

  useEffect(() => {
    if (evidenceView || clipView) return; // the lightbox / player owns Escape while it is open
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, evidenceView, clipView]);

  const incidents = useMemo(() => groupViolationEpisodes(
    (rows || []).map(v => ({ ...v, snapshot: v.snapshot || (v.hasSnapshot ? `id:${v.id}` : null) })),
  ).sort((a, b) => b.startTs - a.startTs), [rows]);
  const images = useEvidenceImages(incidents
    .map(ep => (typeof ep.snapshot === 'string' && ep.snapshot.startsWith('id:') ? ep.snapshot.slice(3) : ''))
    .filter(Boolean));
  const countedTotal = incidents.filter(ep => ep.counted === true).length;

  return (
    <>
    <div className="fixed inset-0 z-[250] bg-slate-900/50 flex items-center justify-center p-2 sm:p-4" onClick={onClose}>
      <div
        className="bg-white rounded-xl shadow-2xl w-full max-w-4xl max-h-[94vh] flex flex-col overflow-hidden"
        onClick={e => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={`Proctoring evidence: ${candidate}`}
      >
        <div className="flex items-start justify-between gap-3 p-4 border-b border-slate-200">
          <div className="min-w-0">
            <h3 className="font-semibold text-slate-900 flex items-center gap-2">
              <ShieldAlert size={16} className="text-rose-600" /> Proctoring evidence
            </h3>
            <p className="text-xs text-slate-500 mt-0.5 truncate">{candidate} · {examTitle} · attempt started {new Date(fromTs).toLocaleString()}</p>
            {rows && (
              <p className="text-xs text-slate-500 mt-0.5">
                {incidents.length} incident{incidents.length === 1 ? '' : 's'} · {countedTotal} counted toward a violation limit
              </p>
            )}
          </div>
          <button type="button" onClick={onClose} className="p-2 rounded-lg text-slate-500 hover:bg-slate-100" aria-label="Close" title="Close (Esc)">
            <X size={18} />
          </button>
        </div>
        <div className="flex-1 overflow-y-auto p-4 space-y-3 bg-slate-50">
          {error && <p className="text-sm text-rose-700">{error}</p>}
          {!rows && !error && <p className="text-sm text-slate-400">Loading…</p>}
          {rows && incidents.length === 0 && <p className="text-sm text-slate-500">No proctoring events were recorded for this attempt.</p>}
          {incidents.map(ep => {
            const label = violationDisplayLabel(ep.type, ep.first.metadata);
            const counting = countingLabel(ep.counted, ep.warning, ep.reviewReason);
            const ref = typeof ep.snapshot === 'string' && ep.snapshot.startsWith('id:') ? ep.snapshot.slice(3) : '';
            const image = ref ? images[ref] : null;
            const firstText = ep.first.description || '';
            const lastText = ep.last.description || '';
            return (
              <div key={ep.key} className={`rounded-lg border p-3 bg-white ${ep.counted === false ? 'border-slate-200' : 'border-rose-200'}`}>
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="font-semibold text-sm text-slate-900">{label}</div>
                  <div className="text-xs text-slate-400">{new Date(ep.startTs).toLocaleString()}</div>
                </div>
                <div className="mt-1 flex flex-wrap gap-1.5 text-[10px]">
                  {ep.durationMs >= 1000 && (
                    <span className="px-2 py-0.5 rounded-full border border-slate-200 bg-slate-50 text-slate-600">
                      lasted {formatEpisodeDuration(ep.durationMs)} · {ep.count} detection{ep.count === 1 ? '' : 's'}
                    </span>
                  )}
                  {counting && (
                    <span className={`px-2 py-0.5 rounded-full border ${ep.counted ? 'border-rose-200 bg-rose-50 text-rose-700' : 'border-slate-200 bg-white text-slate-500'}`}>{counting}</span>
                  )}
                  {(ep.first.metadata?.aiEngine === 'browser' || ep.first.metadata?.aiEngine === 'server') && (
                    <span
                      className="px-2 py-0.5 rounded-full border border-slate-200 bg-white text-slate-500"
                      title="Where the camera AI analysed this reading: in the candidate's browser, or on the server"
                    >
                      AI: {ep.first.metadata.aiEngine === 'browser' ? 'in browser' : 'server'}
                    </span>
                  )}
                </div>
                {firstText && <p className="text-xs text-slate-600 mt-1">{firstText}</p>}
                {lastText && lastText !== firstText && <p className="text-xs text-slate-500">{lastText}</p>}
                {(() => {
                  const clip = findClipForIncident(
                    clips,
                    typeof ep.first.metadata?.incidentId === 'string' ? ep.first.metadata.incidentId : null,
                    ep.startTs,
                    ep.first.sessionId,
                  );
                  return clip ? <PlayClipButton className="mt-2" clip={clip} onPlay={c => setClipView({ clip: c, title: label })} /> : null;
                })()}
                {ref && (
                  <EvidenceThumb
                    src={image}
                    loading={image === undefined}
                    alt={`Evidence: ${label}`}
                    className="mt-2 w-full max-w-[560px]"
                    onOpen={() => image && setEvidenceView({
                      src: image,
                      title: label,
                      at: ep.startTs,
                      durationMs: ep.durationMs,
                      count: ep.count,
                      candidate,
                      exam: examTitle,
                      description: [firstText, lastText !== firstText ? lastText : ''].filter(Boolean).join(' '),
                      counting,
                      severity: typeof ep.first.metadata?.severity === 'string' ? ep.first.metadata.severity : undefined,
                    })}
                  />
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
    <EvidenceLightbox evidence={evidenceView} onClose={() => setEvidenceView(null)} />
    <EvidenceClipPlayer clip={clipView?.clip ?? null} title={clipView?.title} candidate={candidate} exam={examTitle} onClose={() => setClipView(null)} />
    </>
  );
};
