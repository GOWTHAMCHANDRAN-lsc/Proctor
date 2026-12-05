<?php
declare(strict_types=1);

/**
 * Email open tracking for exam invitations / reminders, and the per-exam "Delivery report".
 *
 * Every exam email the platform sends (background send jobs in notify_jobs.php, exam-request and LMS
 * invitations, and notify.php messages that name their exam) gets ONE email_messages row and a 1x1
 * transparent image at the end of its HTML body pointing at api/open.php?t=<token>. When a mail
 * client loads images, open.php stamps first_opened_at / open_count on that row.
 *
 * Opens are APPROXIMATE: Apple Mail Privacy Protection and some corporate scanners pre-load images
 * (an "open" nobody saw), and many clients block images until asked (a real read that is never
 * counted). The reliable engagement signal is the exam link itself (exam_short_links.use_count,
 * bumped by api/link.php when the candidate's browser resolves the code) and exam_sessions.
 *
 * Tokens: 16 random base64url characters (96 bits) + a 6-character HMAC of them (SESSION_SECRET), so
 * open.php can drop a forged or mangled token without touching the database. A token carries no
 * personal data; the recipient is stored only as a keyed hash (recipient_hash).
 *
 * Library only: no HTTP handling, no output, no side effects at include time, and it does not need
 * _bootstrap.php (open.php includes it without the bootstrap to stay tiny). Nothing in here may ever
 * slow down or fail a send: the senders call email_track_prepare() before and email_track_record()
 * after a successful delivery, and both swallow every error.
 *
 * Staff account / password emails (users.php) and certificates are deliberately NOT tracked.
 */

const EMAIL_TRACK_DEFAULT_ORIGIN = 'https://proctor.lsc-crm.in';
const EMAIL_TRACK_TOKEN_RANDOM_LEN = 16;
const EMAIL_TRACK_TOKEN_SIG_LEN = 6;
const EMAIL_TRACK_KINDS = ['INVITE', 'REMINDER', 'OTHER'];

