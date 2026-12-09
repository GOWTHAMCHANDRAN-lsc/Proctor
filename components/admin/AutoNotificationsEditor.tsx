import React, { useState } from 'react';
import { AlertCircle, Bell, CheckCircle, Clock, Info, Mail, MessageCircle, Plus, Trash2 } from 'lucide-react';
import type { AutoNotification, AutoNotificationKind, Exam, ExamMailAttachment, ExamMailKind } from '../../types';
import { epochToZonedInput, formatDateTimeInZone, resolveExamTimezone, zonedInputToEpoch } from '../../services/timezone';
import { AttachFileOption } from './ExamEmailsEditor';

// "Automatic notifications" section of the exam editor, plus the helpers the editor, the exam cards
// and the save path share. Rows are stored by api/notify_schedules.php and fired every minute by
// scripts/notify_worker.php, which creates an ordinary background send (the same email / WhatsApp
// message and link as the Notify / Reminder buttons; the exam's uploaded file only when the row's
// "Attach" is ticked, off by default), for the assigned students who have not started the exam. Keep the rules here in step with notify_schedules_prepare() and
// notify_schedule_run() on the server.

/** A row first looked at more than this long after its time is skipped once the exam has started. */
export const AUTO_GRACE_MS = 30 * 60000;
export const AUTO_MAX_ROWS = 20;
const AUTO_MAX_OFFSET_MINUTES = 60 * 24 * 60;

const UNIT_MINUTES = { minutes: 1, hours: 60, days: 1440 } as const;
type OffsetUnit = keyof typeof UNIT_MINUTES;

export const AUTO_KIND_LABEL: Record<AutoNotificationKind, string> = {
  NOTIFY: 'Invitation (with link)',
  REMINDER: 'Reminder (no link)',
  BOTH: 'Invitation + reminder',
};
const AUTO_KIND_HINT: Record<AutoNotificationKind, string> = {
  NOTIFY: 'The invitation with each student’s exam link, to every assigned student who has not started.',
  REMINDER: 'The reminder (no link), to every assigned student who has not started — same as the Remind button.',
  BOTH: 'The invitation to students never sent a link, and the reminder to those who were.',
};

let keySeq = 0;
const newKey = () => `auto-${Date.now().toString(36)}-${(keySeq++).toString(36)}`;

const unitForOffset = (minutes: number): OffsetUnit =>
  minutes > 0 && minutes % 1440 === 0 ? 'days' : minutes > 0 && minutes % 60 === 0 ? 'hours' : 'minutes';

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** When a row sends: start − offset (relative, follows the start time) or its exact time. NaN when unknown. */
export const autoDueAt = (row: AutoNotification, startTime?: number): number => {
  if (row.timing === 'RELATIVE') return isNum(startTime) && isNum(row.offsetMinutes) ? startTime - row.offsetMinutes * 60000 : NaN;
  return isNum(row.sendAt) ? row.sendAt : NaN;
};

/** "1 hour before the start" / short "1h before". */
export const describeOffset = (minutes: number, short = false): string => {
  if (minutes === 0) return short ? 'at start' : 'at the start';
  const unit = unitForOffset(minutes);
  const n = minutes / UNIT_MINUTES[unit];
  if (short) return `${n}${unit === 'days' ? 'd' : unit === 'hours' ? 'h' : ' min'} before`;
  const word = unit === 'days' ? 'day' : unit === 'hours' ? 'hour' : 'minute';
  return `${n} ${word}${n === 1 ? '' : 's'} before the start`;
};

const fromNow = (ms: number, now: number): string => {
  const mins = Math.round((ms - now) / 60000);
  if (mins <= 0) return 'now';
  if (mins < 60) return `in ${mins} min`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `in ${hours} h`;
  return `in ${Math.round(hours / 24)} days`;
};

/** WhatsApp template kinds a row's sends use. */
const waKindsFor = (kind: AutoNotificationKind): ExamMailKind[] =>
  kind === 'NOTIFY' ? ['INVITE'] : kind === 'REMINDER' ? ['REMINDER'] : ['INVITE', 'REMINDER'];

const waUsable = (kind: AutoNotificationKind, waReadyFor: (k: ExamMailKind) => boolean) => waKindsFor(kind).some(waReadyFor);

