<?php
declare(strict_types=1);

/**
 * Automatic notifications: per-exam schedule rows ("send a reminder 1 hour before the start", "send
 * the invitations on 3 May at 09:00") set in the exam editor and saved with the exam (exams.php).
 *
 * This file is the storage side only: the table, validating what the editor posts, saving it and the
 * API shape. Firing a row lives in api/notify_jobs.php (notify_schedule_run(), called by
 * scripts/notify_worker.php every minute): it creates ordinary notification jobs with
 * notify_job_create(), so an automatic send is exactly a manual send (same email / WhatsApp
 * templates, links and per-exam saved wording), only started by the clock. The exam's uploaded file
 * goes with the emails only when the row's attach_file is on (off by default).
 *
 * Each row:
 *   kind     NOTIFY (invitation with the student's link) | REMINDER (no link, the existing Reminder) |
 *            BOTH (invitation to assigned students never sent a link + reminder to those who were)
 *   timing   offset_minutes = N minutes before the exam's start (relative: moves with the start time,
 *            the due time is computed when the worker looks), or send_at = an exact UTC instant.
 *   channels use_email / use_whatsapp (at least one).
 *   attach   attach_file = the emails carry the exam's uploaded file (default 0 = no attachment).
 *   status   SCHEDULED → FIRING (claimed by one worker) → SENT (jobs created) | SKIPPED (why in
 *            last_error). A changed row (time, type or channels) goes back to SCHEDULED on save.
 *
 * Library only (no HTTP handler): required by exams.php and notify_jobs.php.
 */

require_once __DIR__ . '/_bootstrap.php';

const NOTIFY_SCHEDULE_KINDS = ['NOTIFY', 'REMINDER', 'BOTH'];
const NOTIFY_SCHEDULE_MAX_ROWS = 20;
const NOTIFY_SCHEDULE_MAX_OFFSET_MINUTES = 60 * 24 * 60;   // 60 days before the start
// A row first looked at more than this long after its due time is "missed" (see notify_schedule_run()).
const NOTIFY_SCHEDULE_GRACE_SECONDS = 1800;
// Saving refuses a new/changed row whose time is already this far in the past (form open a while).
const NOTIFY_SCHEDULE_PAST_TOLERANCE_SECONDS = 120;
// notification_jobs.created_by of the jobs a schedule row creates (the console labels them "Automatic").
const NOTIFY_SCHEDULE_ACTOR = 'system:schedule';

/**
 * No charset clause and no foreign key on purpose: the table is joined to `exams` on exam_id, so it
 * takes the database default like exam_mail_templates / exam_assignments do (a different collation
 * would make that join fail). Rows of a permanently deleted exam are removed by exams.php.
 */
function ensure_exam_notification_schedule_schema(PDO $pdo): void {
    static $done = false;
    if ($done) {
        return;
    }
    $done = true;
    $pdo->exec("CREATE TABLE IF NOT EXISTS exam_notification_schedules (
      id             BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      company_id     INT NOT NULL,
      exam_id        VARCHAR(64) NOT NULL,
      kind           VARCHAR(16) NOT NULL,
      offset_minutes INT NULL,
      send_at        DATETIME NULL,
      use_email      TINYINT(1) NOT NULL DEFAULT 1,
      use_whatsapp   TINYINT(1) NOT NULL DEFAULT 0,
      attach_file    TINYINT(1) NOT NULL DEFAULT 0,
      enabled        TINYINT(1) NOT NULL DEFAULT 1,
      status         VARCHAR(16) NOT NULL DEFAULT 'SCHEDULED',
      fired_at       DATETIME NULL,
      due_at_fired   DATETIME NULL,
      result_json    JSON NULL,
      last_error     VARCHAR(500) NULL,
      created_by     VARCHAR(255) NULL,
      created_at     TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at     TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_exam_notification_schedules_due (status, enabled),
      INDEX idx_exam_notification_schedules_exam (company_id, exam_id)
    ) ENGINE=InnoDB");
    // Tables created before the attachment became opt-in: existing rows read as 0 (no attachment).
    db_add_column_if_missing($pdo, 'exam_notification_schedules', 'attach_file', 'TINYINT(1) NOT NULL DEFAULT 0 AFTER use_whatsapp');
}

/** A UTC DATETIME column value → epoch ms (null when empty/unreadable). */
function notify_schedule_ms($value): ?int {
    if ($value === null || $value === '') {
        return null;
    }
    $ts = strtotime((string)$value . ' UTC');
    return $ts === false ? null : $ts * 1000;
}

