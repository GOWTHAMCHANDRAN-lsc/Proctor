<?php
declare(strict_types=1);

// mode=frame (the wall's <img> tiles) never touches the database: the signed URL names the company
// and session, and the frame's file path is derived from those. Skip the DB connection entirely.
if (($_SERVER['REQUEST_METHOD'] ?? '') === 'GET' && strtolower(trim((string)($_GET['mode'] ?? ''))) === 'frame') {
    define('PG_BOOTSTRAP_NO_DB', true);
}

require __DIR__ . '/_bootstrap.php';

/**
 * Live proctoring relay (frame-push transport).
 *
 * Student (during an active exam) POSTs a small camera snapshot + the current AI proctor status
 * every couple of seconds. A proctor's "live wall" polls mode=wall for all active candidates and
 * renders each latest snapshot as a thumbnail with live status badges. mode=frame streams the
 * latest JPEG for one session.
 *
 * This reuses the existing PHP + MySQL + filesystem stack — no new server process, no WebRTC/TURN.
 * Latency is ~the push interval (a couple of seconds), which is exactly how commercial proctoring
 * "monitoring grids" work.
 */

const LIVE_ONLINE_WINDOW_SEC = 12;   // pushed within this window ⇒ "online" dot
const LIVE_WALL_WINDOW_SEC = 40;     // shown on the wall at all if pushed within this window

function live_datetime_to_ms(?string $dt): ?int {
    if ($dt === null) return null;
    $ts = strtotime($dt);
    if ($ts === false) return null;
    return (int)($ts * 1000);
}

function live_storage_root(): string {
    return realpath(__DIR__ . '/..') . DIRECTORY_SEPARATOR . 'storage' . DIRECTORY_SEPARATOR . 'live';
}

function live_ensure_dir(string $dir): void {
    if (is_dir($dir)) return;
    if (!@mkdir($dir, 0775, true) && !is_dir($dir)) {
        throw new RuntimeException('Failed to create live storage directory.');
    }
}

/** Decode a data-URL / base64 JPEG payload into raw bytes, or null if not a usable image. */
function live_decode_jpeg(?string $dataUrl): ?string {
    if (!is_string($dataUrl) || $dataUrl === '') return null;
    $b64 = $dataUrl;
    $comma = strpos($dataUrl, ',');
    if (strncmp($dataUrl, 'data:', 5) === 0 && $comma !== false) {
        $b64 = substr($dataUrl, $comma + 1);
    }
    $bytes = base64_decode($b64, true);
    if ($bytes === false || strlen($bytes) < 128) return null;
    if (strlen($bytes) > 2 * 1024 * 1024) return null; // sanity cap: snapshots are tiny
    // JPEG magic (FF D8) or PNG magic.
    $isJpeg = (substr($bytes, 0, 2) === "\xFF\xD8");
    $isPng  = (substr($bytes, 0, 8) === "\x89PNG\r\n\x1a\n");
    if (!$isJpeg && !$isPng) return null;
    return $bytes;
}

/** Where PUSH writes a session's latest frame (also what mode=frame serves). */
function live_frame_path(int $companyId, int $sessionId): string {
    return live_storage_root() . DIRECTORY_SEPARATOR . $companyId . DIRECTORY_SEPARATOR . $sessionId . '.jpg';
}

/** Same ranking as riskScore() in components/admin/LiveProctoring.tsx — keep the two in step. */
function live_risk_rank(array $r, bool $online): int {
    $faceCount = $r['face_count'] !== null ? (int)$r['face_count'] : null;
    $multi = (bool)$r['multiple_faces'] || ($faceCount ?? 1) >= 2;
    if (isset($r['risk_score']) && $r['risk_score'] !== null) {
        $score = (int)$r['risk_score'];
        if ($multi) $score = max($score, 70);
        if ((bool)$r['phone']) $score = max($score, 65);
        if ($faceCount === 0) $score = max($score, 45);
        return $score;
    }
    $score = 0;
    if ($multi) $score += 100;
    if ((bool)$r['phone']) $score += 90;
    if ($faceCount === 0) $score += 70;
    if ((bool)$r['gaze_away']) $score += 30;
    if ((bool)$r['mouth_open']) $score += 15;
    if ((bool)$r['eyes_closed']) $score += 10;
    if (!$online) $score += 5;
    return $score;
}