/** Time, type or channels differ from the stored row (a sent/skipped row then sends again on save). */
export const autoRowChanged = (row: AutoNotification, loaded?: AutoNotification): boolean =>
  !loaded
  || row.kind !== loaded.kind
  || row.timing !== loaded.timing
  || (row.timing === 'RELATIVE' ? row.offsetMinutes !== loaded.offsetMinutes : row.sendAt !== loaded.sendAt)
  || row.useEmail !== loaded.useEmail
  || row.useWhatsApp !== loaded.useWhatsApp;

/**
 * True when the row will be waiting to send after this save, so its time must still be ahead: new,
 * changed, a waiting row switched back on, or a relative row whose exam start moved. Mirrors the
 * server's check, plus the start-time case (the server lets that through and fires the row at once
 * if the exam has not started — the editor asks the admin to decide instead).
 */
const autoRowWillWait = (row: AutoNotification, loaded: AutoNotification | undefined, startChanged: boolean): boolean => {
  if (!row.enabled) return false;
  if (!row.id || !loaded) return true;
  const changed = autoRowChanged(row, loaded);
  const status = loaded.status ?? 'SCHEDULED';
  if (status === 'SENT' || status === 'SKIPPED') return changed;
  if (status === 'SCHEDULED') return changed || !loaded.enabled || (row.timing === 'RELATIVE' && startChanged);
  return false;
};

export interface AutoContext {
  startTime?: number;
  endTime?: number;
  status?: Exam['status'];
  waReadyFor: (kind: ExamMailKind) => boolean;
  loaded: Map<number, AutoNotification>;
  startChanged: boolean;
  now?: number;
}

/** Why the exam cannot be saved with these rows (empty = fine). Switched-off rows only need to be well-formed. */
export const autoNotificationProblems = (rows: AutoNotification[], ctx: AutoContext): string[] => {
  const now = ctx.now ?? Date.now();
  const problems: string[] = [];
  if (rows.length > AUTO_MAX_ROWS) problems.push(`At most ${AUTO_MAX_ROWS} automatic notifications per exam.`);
  rows.forEach((row, i) => {
    const label = `Automatic notification ${i + 1}`;
    if (!row.useEmail && !row.useWhatsApp) { problems.push(`${label}: tick Email, WhatsApp or both.`); return; }
    if (row.timing === 'RELATIVE') {
      if (!isNum(row.offsetMinutes) || !Number.isInteger(row.offsetMinutes) || row.offsetMinutes < 0 || row.offsetMinutes > AUTO_MAX_OFFSET_MINUTES) {
        problems.push(`${label}: the time before the start must be between 0 minutes and 60 days.`); return;
      }
    } else if (!isNum(row.sendAt)) {
      problems.push(`${label}: choose the date and time to send.`); return;
    }
    if (!row.enabled) return;
    if (!row.useEmail && !waUsable(row.kind, ctx.waReadyFor)) {
      problems.push(`${label}: WhatsApp is not set up for this message. Tick Email or switch it off.`); return;
    }
    if (autoRowWillWait(row, row.id ? ctx.loaded.get(row.id) : undefined, ctx.startChanged)) {
      const due = autoDueAt(row, ctx.startTime);
      if (isNum(due) && due < now - 60000) problems.push(`${label}: its time has already passed. Pick a later time or switch it off.`);
      else if (isNum(due) && isNum(ctx.endTime) && due >= ctx.endTime) problems.push(`${label}: it is not before the exam ends. Pick an earlier time or switch it off.`);
    }
  });
  return problems;
};

type Tone = 'ok' | 'warn' | 'error' | 'muted' | 'done';