/** One stored row → the API shape (Exam.autoNotifications[] in types.ts). */
function notify_schedule_public(array $row): array {
    $result = null;
    if (isset($row['result_json']) && $row['result_json'] !== null && $row['result_json'] !== '') {
        $decoded = json_decode((string)$row['result_json'], true);
        $result = is_array($decoded) ? $decoded : null;
    }
    $relative = $row['offset_minutes'] !== null;
    return [
        'id' => (int)$row['id'],
        'kind' => (string)$row['kind'],
        'timing' => $relative ? 'RELATIVE' : 'ABSOLUTE',
        'offsetMinutes' => $relative ? (int)$row['offset_minutes'] : null,
        'sendAt' => $relative ? null : notify_schedule_ms($row['send_at'] ?? null),
        'useEmail' => (bool)$row['use_email'],
        'useWhatsApp' => (bool)$row['use_whatsapp'],
        'attachFile' => (bool)($row['attach_file'] ?? false),
        'enabled' => (bool)$row['enabled'],
        'status' => (string)$row['status'],
        'firedAt' => notify_schedule_ms($row['fired_at'] ?? null),
        'lastError' => $row['last_error'] !== null ? (string)$row['last_error'] : null,
        'result' => $result,
    ];
}

/** Rows of one exam (company-scoped), oldest first. */
function notify_schedules_fetch(PDO $pdo, int $companyId, string $examId): array {
    ensure_exam_notification_schedule_schema($pdo);
    $stmt = $pdo->prepare('SELECT * FROM exam_notification_schedules WHERE company_id = ? AND exam_id = ? ORDER BY id ASC');
    $stmt->execute([$companyId, $examId]);
    $rows = $stmt->fetchAll();
    $stmt->closeCursor();
    return $rows;
}

/** [examId => [public rows]] for every exam of a company (the exam list). */
function notify_schedules_for_company(PDO $pdo, int $companyId): array {
    ensure_exam_notification_schedule_schema($pdo);
    $stmt = $pdo->prepare('SELECT * FROM exam_notification_schedules WHERE company_id = ? ORDER BY id ASC');
    $stmt->execute([$companyId]);
    $out = [];
    foreach ($stmt->fetchAll() as $row) {
        $out[(string)$row['exam_id']][] = notify_schedule_public($row);
    }
    $stmt->closeCursor();
    return $out;
}

/** Lenient boolean (true/false, 1/0, "true"/"false"); null → $fallback. */
function notify_schedule_bool($raw, bool $fallback): bool {
    if ($raw === null) return $fallback;
    if (is_bool($raw)) return $raw;
    $parsed = filter_var($raw, FILTER_VALIDATE_BOOLEAN, FILTER_NULL_ON_FAILURE);
    return $parsed ?? $fallback;
}

/**
 * Validate one posted row into what gets stored. Returns null and sets $error when invalid.
 * Shape: {id?, kind, timing?: RELATIVE|ABSOLUTE, offsetMinutes?, sendAt? (epoch ms), useEmail,
 * useWhatsApp, attachFile? (default false), enabled}. Status / result fields the client echoes back are ignored.
 */
function notify_schedule_normalize_row($raw, ?string &$error = null): ?array {
    $error = null;
    $raw = is_object($raw) ? (array)$raw : $raw;
    if (!is_array($raw)) {
        $error = 'must be an object.';
        return null;
    }
    $kind = strtoupper(trim(is_scalar($raw['kind'] ?? null) ? (string)$raw['kind'] : ''));
    if (!in_array($kind, NOTIFY_SCHEDULE_KINDS, true)) {
        $error = 'type must be NOTIFY, REMINDER or BOTH.';
        return null;
    }
    $timing = strtoupper(trim(is_scalar($raw['timing'] ?? null) ? (string)$raw['timing'] : ''));
    if ($timing === '') {
        $timing = isset($raw['sendAt']) && $raw['sendAt'] !== null ? 'ABSOLUTE' : 'RELATIVE';
    }
    $offset = null;
    $sendAt = null;
    $sendAtMs = null;
    if ($timing === 'RELATIVE') {
        $value = $raw['offsetMinutes'] ?? null;
        if (!is_numeric($value) || (float)$value != (int)$value) {
            $error = 'the time before the start must be a whole number of minutes.';
            return null;
        }
        $offset = (int)$value;
        if ($offset < 0 || $offset > NOTIFY_SCHEDULE_MAX_OFFSET_MINUTES) {
            $error = 'the time before the start must be between 0 minutes and 60 days.';
            return null;
        }
    } elseif ($timing === 'ABSOLUTE') {
        $value = $raw['sendAt'] ?? null;
        if (!is_numeric($value) || (int)$value <= 0) {
            $error = 'choose the date and time to send.';
            return null;
        }
        $sendAtMs = intdiv((int)$value, 60000) * 60000; // whole minutes: the worker runs once a minute
        $sendAt = gmdate('Y-m-d H:i:s', intdiv($sendAtMs, 1000));
    } else {
        $error = 'timing must be RELATIVE or ABSOLUTE.';
        return null;
    }
    $useEmail = notify_schedule_bool($raw['useEmail'] ?? null, true);
    $useWhatsApp = notify_schedule_bool($raw['useWhatsApp'] ?? null, false);
    if (!$useEmail && !$useWhatsApp) {
        $error = 'tick Email, WhatsApp or both.';
        return null;
    }
    $id = isset($raw['id']) && is_numeric($raw['id']) && (int)$raw['id'] > 0 ? (int)$raw['id'] : null;
    return [
        'id' => $id,
        'kind' => $kind,
        'offset_minutes' => $offset,
        'send_at' => $sendAt,
        'send_at_ms' => $sendAtMs,
        'use_email' => $useEmail ? 1 : 0,
        'use_whatsapp' => $useWhatsApp ? 1 : 0,
        'attach_file' => notify_schedule_bool($raw['attachFile'] ?? null, false) ? 1 : 0,
        'enabled' => notify_schedule_bool($raw['enabled'] ?? null, true) ? 1 : 0,
    ];
}