/** Seconds of the candidate's idle push cadence the page is told to use (LIVE_IDLE_PUSH_MS, 2-30 s). */
function live_idle_push_ms(): int {
    $ms = (int)pg_env('LIVE_IDLE_PUSH_MS', '5000');
    return max(2000, min(30000, $ms > 0 ? $ms : 5000));
}

$method = $_SERVER['REQUEST_METHOD'];

// Seconds a single WATCH ping keeps a candidate in high-frame-rate mode. The proctor's modal re-pings
// well within this window; once it stops (modal closed), the student eases back to the idle cadence.
const LIVE_WATCH_TTL_SEC = 6;

if ($method === 'GET' && defined('PG_BOOTSTRAP_NO_DB')) {
    // mode=frame. The frame URL is loaded as an <img> src — browsers never send custom auth headers on
    // image requests, so require_staff() would always 401. Instead it's protected by an HMAC
    // signature minted only by mode=wall (which already requires staff auth); a bare companyId +
    // sessionId is not sufficient (that was a guessable-ID IDOR). No database: PUSH always writes
    // <storage>/live/<companyId>/<sessionId>.jpg, and STOP deletes it.
    $companyId = require_company_id();
    $sessionId = isset($_GET['sessionId']) ? (int)$_GET['sessionId'] : 0;
    $sig = trim((string)($_GET['sig'] ?? ''));
    $path = $sessionId > 0 ? live_frame_path($companyId, $sessionId) : '';
    if ($sessionId <= 0 || !media_url_signature_valid('live', $companyId, $sessionId, '', $sig) || !is_file($path)) {
        http_response_code(404);
        header('Content-Type: text/plain');
        echo 'Not found';
        exit;
    }
    header('Content-Type: image/jpeg');
    // The wall requests each frame version at a unique URL (…&_t=updatedAt), so a given URL's
    // bytes never change — let the browser cache it briefly instead of refetching every render.
    header('Cache-Control: private, max-age=60');
    if ((string)pg_env('LIVE_FRAMES_XACCEL', '0') === '1') {
        // nginx serves the file itself from an `internal` location (see docs in the deploy notes):
        // the PHP worker is released immediately instead of streaming the JPEG.
        header('X-Accel-Redirect: /_live_frames/' . $companyId . '/' . $sessionId . '.jpg');
        exit;
    }
    header('Content-Length: ' . (string)filesize($path));
    readfile($path);
    exit;
}

// Registered in api/_schema.php ('live'): the CREATE TABLE / column checks run only while the schema
// marker is stale; otherwise the table's presence comes from the column snapshot (no query).
$schemaReady = pg_schema_is_current()
    ? db_table_exists($pdo, 'live_proctor_frames')
    : ensure_live_schema_full($pdo);