/** What a row will do (or did), shown under it. */
export const autoRowStatus = (row: AutoNotification, ctx: AutoContext): { tone: Tone; text: string; detail?: string } => {
  const now = ctx.now ?? Date.now();
  const loaded = row.id ? ctx.loaded.get(row.id) : undefined;
  const status = loaded?.status ?? row.status ?? 'SCHEDULED';
  const changed = !!loaded && autoRowChanged(row, loaded);
  if (loaded && changed && (status === 'SENT' || status === 'SKIPPED')) {
    return { tone: 'warn', text: `Changed — this was already ${status === 'SENT' ? 'sent' : 'skipped'}; saving schedules it again.` };
  }
  if (status === 'FIRING') return { tone: 'ok', text: 'Being sent now.' };
  if (status === 'SENT') {
    const r = loaded?.result ?? row.result;
    const counts = r ? [r.invited ? `${r.invited} invitation${r.invited === 1 ? '' : 's'}` : '', r.reminded ? `${r.reminded} reminder${r.reminded === 1 ? '' : 's'}` : ''].filter(Boolean).join(', ') : '';
    const when = isNum(loaded?.firedAt ?? row.firedAt) ? new Date((loaded?.firedAt ?? row.firedAt) as number).toLocaleString() : '';
    return { tone: 'done', text: `Sent${when ? ` ${when}` : ''}${counts ? ` · ${counts} queued` : ''}. Progress shows on the exam card as an Automatic send.`, detail: loaded?.lastError ?? row.lastError ?? undefined };
  }
  if (status === 'SKIPPED') return { tone: 'muted', text: `Skipped: ${loaded?.lastError ?? row.lastError ?? 'not sent'}` };
  if (!row.enabled) return { tone: 'muted', text: 'Off — will not send.' };
  if (!row.useEmail && !waUsable(row.kind, ctx.waReadyFor)) return { tone: 'error', text: 'Will not send: WhatsApp is not set up for this message. Tick Email.' };
  const due = autoDueAt(row, ctx.startTime);
  if (!isNum(due)) return { tone: 'error', text: 'Choose when to send.' };
  if (isNum(ctx.endTime) && due >= ctx.endTime) return { tone: 'error', text: 'Will not send: that is after the exam ends.' };
  const willWait = autoRowWillWait(row, loaded, ctx.startChanged);
  if (due < now - 60000) {
    if (willWait) return { tone: 'error', text: 'That time has already passed. Pick a later time or switch it off.' };
    if (ctx.status !== 'PUBLISHED') return { tone: 'muted', text: 'Will not send: its time passed while the exam was not published.' };
    const started = isNum(ctx.startTime) && now >= ctx.startTime;
    return now - due <= AUTO_GRACE_MS || !started
      ? { tone: 'ok', text: 'Due — sends within a minute.', detail: row.lastError ?? undefined }
      : { tone: 'muted', text: 'Will not send: its time passed more than 30 minutes ago and the exam has started.' };
  }
  const suffix = row.id ? '' : ' Saved with the exam.';
  if (ctx.status !== 'PUBLISHED') return { tone: 'warn', text: `Will not send unless the exam is published by then.${suffix}` };
  return { tone: 'ok', text: `Scheduled — ${fromNow(due, now)}.${suffix}`, detail: row.lastError ?? undefined };
};

/**
 * Rows as the editor works on them (stable keys, the unit each offset is typed in). When an exam has
 * no rows but still has the old "24 hours / 1 hour before" switches on, those become rows — switched
 * off, because the old switches never sent anything and turning them into real sends must be the
 * admin's choice. `convertedLegacy` tells the editor to clear the old switches and say so.
 */
export const prepareAutoNotificationsForEdit = (exam: Partial<Exam>): { rows: AutoNotification[]; convertedLegacy: boolean } => {
  const rows: AutoNotification[] = (exam.autoNotifications || []).map(r => ({
    ...r,
    key: newKey(),
    offsetUnit: r.timing === 'RELATIVE' ? unitForOffset(r.offsetMinutes ?? 0) : undefined,
  }));
  const legacy = exam.notificationConfig;
  if (rows.length === 0 && legacy?.enabled && (legacy.reminders?.hours24 || legacy.reminders?.hours1)) {
    const make = (minutes: number): AutoNotification => ({
      key: newKey(), kind: 'REMINDER', timing: 'RELATIVE', offsetMinutes: minutes, sendAt: null, offsetUnit: unitForOffset(minutes),
      useEmail: true, useWhatsApp: false, enabled: false, legacy: true,
    });
    if (legacy.reminders.hours24) rows.push(make(1440));
    if (legacy.reminders.hours1) rows.push(make(60));
    return { rows, convertedLegacy: true };
  }
  return { rows, convertedLegacy: false };
};

/**
 * Rows for a duplicated / imported exam: the settings without ids or results, and a row whose time
 * does not fall inside the new exam's future (an exact time copied from the source, or a relative
 * row the new start makes past) is copied switched off, so the copy always saves.
 */