/** Human description of a row's time, for error messages ("1 hour before the start", "on 2026-05-03 09:00 UTC"). */
function notify_schedule_describe(array $row): string {
    if ($row['offset_minutes'] !== null) {
        $m = (int)$row['offset_minutes'];
        if ($m === 0) return 'at the start';
        if ($m % 1440 === 0) return ($m / 1440) . ' day' . ($m === 1440 ? '' : 's') . ' before the start';
        if ($m % 60 === 0) return ($m / 60) . ' hour' . ($m === 60 ? '' : 's') . ' before the start';
        return $m . ' minute' . ($m === 1 ? '' : 's') . ' before the start';
    }
    return 'on ' . substr((string)$row['send_at'], 0, 16) . ' UTC';
}

/**
 * Check a posted list against what is stored, before anything is written (exams.php validates the
 * whole save up front). Returns ['ok' => true, 'plan' => [...]] or ['ok' => false, 'error' => ...].
 *
 * A row keeps its id only when that id is already one of THIS exam's rows (company-scoped); any other
 * id (a duplicated or imported exam carries its source's ids) is treated as a new row. A stored row
 * that already fired (SENT / SKIPPED) goes back to SCHEDULED only if its time, type or channels
 * changed; switching it off and on again alone does not resend it, and neither does ticking or
 * unticking "Attach file" (it only affects sends still to come).
 *
 * Time checks apply only to rows that will be waiting to send after this save (new, changed, or a
 * scheduled row switched back on): the time must not have passed and must be before the exam ends.
 * An untouched row is never re-checked, so editing a running exam is never blocked by a row whose
 * time came while the form was open.
 */