if ($method === 'GET') {
    $companyId = require_company_id();

    // mode = wall — proctor-only live roster of active candidates.
    require_role(['ADMIN', 'SUPER_ADMIN', 'PROCTOR']);
    $paged = isset($_GET['paged']) && (string)$_GET['paged'] === '1';
    if (!$schemaReady) {
        json_response($paged
            ? ['live' => [], 'total' => 0, 'page' => 1, 'pageSize' => 12, 'counts' => ['total' => 0, 'online' => 0, 'flagged' => 0], 'exams' => [], 'focused' => null, 'serverTime' => db_now_ms()]
            : ['live' => [], 'serverTime' => db_now_ms()]);
    }
    $scriptDir = rtrim(str_replace('\\', '/', dirname((string)($_SERVER['SCRIPT_NAME'] ?? '/api'))), '/');
    if ($scriptDir === '') $scriptDir = '/api';

    $toItem = static function (array $r) use ($scriptDir, $companyId): array {
        $sid = (int)$r['session_id'];
        $age = (int)($r['age_sec'] ?? 999);
        return [
            'sessionId' => $sid,
            'examId' => $r['exam_id'],
            'studentId' => $r['student_id'],
            'faceCount' => $r['face_count'] !== null ? (int)$r['face_count'] : null,
            'gazeAway' => (bool)$r['gaze_away'],
            'eyesClosed' => (bool)$r['eyes_closed'],
            'mouthOpen' => (bool)$r['mouth_open'],
            'phone' => (bool)$r['phone'],
            'multipleFaces' => (bool)$r['multiple_faces'],
            'riskScore' => isset($r['risk_score']) && $r['risk_score'] !== null ? (int)$r['risk_score'] : null,
            'riskLevel' => $r['risk_level'] ?? null,
            'aiNote' => $r['ai_note'] ?? null,
            'lastViolationType' => $r['last_violation_type'] ?? null,
            'lastViolationAt' => live_datetime_to_ms($r['last_violation_at'] ?? null),
            'updatedAt' => live_datetime_to_ms($r['updated_at'] ?? null),
            'startedAt' => live_datetime_to_ms($r['started_at'] ?? null),
            'online' => $age <= LIVE_ONLINE_WINDOW_SEC,
            'ageSec' => $age,
            'frameUrl' => "{$scriptDir}/live.php?mode=frame&sessionId={$sid}&companyId={$companyId}&sig=" . urlencode(media_url_signature('live', $companyId, $sid)),
        ];
    };

    if (!$paged) {
        // Legacy shape (pages loaded before the paged wall): every live candidate in one response.
        $stmt = $pdo->prepare("SELECT lpf.*,
                                      TIMESTAMPDIFF(SECOND, lpf.updated_at, NOW()) AS age_sec
                               FROM live_proctor_frames lpf
                               WHERE lpf.company_id = ?
                                 AND lpf.updated_at >= DATE_SUB(NOW(), INTERVAL ? SECOND)
                               ORDER BY lpf.updated_at DESC");
        $stmt->execute([$companyId, LIVE_WALL_WINDOW_SEC]);
        $rows = $stmt->fetchAll();
        $stmt->closeCursor();
        json_response(['live' => array_map($toItem, $rows), 'serverTime' => db_now_ms()]);
    }

    // Paged wall (current LiveProctoring.tsx): ONE indexed range read of the roster, then filter / rank /
    // slice here and return only the visible page of tiles plus the header counts — instead of every
    // candidate (≈500 bytes each, ×1,000, every poll, per proctor).
    $pageSize = max(1, min(60, (int)($_GET['pageSize'] ?? 12)));
    $page = max(1, (int)($_GET['page'] ?? 1));
    $examFilter = trim((string)($_GET['examId'] ?? ''));
    if ($examFilter === 'ALL') $examFilter = '';
    $flaggedOnly = (string)($_GET['flagged'] ?? '') === '1';
    $term = function_exists('mb_strtolower') ? mb_strtolower(trim((string)($_GET['q'] ?? ''))) : strtolower(trim((string)($_GET['q'] ?? '')));
    $focusId = isset($_GET['focus']) ? (int)$_GET['focus'] : 0;

    $stmt = $pdo->prepare("SELECT lpf.session_id, lpf.exam_id, lpf.student_id, lpf.face_count, lpf.gaze_away,
                                  lpf.eyes_closed, lpf.mouth_open, lpf.phone, lpf.multiple_faces,
                                  lpf.risk_score, lpf.risk_level, lpf.ai_note, lpf.last_violation_type,
                                  lpf.last_violation_at, lpf.updated_at, lpf.started_at,
                                  TIMESTAMPDIFF(SECOND, lpf.updated_at, NOW()) AS age_sec
                             FROM live_proctor_frames lpf
                            WHERE lpf.company_id = ?
                              AND lpf.updated_at >= DATE_SUB(NOW(), INTERVAL ? SECOND)");
    $stmt->execute([$companyId, LIVE_WALL_WINDOW_SEC]);
    $rows = $stmt->fetchAll();
    $stmt->closeCursor();

    // Search matches the candidate's name, id and the exam title (as the wall did in the browser).
    // Looked up only while searching, by primary key (no cross-table join: the live table's collation
    // may differ from students/exams).
    $names = [];
    $titles = [];
    if ($term !== '' && count($rows) > 0) {
        $sids = array_values(array_unique(array_map(static fn($r) => (string)$r['student_id'], $rows)));
        foreach (array_chunk($sids, 500) as $chunk) {
            $q = $pdo->prepare('SELECT id, full_name FROM students WHERE company_id = ? AND id IN (' . implode(',', array_fill(0, count($chunk), '?')) . ')');
            $q->execute(array_merge([$companyId], $chunk));
            foreach ($q->fetchAll() as $n) $names[(string)$n['id']] = (string)$n['full_name'];
            $q->closeCursor();
        }
        $eids = array_values(array_unique(array_map(static fn($r) => (string)$r['exam_id'], $rows)));
        $q = $pdo->prepare('SELECT id, title FROM exams WHERE id IN (' . implode(',', array_fill(0, count($eids), '?')) . ')');
        $q->execute($eids);
        foreach ($q->fetchAll() as $t) $titles[(string)$t['id']] = (string)$t['title'];
        $q->closeCursor();
    }

    $counts = ['total' => count($rows), 'online' => 0, 'flagged' => 0];
    $examIds = [];
    $matches = [];
    $focused = null;
    foreach ($rows as $r) {
        $online = (int)($r['age_sec'] ?? 999) <= LIVE_ONLINE_WINDOW_SEC;
        $rank = live_risk_rank($r, $online);
        if ($online) $counts['online']++;
        if ($rank >= 30) $counts['flagged']++;
        $examIds[(string)$r['exam_id']] = true;
        if ($focusId > 0 && (int)$r['session_id'] === $focusId) {
            $focused = $toItem($r);
        }
        if ($examFilter !== '' && (string)$r['exam_id'] !== $examFilter) continue;
        if ($flaggedOnly && $rank < 30) continue;
        if ($term !== '') {
            $hay = implode(' | ', [$names[(string)$r['student_id']] ?? '', (string)$r['student_id'], $titles[(string)$r['exam_id']] ?? (string)$r['exam_id']]);
            $hay = function_exists('mb_strtolower') ? mb_strtolower($hay) : strtolower($hay);
            if (strpos($hay, $term) === false) continue;
        }
        $r['_rank'] = $rank;
        $r['_updated'] = live_datetime_to_ms($r['updated_at'] ?? null) ?? 0;
        $matches[] = $r;
    }
    usort($matches, static fn($a, $b) => ($b['_rank'] <=> $a['_rank']) ?: ($b['_updated'] <=> $a['_updated']));
    $total = count($matches);
    $pages = max(1, (int)ceil($total / $pageSize));
    $page = min($page, $pages);
    $slice = array_slice($matches, ($page - 1) * $pageSize, $pageSize);

    json_response([
        'live' => array_map($toItem, $slice),
        'total' => $total,
        'page' => $page,
        'pageSize' => $pageSize,
        'counts' => $counts,
        'exams' => array_keys($examIds),
        'focused' => $focused,
        'serverTime' => db_now_ms(),
    ]);
}

if ($method === 'POST') {
    $payload = json_input();
    $companyId = require_company_id($payload);
    $action = strtoupper(trim((string)($payload['action'] ?? 'PUSH')));

    if ($action === 'PUSH') {
        if (!$schemaReady) {
            json_response(['ok' => false, 'error' => 'LIVE_SCHEMA_UNAVAILABLE'], 200);
        }
        $sessionId = isset($payload['sessionId']) && is_numeric($payload['sessionId']) ? (int)$payload['sessionId'] : 0;
        $examId = trim((string)($payload['examId'] ?? ''));
        $studentId = trim((string)($payload['studentId'] ?? ''));
        if ($sessionId <= 0 || $examId === '' || $studentId === '') {
            json_response(['ok' => false, 'error' => 'sessionId, examId and studentId are required.'], 400);
        }
        require_candidate_or_staff($examId, $studentId, (int)$companyId);

        // The session must belong to this company AND to the exam/candidate the push claims to be
        // (defence in depth). Session ids are sequential, so checking the company alone let any
        // client overwrite another candidate's live tile (frame + status) by guessing a neighbour id.
        // The same read tells the student whether a proctor is actively watching right now (the upsert
        // below never touches watched_until, so reading it first gives the same answer as after).
        $chk = $pdo->prepare("SELECT es.id,
                                     (lpf.watched_until IS NOT NULL AND lpf.watched_until > NOW()) AS watched
                                FROM exam_sessions es
                                LEFT JOIN live_proctor_frames lpf ON lpf.session_id = es.id AND lpf.company_id = es.company_id
                               WHERE es.id = ? AND es.company_id = ? AND es.exam_id = ? AND es.student_id = ? LIMIT 1");
        $chk->execute([$sessionId, $companyId, $examId, $studentId]);
        $sessionRow = $chk->fetch();
        $chk->closeCursor();
        if (!$sessionRow) {
            json_response(['ok' => false, 'error' => 'SESSION_NOT_FOUND'], 404);
        }
        $watched = (bool)$sessionRow['watched'];

        $status = is_array($payload['status'] ?? null) ? $payload['status'] : [];
        $faceCount = isset($status['faceCount']) && is_numeric($status['faceCount']) ? (int)$status['faceCount'] : null;
        $gazeAway = !empty($status['gazeAway']) ? 1 : 0;
        $eyesClosed = !empty($status['eyesClosed']) ? 1 : 0;
        $mouthOpen = !empty($status['mouthOpen']) ? 1 : 0;
        $phone = !empty($status['phone']) ? 1 : 0;
        $multipleFaces = (!empty($status['multipleFaces']) || ($faceCount !== null && $faceCount >= 2)) ? 1 : 0;
        $riskScore = isset($status['riskScore']) && is_numeric($status['riskScore'])
            ? max(0, min(100, (int)$status['riskScore'])) : null;
        $riskLevel = isset($status['riskLevel']) && in_array((string)$status['riskLevel'], ['low', 'medium', 'high'], true)
            ? (string)$status['riskLevel'] : null;
        $aiNote = isset($status['aiNote']) && is_string($status['aiNote']) && $status['aiNote'] !== ''
            ? substr($status['aiNote'], 0, 255) : null;
        $lastViolationType = isset($payload['lastViolationType']) && $payload['lastViolationType'] !== ''
            ? substr((string)$payload['lastViolationType'], 0, 32) : null;

        $bytes = live_decode_jpeg($payload['image'] ?? null);
        $path = live_frame_path((int)$companyId, $sessionId);
        live_ensure_dir(dirname($path));
        $size = 0;
        if ($bytes !== null) {
            // Write-then-rename so a concurrent mode=frame read never sees a half-written JPEG.
            $tmp = $path . '.' . getmypid() . '.tmp';
            $written = file_put_contents($tmp, $bytes, LOCK_EX);
            if ($written !== false && @rename($tmp, $path)) {
                $size = (int)$written;
            } else {
                @unlink($tmp);
            }
        }

        $sql = "INSERT INTO live_proctor_frames
                  (session_id, company_id, exam_id, student_id, face_count, gaze_away, eyes_closed,
                   mouth_open, phone, multiple_faces, risk_score, risk_level, ai_note,
                   last_violation_type, last_violation_at, frame_path, size_bytes)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, "
                . ($lastViolationType !== null ? 'NOW()' : 'NULL')
                . ", ?, ?)
                ON DUPLICATE KEY UPDATE
                  face_count = VALUES(face_count),
                  gaze_away = VALUES(gaze_away),
                  eyes_closed = VALUES(eyes_closed),
                  mouth_open = VALUES(mouth_open),
                  phone = VALUES(phone),
                  multiple_faces = VALUES(multiple_faces),
                  risk_score = COALESCE(VALUES(risk_score), risk_score),
                  risk_level = COALESCE(VALUES(risk_level), risk_level),
                  ai_note = COALESCE(VALUES(ai_note), ai_note),
                  last_violation_type = COALESCE(VALUES(last_violation_type), last_violation_type),
                  last_violation_at = " . ($lastViolationType !== null ? 'NOW()' : 'last_violation_at') . ",
                  frame_path = VALUES(frame_path),
                  size_bytes = VALUES(size_bytes),
                  updated_at = NOW()";
        $stmt = $pdo->prepare($sql);
        $stmt->execute([
            $sessionId, $companyId, $examId, $studentId, $faceCount, $gazeAway, $eyesClosed,
            $mouthOpen, $phone, $multipleFaces, $riskScore, $riskLevel, $aiNote,
            $lastViolationType, $path, $size,
        ]);

        // watched: a proctor is watching — the page ramps its push rate up (adaptive loop in ExamTake).
        // idleMs: the cadence the page should use otherwise (older pages ignore it and keep theirs).
        json_response(['ok' => true, 'watched' => $watched, 'idleMs' => live_idle_push_ms()]);
    }

    if ($action === 'WATCH') {
        // A proctor opened this candidate's live view — mark the session "watched" so the student's
        // next pushes come at a high frame rate. Staff-only: students must never raise their own rate.
        require_role(['ADMIN', 'SUPER_ADMIN', 'PROCTOR'], $payload);
        if ($schemaReady) {
            $sessionId = isset($payload['sessionId']) && is_numeric($payload['sessionId']) ? (int)$payload['sessionId'] : 0;
            if ($sessionId > 0) {
                $u = $pdo->prepare("UPDATE live_proctor_frames
                                    SET watched_until = DATE_ADD(NOW(), INTERVAL ? SECOND)
                                    WHERE session_id = ? AND company_id = ?");
                $u->execute([LIVE_WATCH_TTL_SEC, $sessionId, $companyId]);
            }
        }
        json_response(['ok' => true]);
    }

    if ($action === 'STOP') {
        // Student leaving the exam — drop them off the wall immediately.
        if ($schemaReady) {
            $sessionId = isset($payload['sessionId']) && is_numeric($payload['sessionId']) ? (int)$payload['sessionId'] : 0;
            if ($sessionId > 0) {
                // Only that candidate (or staff) may take their tile off the wall — session ids are
                // sequential, so this used to let anyone blank the whole wall.
                $own = $pdo->prepare('SELECT exam_id, student_id FROM exam_sessions WHERE id = ? AND company_id = ? LIMIT 1');
                $own->execute([$sessionId, $companyId]);
                $ownRow = $own->fetch();
                $own->closeCursor();
                if (!$ownRow) {
                    json_response(['ok' => true]);
                }
                require_candidate_or_staff((string)$ownRow['exam_id'], (string)$ownRow['student_id'], (int)$companyId);
                $del = $pdo->prepare("DELETE FROM live_proctor_frames WHERE session_id = ? AND company_id = ?");
                $del->execute([$sessionId, $companyId]);
                // mode=frame serves straight from disk now, so the file goes too.
                @unlink(live_frame_path((int)$companyId, $sessionId));
            }
        }
        json_response(['ok' => true]);
    }

    json_response(['ok' => false, 'error' => 'Invalid action.'], 400);
}

json_response(['error' => 'Method not allowed.'], 405);