export const copyAutoNotifications = (rows: AutoNotification[] | undefined, startTime: number, endTime: number): AutoNotification[] =>
  (Array.isArray(rows) ? rows : [])
    .filter(r => r && (r.kind === 'NOTIFY' || r.kind === 'REMINDER' || r.kind === 'BOTH') && (r.timing === 'RELATIVE' || r.timing === 'ABSOLUTE'))
    .slice(0, AUTO_MAX_ROWS)
    .map(r => {
      const due = autoDueAt(r, startTime);
      const fits = isNum(due) && due > Date.now() + 5 * 60000 && due < endTime;
      return {
        kind: r.kind, timing: r.timing, offsetMinutes: r.timing === 'RELATIVE' ? r.offsetMinutes ?? 0 : null,
        sendAt: r.timing === 'ABSOLUTE' ? r.sendAt ?? null : null,
        useEmail: !!r.useEmail || !r.useWhatsApp, useWhatsApp: !!r.useWhatsApp, enabled: !!r.enabled && fits,
      };
    });

/**
 * What the save sends: the settings and ids only (status / editor fields are not stored from the client).
 * `hasAttachment` = the exam will have an uploaded file after this save; without one "Attach" is saved
 * off, so a file uploaded later is never sent by a row ticked for an earlier, removed file.
 */
export const autoNotificationsPayload = (rows: AutoNotification[], hasAttachment = true): AutoNotification[] =>
  rows.map(r => ({
    ...(r.id ? { id: r.id } : {}),
    kind: r.kind, timing: r.timing,
    offsetMinutes: r.timing === 'RELATIVE' ? r.offsetMinutes : null,
    sendAt: r.timing === 'ABSOLUTE' ? r.sendAt : null,
    useEmail: r.useEmail, useWhatsApp: r.useWhatsApp, enabled: r.enabled,
    attachFile: hasAttachment && r.useEmail && !!r.attachFile,
  }));

/** The exam card's chip: the next automatic send, or that the exam must be published. null = nothing to show. */
export const autoNotificationBadge = (exam: Exam, now = Date.now()): { text: string; title: string; active: boolean } | null => {
  const waiting = (exam.autoNotifications || []).filter(r => r.enabled && (r.status ?? 'SCHEDULED') === 'SCHEDULED');
  if (waiting.length === 0) return null;
  const tz = resolveExamTimezone(exam.timezone);
  const upcoming = waiting
    .map(r => ({ r, due: autoDueAt(r, exam.startTime) }))
    .filter(x => isNum(x.due) && x.due < exam.endTime && x.due > now - 60000)
    .sort((a, b) => a.due - b.due);
  if (upcoming.length === 0) return null;
  if (exam.status !== 'PUBLISHED') {
    return { text: `Auto: ${upcoming.length} set · publish to send`, title: 'Automatic notifications only send while the exam is published.', active: false };
  }
  const { r, due } = upcoming[0];
  const when = r.timing === 'RELATIVE' ? describeOffset(r.offsetMinutes ?? 0, true) : formatDateTimeInZone(due, tz);
  const channels = [r.useEmail ? 'Email' : '', r.useWhatsApp ? 'WA' : ''].filter(Boolean).join('+');
  return {
    text: `Auto: next ${when} (${channels})`,
    title: `Next automatic notification: ${AUTO_KIND_LABEL[r.kind]}, ${formatDateTimeInZone(due, tz)}. ${upcoming.length} still to send.`,
    active: true,
  };
};

const TONE_CLASS: Record<Tone, string> = {
  ok: 'text-teal-700',
  done: 'text-teal-700',
  warn: 'text-amber-700',
  error: 'text-rose-600',
  muted: 'text-slate-500',
};

interface AutoNotificationsEditorProps {
  rows: AutoNotification[];
  onChange: (rows: AutoNotification[]) => void;
  exam: { startTime?: number; endTime?: number; timezone?: string; status?: Exam['status'] };
  waReadyFor: (kind: ExamMailKind) => boolean;
  loaded: Map<number, AutoNotification>;
  startChanged: boolean;
  /** The old 24h / 1h switches were converted into the rows marked `legacy`. */
  convertedLegacy: boolean;
  /** The exam's uploaded email file (including an unsaved change); each row can tick "Attach" for it. */
  attachment?: ExamMailAttachment | null;
  /** Extra content at the bottom (the legacy invitation wording sub-section). */
  children?: React.ReactNode;
}