function ensure_email_tracking_schema(PDO $pdo): void {
    static $done = false;
    if ($done) {
        return;
    }
    $pdo->exec("CREATE TABLE IF NOT EXISTS email_messages (
      id              BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      token           CHAR(22) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      company_id      INT NOT NULL,
      exam_id         VARCHAR(64) NOT NULL,
      student_id      VARCHAR(64) NULL,
      recipient_hash  CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      kind            VARCHAR(16) NOT NULL,
      job_id          BIGINT UNSIGNED NULL,
      job_item_id     BIGINT UNSIGNED NULL,
      sent_at         DATETIME NOT NULL,
      first_opened_at DATETIME NULL,
      open_count      INT UNSIGNED NOT NULL DEFAULT 0,
      last_opened_at  DATETIME NULL,
      created_at      TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uq_email_messages_token (token),
      KEY idx_email_messages_exam (company_id, exam_id, student_id),
      KEY idx_email_messages_job_item (job_item_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci");
    $done = true;
}

/** SESSION_SECRET from the loaded .env (via pg_env when the bootstrap is loaded). */
function email_track_secret(): string {
    return function_exists('pg_env') ? (string)pg_env('SESSION_SECRET', '') : '';
}

function email_track_b64url(string $bin): string {
    return rtrim(strtr(base64_encode($bin), '+/', '-_'), '=');
}

function email_track_signature(string $random, string $secret): string {
    return substr(email_track_b64url(hash_hmac('sha256', 'email-open|' . $random, $secret, true)), 0, EMAIL_TRACK_TOKEN_SIG_LEN);
}

/** A new 22-character token: random part + signature. */
function email_track_new_token(?string $secret = null): string {
    $secret ??= email_track_secret();
    $random = substr(email_track_b64url(random_bytes(12)), 0, EMAIL_TRACK_TOKEN_RANDOM_LEN);
    return $random . email_track_signature($random, $secret);
}

/** Well-formed and correctly signed (no database access). */
function email_track_token_valid(string $token, string $secret): bool {
    if (preg_match('/^[A-Za-z0-9_-]{22}$/D', $token) !== 1) {
        return false;
    }
    $random = substr($token, 0, EMAIL_TRACK_TOKEN_RANDOM_LEN);
    return hash_equals(email_track_signature($random, $secret), substr($token, EMAIL_TRACK_TOKEN_RANDOM_LEN));
}

/** Keyed hash of the (lower-cased) recipient address: lets rows be matched without storing it. */
function email_track_recipient_hash(string $email, ?string $secret = null): string {
    $secret ??= email_track_secret();
    return hash_hmac('sha256', 'email-recipient|' . strtolower(trim($email)), $secret);
}

function email_track_origin(): string {
    $origin = function_exists('pg_env') ? (string)pg_env('APP_ORIGIN', EMAIL_TRACK_DEFAULT_ORIGIN) : EMAIL_TRACK_DEFAULT_ORIGIN;
    $origin = rtrim(trim($origin), '/');
    return preg_match('#^https?://[^\s"\'<>]+$#i', $origin) === 1 ? $origin : EMAIL_TRACK_DEFAULT_ORIGIN;
}

/**
 * Put the 1x1 image at the end of the HTML body (just before the last </body>, else appended).
 * alt="" so it adds no text for screen readers or image-blocked clients. The text/plain part is
 * built from the UNTRACKED HTML by the senders, so the pixel never reaches it either way.
 */
function email_track_embed(string $html, string $token, ?string $origin = null): string {
    $origin ??= email_track_origin();
    $src = htmlspecialchars($origin . '/api/open.php?t=' . rawurlencode($token), ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8');
    $img = '<img src="' . $src . '" width="1" height="1" alt="" style="display:block;border:0;width:1px;height:1px">';
    $pos = strripos($html, '</body>');
    if ($pos === false) {
        return $html . $img;
    }
    return substr($html, 0, $pos) . $img . "\n" . substr($html, $pos);
}

/**
 * Before a send: a fresh token and the HTML to send with the pixel in it. Never throws; on any problem
 * returns the HTML unchanged and token null (the email simply goes out untracked).
 *   → ['token' => ?string, 'html' => string]
 */
function email_track_prepare(string $html): array {
    try {
        $token = email_track_new_token();
        return ['token' => $token, 'html' => email_track_embed($html, $token)];
    } catch (Throwable $e) {
        return ['token' => null, 'html' => $html];
    }
}

/**
 * After a SUCCESSFUL send: record the email_messages row. Best effort — a failure here is logged and
 * swallowed (the email is already gone; the only effect is that its opens are not counted).
 * $m: token, companyId (the exam's company), examId, studentId (?), email, kind (INVITE|REMINDER|OTHER),
 *     jobId (?), jobItemId (?).
 */
function email_track_record(PDO $pdo, array $m): void {
    $token = (string)($m['token'] ?? '');
    $examId = trim((string)($m['examId'] ?? ''));
    if ($token === '' || $examId === '') {
        return;
    }
    try {
        ensure_email_tracking_schema($pdo);
        $kind = strtoupper((string)($m['kind'] ?? 'OTHER'));
        if (!in_array($kind, EMAIL_TRACK_KINDS, true)) {
            $kind = 'OTHER';
        }
        $studentId = isset($m['studentId']) && trim((string)$m['studentId']) !== '' ? substr(trim((string)$m['studentId']), 0, 64) : null;
        $stmt = $pdo->prepare('INSERT INTO email_messages (token, company_id, exam_id, student_id, recipient_hash, kind, job_id, job_item_id, sent_at)
                               VALUES (?, ?, ?, ?, ?, ?, ?, ?, NOW())');
        $stmt->execute([
            $token,
            (int)($m['companyId'] ?? 0),
            substr($examId, 0, 64),
            $studentId,
            email_track_recipient_hash((string)($m['email'] ?? '')),
            $kind,
            isset($m['jobId']) && (int)$m['jobId'] > 0 ? (int)$m['jobId'] : null,
            isset($m['jobItemId']) && (int)$m['jobItemId'] > 0 ? (int)$m['jobItemId'] : null,
        ]);
        $stmt->closeCursor();
    } catch (Throwable $e) {
        error_log('[email_tracking] record failed: ' . $e->getMessage());
    }
}

// ---------------------------------------------------------------------------------------------
// Delivery report (GET notify_jobs.php?report=<examId>)
// ---------------------------------------------------------------------------------------------

const EMAIL_REPORT_MAX_ROWS = 20000;

/**
 * Per-student delivery and engagement for one exam of $companyId, or null when the exam is not this
 * company's. A handful of grouped queries (one per source), merged in PHP:
 *   roster    assigned students ∪ anyone in a send job / email_messages / exam_sessions of the exam
 *   email     latest job outcome per student (+ the error when it failed), last tracked send time
 *   opens     email_messages: first/last open and count (approximate)
 *   clicks    exam_short_links: use_count / last_used_at (link resolved by the student's browser,
 *             whichever channel delivered it)
 *   sessions  exam_sessions: first start, completion
 *   whatsapp  latest job outcome per student
 */
function email_report_build(PDO $pdo, int $companyId, string $examId): ?array {
    $examStmt = $pdo->prepare('SELECT * FROM exams WHERE id = ? AND company_id = ? LIMIT 1');
    $examStmt->execute([$examId, $companyId]);
    $exam = $examStmt->fetch(PDO::FETCH_ASSOC);
    $examStmt->closeCursor();
    if (!$exam) {
        return null;
    }
    ensure_email_tracking_schema($pdo);
    $toMs = static fn($v) => ($v === null || $v === '') ? null : strtotime((string)$v . ' UTC') * 1000;

    $rows = []; // studentId => row
    $touch = static function (string $sid) use (&$rows): void {
        if (!isset($rows[$sid])) {
            $rows[$sid] = [
                'studentId' => $sid, 'name' => '', 'email' => '', 'registrationId' => '',
                'assigned' => false,
                'emailStatus' => null, 'emailError' => null, 'emailedAt' => null, 'emailCount' => 0,
                'lastAttemptFailed' => false,
                'tracked' => false, 'openedAt' => null, 'lastOpenedAt' => null, 'openCount' => 0,
                'clickCount' => 0, 'lastClickedAt' => null,
                'startedAt' => null, 'finishedAt' => null, 'sessionStatus' => null,
                'waStatus' => null, 'waError' => null,
            ];
        }
    };

    // Assigned students.
    $stmt = $pdo->prepare('SELECT student_id FROM exam_assignments WHERE exam_id = ?');
    $stmt->execute([$examId]);
    foreach ($stmt->fetchAll(PDO::FETCH_COLUMN) as $sid) {
        $touch((string)$sid);
        $rows[(string)$sid]['assigned'] = true;
    }
    $stmt->closeCursor();

    // Send jobs: oldest first, so the last row seen per student is the latest outcome per channel.
    $stmt = $pdo->prepare("SELECT i.student_id, i.email, i.email_status, i.email_error, i.wa_status, i.wa_error, i.updated_at
                             FROM notification_job_items i
                             JOIN notification_jobs j ON j.id = i.job_id
                            WHERE j.company_id = ? AND j.exam_id = ?
                            ORDER BY j.id ASC, i.id ASC");
    $stmt->execute([$companyId, $examId]);
    $itemSentAt = [];
    $itemSentCount = [];
    while ($r = $stmt->fetch(PDO::FETCH_ASSOC)) {
        $sid = (string)$r['student_id'];
        $touch($sid);
        $row = &$rows[$sid];
        $es = (string)$r['email_status'];
        if ($es !== 'SKIPPED') {
            if ($es === 'SENT') {
                $row['emailStatus'] = 'SENT';
                $row['lastAttemptFailed'] = false;
                $row['emailError'] = null;
                $itemSentAt[$sid] = max($itemSentAt[$sid] ?? 0, (int)$toMs($r['updated_at']));
                $itemSentCount[$sid] = ($itemSentCount[$sid] ?? 0) + 1;
            } elseif ($es === 'FAILED') {
                // An earlier success stays "SENT"; the failure is still shown next to it.
                $row['emailStatus'] = $row['emailStatus'] === 'SENT' ? 'SENT' : 'FAILED';
                $row['lastAttemptFailed'] = true;
                $row['emailError'] = (string)($r['email_error'] ?? 'Not sent');
            } elseif ($row['emailStatus'] !== 'SENT') {
                $row['emailStatus'] = $es; // PENDING · NO_EMAIL · STOPPED
                $row['emailError'] = $es === 'PENDING' && $r['email_error'] ? (string)$r['email_error'] : null;
            }
        }
        $ws = (string)$r['wa_status'];
        if ($ws !== 'SKIPPED') {
            if ($ws === 'SENT' || $row['waStatus'] !== 'SENT') {
                $row['waStatus'] = $ws;
                $row['waError'] = $ws === 'FAILED' ? (string)($r['wa_error'] ?? 'Not sent') : null;
            }
        }
        unset($row);
    }
    $stmt->closeCursor();

    // Tracked emails and their opens.
    $stmt = $pdo->prepare('SELECT student_id, COUNT(*) AS sent_count, MAX(sent_at) AS last_sent,
                                  MIN(first_opened_at) AS first_opened, MAX(last_opened_at) AS last_opened, SUM(open_count) AS opens
                             FROM email_messages
                            WHERE company_id = ? AND exam_id = ? AND student_id IS NOT NULL
                            GROUP BY student_id');
    $stmt->execute([$companyId, $examId]);
    foreach ($stmt->fetchAll(PDO::FETCH_ASSOC) as $r) {
        $sid = (string)$r['student_id'];
        $touch($sid);
        $rows[$sid]['tracked'] = true;
        $rows[$sid]['emailCount'] = (int)$r['sent_count'];
        $rows[$sid]['emailedAt'] = $toMs($r['last_sent']);
        $rows[$sid]['openedAt'] = $toMs($r['first_opened']);
        $rows[$sid]['lastOpenedAt'] = $toMs($r['last_opened']);
        $rows[$sid]['openCount'] = (int)$r['opens'];
        if ($rows[$sid]['emailStatus'] === null || in_array($rows[$sid]['emailStatus'], ['PENDING', 'STOPPED', 'FAILED'], true)) {
            // Sent outside a job (exam-request / LMS / manual), or a later job attempt has not landed.
            $rows[$sid]['emailStatus'] = 'SENT';
        }
    }
    $stmt->closeCursor();
    foreach ($itemSentAt as $sid => $ms) {
        // Sent by a job before open tracking existed: the item's last update is the send time.
        if ($rows[$sid]['emailedAt'] === null && $ms > 0) {
            $rows[$sid]['emailedAt'] = $ms;
        }
        $rows[$sid]['emailCount'] = max($rows[$sid]['emailCount'], $itemSentCount[$sid] ?? 1);
    }

    // Exam link clicks (any channel).
    try {
        $stmt = $pdo->prepare('SELECT student_id, SUM(use_count) AS uses, MAX(last_used_at) AS last_used FROM exam_short_links WHERE exam_id = ? GROUP BY student_id');
        $stmt->execute([$examId]);
        foreach ($stmt->fetchAll(PDO::FETCH_ASSOC) as $r) {
            $sid = (string)$r['student_id'];
            if (!isset($rows[$sid])) {
                continue; // a link was made (e.g. Links CSV) but the student is not otherwise on the exam
            }
            $rows[$sid]['clickCount'] = (int)$r['uses'];
            $rows[$sid]['lastClickedAt'] = (int)$r['uses'] > 0 ? $toMs($r['last_used']) : null;
        }
        $stmt->closeCursor();
    } catch (Throwable $e) {
        // exam_short_links not created yet: no clicks.
    }

    // Attempts.
    $stmt = $pdo->prepare("SELECT student_id, MIN(start_time) AS started,
                                  MAX(CASE WHEN status = 'COMPLETED' THEN end_time END) AS completed_at,
                                  SUM(status = 'COMPLETED') AS completed,
                                  SUBSTRING_INDEX(GROUP_CONCAT(status ORDER BY start_time DESC), ',', 1) AS last_status
                             FROM exam_sessions
                            WHERE exam_id = ?
                            GROUP BY student_id");
    $stmt->execute([$examId]);
    foreach ($stmt->fetchAll(PDO::FETCH_ASSOC) as $r) {
        $sid = (string)$r['student_id'];
        $touch($sid);
        $rows[$sid]['startedAt'] = $toMs($r['started']);
        $completed = (int)$r['completed'] > 0;
        $rows[$sid]['finishedAt'] = $completed ? $toMs($r['completed_at']) : null;
        $rows[$sid]['sessionStatus'] = $completed ? 'COMPLETED' : (string)($r['last_status'] ?? 'IN_PROGRESS');
    }
    $stmt->closeCursor();

    // Names and addresses.
    $ids = array_map('strval', array_keys($rows));
    foreach (array_chunk($ids, 500) as $chunk) {
        $ph = implode(',', array_fill(0, count($chunk), '?'));
        $stmt = $pdo->prepare("SELECT id, full_name, email, registration_id FROM students WHERE id IN ($ph)");
        $stmt->execute($chunk);
        foreach ($stmt->fetchAll(PDO::FETCH_ASSOC) as $r) {
            $sid = (string)$r['id'];
            $rows[$sid]['name'] = (string)($r['full_name'] ?? '');
            $rows[$sid]['email'] = (string)($r['email'] ?? '');
            $rows[$sid]['registrationId'] = (string)($r['registration_id'] ?? '');
        }
        $stmt->closeCursor();
    }

    $list = array_values($rows);
    usort($list, static fn($a, $b) => strcasecmp($a['name'] !== '' ? $a['name'] : $a['email'], $b['name'] !== '' ? $b['name'] : $b['email']));
    $truncated = count($list) > EMAIL_REPORT_MAX_ROWS;
    if ($truncated) {
        $list = array_slice($list, 0, EMAIL_REPORT_MAX_ROWS);
    }
    return [
        'examId' => (string)$exam['id'],
        'examTitle' => (string)$exam['title'],
        'timezone' => isset($exam['timezone']) && $exam['timezone'] !== '' ? (string)$exam['timezone'] : null,
        'generatedAt' => (int)(microtime(true) * 1000),
        'truncated' => $truncated,
        'rows' => $list,
    ];
}