function notify_schedules_prepare(PDO $pdo, int $companyId, string $examId, $input, int $startMs, int $endMs): array {
    ensure_exam_notification_schedule_schema($pdo);
    if (!is_array($input) || ($input !== [] && !array_is_list($input))) {
        return ['ok' => false, 'error' => 'autoNotifications must be a list.'];
    }
    if (count($input) > NOTIFY_SCHEDULE_MAX_ROWS) {
        return ['ok' => false, 'error' => 'At most ' . NOTIFY_SCHEDULE_MAX_ROWS . ' automatic notifications per exam.'];
    }
    $existing = [];
    foreach (notify_schedules_fetch($pdo, $companyId, $examId) as $row) {
        $existing[(int)$row['id']] = $row;
    }
    $nowMs = time() * 1000;
    $inserts = [];
    $updates = [];
    $keep = [];
    $resetCount = 0;
    foreach (array_values($input) as $i => $raw) {
        $label = 'Automatic notification ' . ($i + 1);
        $row = notify_schedule_normalize_row($raw, $rowError);
        if ($row === null) {
            return ['ok' => false, 'error' => "{$label}: {$rowError}"];
        }
        $stored = ($row['id'] !== null && isset($existing[$row['id']]) && !isset($keep[$row['id']])) ? $existing[$row['id']] : null;
        $changed = true;
        $reset = false;
        $willWait = (bool)$row['enabled'];
        if ($stored !== null) {
            $changed = $stored['kind'] !== $row['kind']
                || ($stored['offset_minutes'] === null ? null : (int)$stored['offset_minutes']) !== $row['offset_minutes']
                || ($stored['send_at'] === null ? null : substr((string)$stored['send_at'], 0, 19)) !== $row['send_at']
                || (int)$stored['use_email'] !== $row['use_email']
                || (int)$stored['use_whatsapp'] !== $row['use_whatsapp'];
            $status = (string)$stored['status'];
            $reset = $changed && in_array($status, ['SENT', 'SKIPPED'], true);
            $justEnabled = (int)$stored['enabled'] === 0 && $row['enabled'] === 1;
            $willWait = $row['enabled'] === 1 && ($reset || ($status === 'SCHEDULED' && ($changed || $justEnabled)));
        }
        if ($willWait) {
            $dueMs = $row['offset_minutes'] !== null ? $startMs - $row['offset_minutes'] * 60000 : (int)$row['send_at_ms'];
            if ($dueMs < $nowMs - NOTIFY_SCHEDULE_PAST_TOLERANCE_SECONDS * 1000) {
                return ['ok' => false, 'error' => "{$label} (" . notify_schedule_describe($row) . ') is already in the past. Pick a later time or switch it off.'];
            }
            if ($dueMs >= $endMs) {
                return ['ok' => false, 'error' => "{$label} (" . notify_schedule_describe($row) . ') is not before the exam ends. Pick an earlier time or switch it off.'];
            }
        }
        if ($stored !== null) {
            $keep[(int)$stored['id']] = true;
            $updates[] = $row + ['reset' => $reset, 'changed' => $changed];
            if ($reset) {
                $resetCount++;
            }
        } else {
            $inserts[] = $row;
        }
    }
    $deletes = array_values(array_diff(array_keys($existing), array_keys($keep)));
    return ['ok' => true, 'plan' => ['companyId' => $companyId, 'examId' => $examId, 'inserts' => $inserts, 'updates' => $updates, 'deletes' => $deletes, 'resetCount' => $resetCount]];
}

/** Write a plan from notify_schedules_prepare(). Runs inside the exam save's transaction. */
function notify_schedules_apply(PDO $pdo, array $plan, ?string $actor): void {
    $companyId = (int)$plan['companyId'];
    $examId = (string)$plan['examId'];
    if (count($plan['deletes']) > 0) {
        $ph = implode(',', array_fill(0, count($plan['deletes']), '?'));
        $del = $pdo->prepare("DELETE FROM exam_notification_schedules WHERE company_id = ? AND exam_id = ? AND id IN ($ph)");
        $del->execute(array_merge([$companyId, $examId], $plan['deletes']));
        $del->closeCursor();
    }
    $fields = 'kind = ?, offset_minutes = ?, send_at = ?, use_email = ?, use_whatsapp = ?, attach_file = ?, enabled = ?';
    // A row being fired right now (FIRING) keeps its status: the worker marks it when it is done.
    $resetStmt = $pdo->prepare("UPDATE exam_notification_schedules SET {$fields}, status = 'SCHEDULED', fired_at = NULL, due_at_fired = NULL, result_json = NULL, last_error = NULL
                                 WHERE id = ? AND company_id = ? AND exam_id = ? AND status <> 'FIRING'");
    $changeStmt = $pdo->prepare("UPDATE exam_notification_schedules SET {$fields}, last_error = IF(status = 'SCHEDULED', NULL, last_error)
                                  WHERE id = ? AND company_id = ? AND exam_id = ?");
    $plainStmt = $pdo->prepare("UPDATE exam_notification_schedules SET {$fields} WHERE id = ? AND company_id = ? AND exam_id = ?");
    foreach ($plan['updates'] as $row) {
        $stmt = $row['reset'] ? $resetStmt : ($row['changed'] ? $changeStmt : $plainStmt);
        $stmt->execute([$row['kind'], $row['offset_minutes'], $row['send_at'], $row['use_email'], $row['use_whatsapp'], $row['attach_file'], $row['enabled'], $row['id'], $companyId, $examId]);
        $stmt->closeCursor();
    }
    if (count($plan['inserts']) > 0) {
        $ins = $pdo->prepare("INSERT INTO exam_notification_schedules (company_id, exam_id, kind, offset_minutes, send_at, use_email, use_whatsapp, attach_file, enabled, status, created_by)
                              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'SCHEDULED', ?)");
        $by = $actor !== null ? mb_substr($actor, 0, 255, 'UTF-8') : null;
        foreach ($plan['inserts'] as $row) {
            $ins->execute([$companyId, $examId, $row['kind'], $row['offset_minutes'], $row['send_at'], $row['use_email'], $row['use_whatsapp'], $row['attach_file'], $row['enabled'], $by]);
        }
        $ins->closeCursor();
    }
}