export const AutoNotificationsEditor: React.FC<AutoNotificationsEditorProps> = ({ rows, onChange, exam, waReadyFor, loaded, startChanged, convertedLegacy, attachment, children }) => {
  const tz = resolveExamTimezone(exam.timezone);
  const now = Date.now();
  const ctx: AutoContext = { startTime: exam.startTime, endTime: exam.endTime, status: exam.status, waReadyFor, loaded, startChanged, now };
  const update = (key: string | undefined, patch: Partial<AutoNotification>) =>
    onChange(rows.map(r => (r.key === key ? { ...r, ...patch, legacy: false } : r)));
  const remove = (key: string | undefined) => onChange(rows.filter(r => r.key !== key));
  // What is being typed in each row's "how long before" box. The saved value only changes on a
  // valid number, but the box shows the text as typed, so it can be cleared and retyped (it used to
  // snap back to the old number the moment it was emptied).
  const [offsetDrafts, setOffsetDrafts] = useState<Record<string, string>>({});
  const add = (kind: AutoNotificationKind, offsetMinutes: number, whatsapp: boolean) => {
    if (rows.length >= AUTO_MAX_ROWS) return;
    onChange([...rows, {
      key: newKey(), kind, timing: 'RELATIVE', offsetMinutes, sendAt: null, offsetUnit: unitForOffset(offsetMinutes),
      useEmail: true, useWhatsApp: whatsapp && waUsable(kind, waReadyFor), enabled: true,
    }]);
  };
  const full = rows.length >= AUTO_MAX_ROWS;
  const presetClass = 'inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs font-medium disabled:opacity-50';

  return (
    <div className="lsc-panel p-6 space-y-4">
      <div>
        <h3 className="font-semibold text-slate-800 flex items-center gap-2">
          <Bell size={16} /> Automatic notifications
        </h3>
        <p className="text-xs text-slate-500 mt-1">
          Send the invitation or a reminder by itself at a set time — the same email / WhatsApp message as the Invite and
          Remind buttons on the exam card, to the assigned students who have not started the exam. Only while the exam is published.
        </p>
      </div>

      {convertedLegacy && rows.some(r => r.legacy) && (
        <p className="text-xs text-blue-800 bg-blue-50 border border-blue-100 rounded-lg px-3 py-2 flex gap-2">
          <Info size={14} className="shrink-0 mt-0.5" aria-hidden="true" />
          <span>This exam had the old “24 hours / 1 hour before” reminder switches on. They never actually sent anything, so they are shown here as reminders that are switched <strong>off</strong>. Switch them on to send them; the old switches are cleared when you save.</span>
        </p>
      )}

      {rows.length === 0 && (
        <p className="text-sm text-slate-500">No automatic notifications. Add one below.</p>
      )}

      <div className="space-y-3">
        {rows.map((row, idx) => {
          const due = autoDueAt(row, exam.startTime);
          const state = autoRowStatus(row, ctx);
          const waOk = waUsable(row.kind, waReadyFor);
          const waPartial = row.kind === 'BOTH' && waOk && !(waReadyFor('INVITE') && waReadyFor('REMINDER'));
          const unit: OffsetUnit = row.offsetUnit ?? unitForOffset(row.offsetMinutes ?? 0);
          const typedValue = isNum(row.offsetMinutes) ? row.offsetMinutes / UNIT_MINUTES[unit] : '';
          const Icon = state.tone === 'error' ? AlertCircle : state.tone === 'done' ? CheckCircle : Clock;
          return (
            <div key={row.key ?? `row-${idx}`} className={`rounded-lg border p-3 space-y-2.5 ${row.enabled ? 'border-slate-200 bg-white' : 'border-slate-100 bg-slate-50'}`}>
              <div className="flex items-center gap-2">
                <select
                  aria-label={`Automatic notification ${idx + 1} type`}
                  className="flex-1 min-w-0 px-2 py-1.5 border border-slate-200 rounded-lg text-sm bg-white"
                  value={row.kind}
                  onChange={e => update(row.key, { kind: e.target.value as AutoNotificationKind })}
                >
                  {(Object.keys(AUTO_KIND_LABEL) as AutoNotificationKind[]).map(k => <option key={k} value={k}>{AUTO_KIND_LABEL[k]}</option>)}
                </select>
                <label className="relative inline-flex items-center cursor-pointer shrink-0" title={row.enabled ? 'On' : 'Off'}>
                  <input
                    type="checkbox"
                    className="sr-only peer"
                    checked={row.enabled}
                    aria-label={`Automatic notification ${idx + 1} on`}
                    onChange={e => update(row.key, { enabled: e.target.checked })}
                  />
                  <div className="w-9 h-5 bg-slate-200 rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-slate-300 after:border after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-[var(--lsc-primary)]"></div>
                </label>
                <button
                  type="button"
                  onClick={() => remove(row.key)}
                  className="p-1.5 rounded-lg text-rose-400 hover:text-rose-600 hover:bg-rose-50 shrink-0"
                  aria-label={`Delete automatic notification ${idx + 1}`}
                  title="Delete"
                >
                  <Trash2 size={15} />
                </button>
              </div>
              <p className="text-[11px] text-slate-400 -mt-1">{AUTO_KIND_HINT[row.kind]}</p>

              <div className="space-y-1.5">
                <div className="inline-flex rounded-lg border border-slate-200 overflow-hidden text-xs" role="group" aria-label="When">
                  {(['RELATIVE', 'ABSOLUTE'] as const).map(t => (
                    <button
                      key={t}
                      type="button"
                      aria-pressed={row.timing === t}
                      onClick={() => {
                        if (row.timing === t) return;
                        // Switching keeps the same moment where there is one, so nothing jumps.
                        if (t === 'ABSOLUTE') update(row.key, { timing: t, sendAt: isNum(due) ? Math.floor(due / 60000) * 60000 : null });
                        else update(row.key, { timing: t, offsetMinutes: row.offsetMinutes ?? 60, offsetUnit: unitForOffset(row.offsetMinutes ?? 60) });
                      }}
                      className={`px-2.5 py-1 ${row.timing === t ? 'bg-slate-800 text-white' : 'bg-white text-slate-600 hover:bg-slate-50'}`}
                    >
                      {t === 'RELATIVE' ? 'Before start' : 'Exact time'}
                    </button>
                  ))}
                </div>
                {row.timing === 'RELATIVE' ? (
                  <div className="flex items-center gap-2 text-sm">
                    <input
                      type="number"
                      min={0}
                      step="any"
                      aria-label="How long before the start"
                      className="w-20 px-2 py-1.5 border border-slate-200 rounded-lg text-sm"
                      value={offsetDrafts[row.key ?? `row-${idx}`] ?? typedValue}
                      onChange={e => {
                        const draftKey = row.key ?? `row-${idx}`;
                        const text = e.target.value;
                        setOffsetDrafts(prev => ({ ...prev, [draftKey]: text }));
                        const n = Number(text);
                        if (text === '' || !Number.isFinite(n)) return;
                        update(row.key, { offsetMinutes: Math.max(0, Math.round(n * UNIT_MINUTES[unit])), offsetUnit: unit });
                      }}
                      onBlur={() => {
                        // Left empty: the box goes back to the time that is actually set.
                        const draftKey = row.key ?? `row-${idx}`;
                        setOffsetDrafts(prev => { const next = { ...prev }; delete next[draftKey]; return next; });
                      }}
                    />
                    <select
                      aria-label="Unit"
                      className="px-2 py-1.5 border border-slate-200 rounded-lg text-sm bg-white"
                      value={unit}
                      onChange={e => {
                        const next = e.target.value as OffsetUnit;
                        // Keep the number typed, change what it counts.
                        const n = isNum(row.offsetMinutes) ? row.offsetMinutes / UNIT_MINUTES[unit] : 1;
                        update(row.key, { offsetUnit: next, offsetMinutes: Math.max(0, Math.round(n * UNIT_MINUTES[next])) });
                      }}
                    >
                      <option value="minutes">minutes</option>
                      <option value="hours">hours</option>
                      <option value="days">days</option>
                    </select>
                    <span className="text-slate-600">before the start</span>
                  </div>
                ) : (
                  <input
                    type="datetime-local"
                    aria-label="Send at"
                    className="w-full px-2 py-1.5 border border-slate-200 rounded-lg text-sm"
                    value={isNum(row.sendAt) ? epochToZonedInput(row.sendAt, tz) : ''}
                    onChange={e => {
                      const next = zonedInputToEpoch(e.target.value, tz);
                      if (Number.isFinite(next)) update(row.key, { sendAt: next });
                    }}
                  />
                )}
              </div>

              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-slate-700">
                <label className="flex items-center gap-1.5 cursor-pointer select-none">
                  <input type="checkbox" checked={row.useEmail} onChange={e => update(row.key, { useEmail: e.target.checked })} />
                  <Mail size={14} className="text-slate-500" aria-hidden="true" /> Email
                </label>
                <label className={`flex items-center gap-1.5 select-none ${waOk ? 'cursor-pointer' : 'opacity-60'}`} title={waOk ? undefined : 'WhatsApp is not set up for this message (Settings → WhatsApp).'}>
                  <input type="checkbox" checked={waOk && row.useWhatsApp} disabled={!waOk} onChange={e => update(row.key, { useWhatsApp: e.target.checked })} />
                  <MessageCircle size={14} className="text-emerald-600" aria-hidden="true" /> WhatsApp
                  {!waOk && <span className="text-xs text-slate-500">(not set up)</span>}
                </label>
                {waPartial && row.useWhatsApp && (
                  <span className="text-xs text-slate-500">WhatsApp only for the {waReadyFor('INVITE') ? 'invitations' : 'reminders'}.</span>
                )}
              </div>
              {/* Only when the exam has an uploaded file; off unless ticked for this row. */}
              <AttachFileOption
                attachment={attachment}
                checked={!!row.attachFile}
                disabled={!row.useEmail}
                withLink={row.kind !== 'REMINDER'}
                onChange={checked => update(row.key, { attachFile: checked })}
              />

              <div className="text-xs border-t border-slate-100 pt-2 space-y-0.5">
                <p className="text-slate-600">
                  Sends: <span className="font-medium text-slate-800">{isNum(due) ? formatDateTimeInZone(due, tz) : '—'}</span>
                  {row.timing === 'RELATIVE' && isNum(row.offsetMinutes) && <span className="text-slate-400"> ({describeOffset(row.offsetMinutes)})</span>}
                </p>
                <p className={`flex items-start gap-1 ${TONE_CLASS[state.tone]}`}>
                  <Icon size={12} className="shrink-0 mt-0.5" aria-hidden="true" /> <span>{state.text}</span>
                </p>
                {state.detail && <p className="text-slate-500 pl-4">{state.detail}</p>}
              </div>
            </div>
          );
        })}
      </div>

      <div className="flex flex-wrap gap-2">
        <button type="button" disabled={full} onClick={() => add('REMINDER', 60, true)} className={`${presetClass} border-blue-200 bg-blue-50 text-blue-700 hover:bg-blue-100`}>
          <Plus size={13} /> 1 hour before — Reminder (Email + WhatsApp)
        </button>
        <button type="button" disabled={full} onClick={() => add('BOTH', 1440, true)} className={`${presetClass} border-slate-200 bg-white text-slate-700 hover:bg-slate-50`}>
          <Plus size={13} /> 1 day before — Invitation + reminder
        </button>
        <button type="button" disabled={full} onClick={() => add('BOTH', 0, true)} className={`${presetClass} border-slate-200 bg-white text-slate-700 hover:bg-slate-50`}>
          <Plus size={13} /> At exam start — Invitation + reminder
        </button>
        <button type="button" disabled={full} onClick={() => add('REMINDER', 120, false)} title="Adds a reminder 2 hours before the start, by email only. It is switched on; change the type, time and channels in the new row." className={`${presetClass} border-slate-200 bg-white text-slate-700 hover:bg-slate-50`}>
          <Plus size={13} /> Custom (Reminder by email, 2 hours before — edit below)
        </button>
      </div>
      {rows.length > 0 && exam.status !== 'PUBLISHED' && (
        <p className="text-xs text-amber-700">This exam is not published: nothing is sent automatically until it is.</p>
      )}
      <p className="text-[11px] text-slate-400">
        Times are in the exam’s timezone. “Before start” follows the start time if you change it. The wording comes from the
        Emails section (and the invitation wording below), exactly as for a manual send. A send that is more than 30 minutes
        late once the exam has started is skipped rather than sent late.
      </p>
      {children}
    </div>
  );
};
