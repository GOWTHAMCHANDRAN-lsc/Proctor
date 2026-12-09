<?php
declare(strict_types=1);

require __DIR__ . '/_bootstrap.php';
require_once __DIR__ . '/_recording_schema.php';

function datetime_to_ms(?string $dt): ?int {
    if ($dt === null) return null;
    $ts = strtotime($dt);
    if ($ts === false) return null;
    $ms = (int)($ts * 1000);
    if (strpos($dt, '.') !== false) {
        $parts = explode('.', $dt, 2);
        $ms += (int)substr(str_pad($parts[1], 3, '0'), 0, 3);
    }
    return $ms;
}

function storage_root(): string {
    return realpath(__DIR__ . '/..') . DIRECTORY_SEPARATOR . 'storage' . DIRECTORY_SEPARATOR . 'recordings';
}

function ensure_dir(string $dir): void {
    if (is_dir($dir)) return;
    // Group-writable (www-data group) so the nightly evidence_retention.php cron, which runs as a
    // member of that group, can delete expired clips. PHP-FPM's umask 022 would otherwise give 0755.
    $oldUmask = umask(0002);
    $ok = @mkdir($dir, 0775, true);
    umask($oldUmask);
    if (!$ok && !is_dir($dir)) {
        throw new RuntimeException('Failed to create storage directory.');
    }
}

/**
 * Sanitise a value used as a single path segment. exam_id is client-supplied at exam creation, so a
 * crafted id (e.g. "../../etc") must never escape the storage tree. Keep only safe characters.
 */
function safe_path_segment($value): string {
    $clean = preg_replace('/[^A-Za-z0-9_-]/', '', (string)$value);
    return $clean === '' ? 'unknown' : $clean;
}

// Recording uploads: only real video types are stored or served (a client-chosen "text/html" was
// served back as a web page on this origin), and each stream is capped so uploads can't fill the disk.
const RECORDING_ALLOWED_MIME = ['video/webm', 'video/mp4', 'video/x-matroska'];
const RECORDING_MAX_STREAM_BYTES = 4294967296; // 4 GB per stream
const RECORDING_MAX_PER_SESSION = 30;

// ── Evidence clips + timeline snapshots (exam recording mode CLIPS) ────────────────────────────
// A CLIPS attempt uploads no continuous video. The browser keeps the last ~15 s segments of the
// combined (screen + camera) stream in memory and, when an incident is recorded, uploads the
// segments around it as one clip (CLIP action). It also uploads a small camera + screen JPEG every
// 60 s (SNAPSHOT action). Both are stored as files under storage/recordings/_evidence and indexed in
// evidence_clips / evidence_clip_incidents / evidence_snapshots. scripts/evidence_retention.php
// deletes them after EVIDENCE_RETENTION_DAYS (FLAGGED_RETENTION_DAYS for attempts with counted
// violations).
const EVIDENCE_CLIP_MAX_BYTES = 8388608;          // 8 MB per clip (all parts together)
const EVIDENCE_CLIP_MAX_PARTS = 6;
const EVIDENCE_PART_MAX_BYTES = 4194304;          // 4 MB per 15 s part (uploaded in <= 1.5 MB slices)
const EVIDENCE_MAX_CLIPS_PER_RECORDING = 150;
const EVIDENCE_SNAPSHOT_MAX_BYTES = 409600;       // 400 KB per timeline snapshot
const EVIDENCE_SNAPSHOT_MIN_GAP_SEC = 30;
const EVIDENCE_MAX_SNAPSHOTS_PER_RECORDING = 1000;
const EVIDENCE_MAX_INCIDENTS_PER_CLIP = 20;

function evidence_storage_root(): string {
    return storage_root() . DIRECTORY_SEPARATOR . '_evidence';
}

/** Free space (bytes) on the volume that holds the recordings, or null when it can't be read. */
function recording_free_bytes(): ?float {
    foreach ([storage_root(), dirname(storage_root()), realpath(__DIR__ . '/..') ?: __DIR__] as $dir) {
        if (is_dir($dir)) {
            $free = @disk_free_space($dir);
            if ($free !== false) return (float)$free;
        }
    }
    return null;
}

/** Below this much free disk, INIT refuses to START a full recording (falls back to clips). */
function full_recording_min_free_gb(): float {
    $raw = pg_env('FULL_RECORDING_MIN_FREE_GB', '20');
    return is_numeric($raw) && (float)$raw >= 0 ? (float)$raw : 20.0;
}

/** Below this much free disk, clip / snapshot uploads are refused so the volume never fills up. */
function evidence_min_free_gb(): float {
    $raw = pg_env('EVIDENCE_MIN_FREE_GB', '2');
    return is_numeric($raw) && (float)$raw >= 0 ? (float)$raw : 2.0;
}

function evidence_disk_ok(): bool {
    $free = recording_free_bytes();
    return $free === null || $free >= evidence_min_free_gb() * 1073741824;
}

function recording_capture_columns_ready(PDO $pdo): bool {
    static $ok = null;
    if ($ok === true) return true;
    // Not db_column_exists(): its per-request cache would still say "missing" right after the
    // ALTER in ensure_evidence_schema() on the very first request.
    try {
        $stmt = $pdo->query("SHOW COLUMNS FROM recording_sessions LIKE 'capture_note'");
        $ok = $stmt !== false && (bool)$stmt->fetch();
        if ($stmt) $stmt->closeCursor();
    } catch (Throwable $e) {
        $ok = false;
    }
    return $ok;
}

/** Client epoch-ms -> DATETIME(3) (UTC connection). Junk / future / >24h-old values become now. */
function evidence_ms_to_datetime($raw): string {
    $nowMs = (int)floor(microtime(true) * 1000);
    $ms = is_numeric($raw) ? (int)$raw : 0;
    if ($ms <= 0 || $ms > $nowMs || $ms < $nowMs - 86400000) $ms = $nowMs;
    $sec = intdiv($ms, 1000);
    return gmdate('Y-m-d H:i:s', $sec) . '.' . str_pad((string)($ms - $sec * 1000), 3, '0', STR_PAD_LEFT);
}

function evidence_safe_incident_id($raw): string {
    $id = preg_replace('/[^A-Za-z0-9_.:-]/', '', (string)$raw);
    return substr((string)$id, 0, 80);
}

/** True when the uploaded file starts like a WebM/Matroska or MP4 video. */
function evidence_is_video_file(string $tmpPath): bool {
    $fh = @fopen($tmpPath, 'rb');
    if ($fh === false) return false;
    $head = (string)fread($fh, 12);
    fclose($fh);
    if (strlen($head) < 8) return false;
    return substr($head, 0, 4) === "\x1A\x45\xDF\xA3" || substr($head, 4, 4) === 'ftyp';
}

function evidence_is_jpeg_file(string $tmpPath): bool {
    $fh = @fopen($tmpPath, 'rb');
    if ($fh === false) return false;
    $head = (string)fread($fh, 3);
    fclose($fh);
    return $head === "\xFF\xD8\xFF";
}

function evidence_dir_for(array $rec): string {
    return evidence_storage_root() . DIRECTORY_SEPARATOR
        . (int)$rec['company_id'] . DIRECTORY_SEPARATOR
        . safe_path_segment($rec['exam_id']) . DIRECTORY_SEPARATOR
        . safe_path_segment($rec['student_id']) . DIRECTORY_SEPARATOR
        . (int)$rec['id'];
}

function evidence_script_dir(): string {
    $scriptDir = rtrim(str_replace('\\', '/', dirname((string)($_SERVER['SCRIPT_NAME'] ?? '/api'))), '/');
    return $scriptDir === '' ? '/api' : $scriptDir;
}

/** Public (admin-facing) shape of an evidence_clips row, with signed part URLs. */
function evidence_clip_public(array $row, array $incidentIds): array {
    $companyId = (int)$row['company_id'];
    $clipId = (int)$row['id'];
    $parts = json_decode((string)$row['parts_json'], true);
    $parts = is_array($parts) ? array_values($parts) : [];
    $base = evidence_script_dir();
    $outParts = [];
    foreach ($parts as $p) {
        // Only parts that have fully arrived are playable.
        if ((int)($p['received'] ?? $p['size'] ?? 0) < (int)($p['size'] ?? 0)) continue;
        $i = (int)($p['index'] ?? 0);
        $sig = media_url_signature('evclip', $companyId, $clipId, (string)$i);
        $outParts[] = [
            'url' => "{$base}/recordings.php?mode=clipfile&clipId={$clipId}&part={$i}&companyId={$companyId}&sig=" . urlencode($sig),
            'sizeBytes' => (int)($p['size'] ?? 0),
            'startedAt' => isset($p['startedAt']) ? (int)$p['startedAt'] : null,
            'endedAt' => isset($p['endedAt']) ? (int)$p['endedAt'] : null,
        ];
    }
    return [
        'id' => $clipId,
        'recordingId' => (int)$row['recording_id'],
        'sessionId' => $row['session_id'] !== null ? (int)$row['session_id'] : null,
        'examId' => (string)$row['exam_id'],
        'studentId' => (string)$row['student_id'],
        'incidentId' => $row['incident_id'] !== null ? (string)$row['incident_id'] : null,
        'incidentIds' => array_values(array_unique(array_filter(array_merge(
            $row['incident_id'] !== null ? [(string)$row['incident_id']] : [], $incidentIds)))),
        'violationId' => $row['violation_id'] !== null ? (int)$row['violation_id'] : null,
        'violationType' => $row['violation_type'] !== null ? (string)$row['violation_type'] : null,
        'countsTowardLimit' => (bool)$row['counts_toward_limit'],
        'eventAt' => datetime_to_ms($row['event_at'] ?? null),
        'startedAt' => datetime_to_ms($row['started_at'] ?? null),
        'endedAt' => datetime_to_ms($row['ended_at'] ?? null),
        'mimeType' => $row['mime_type'] ?? null,
        'sizeBytes' => (int)$row['size_bytes'],
        'parts' => $outParts,
    ];
}

/** Clip rows (+ their linked incident ids) -> public shape. */
function evidence_clips_public(PDO $pdo, array $rows): array {
    if ($rows === []) return [];
    $ids = array_map(static fn($r) => (int)$r['id'], $rows);
    $links = [];
    $stmt = $pdo->prepare('SELECT clip_id, incident_id FROM evidence_clip_incidents WHERE clip_id IN (' . implode(',', array_fill(0, count($ids), '?')) . ')');
    $stmt->execute($ids);
    foreach ($stmt->fetchAll() as $l) {
        $links[(int)$l['clip_id']][] = (string)$l['incident_id'];
    }
    $stmt->closeCursor();
    return array_map(static fn($r) => evidence_clip_public($r, $links[(int)$r['id']] ?? []), $rows);
}

function serve_evidence_image(string $path): void {
    if (!is_file($path)) {
        http_response_code(404);
        echo 'Not found';
        exit;
    }
    http_response_code(200);
    header('Content-Type: image/jpeg');
    header('X-Content-Type-Options: nosniff');
    header("Content-Security-Policy: default-src 'none'; sandbox");
    header('Cache-Control: private, max-age=86400');
    header('Content-Length: ' . filesize($path));
    readfile($path);
    exit;
}

/** The upload's media type reduced to an allowed video type (codec parameters kept). */
function recording_safe_mime(?string $mime): string {
    $raw = strtolower(trim((string)$mime));
    $base = trim(explode(';', $raw, 2)[0]);
    if (!in_array($base, RECORDING_ALLOWED_MIME, true)) {
        return 'video/webm';
    }
    return preg_match('/^[a-z0-9\/.+\-]+(\s*;\s*codecs="?[a-z0-9.,\s\-]*"?)?$/', $raw) === 1 ? $raw : $base;
}

function file_ext_from_mime(?string $mime): string {
    $m = strtolower(trim((string)$mime));
    if (strpos($m, 'mp4') !== false) return 'mp4';
    if (strpos($m, 'webm') !== false) return 'webm';
    return 'webm';
}

function stream_file_with_range(string $path, string $mime): void {
    if (!is_file($path)) {
        http_response_code(404);
        echo 'Not found';
        exit;
    }

    $size = filesize($path);
    $start = 0;
    $end = $size > 0 ? $size - 1 : 0;
    $status = 200;

    $range = $_SERVER['HTTP_RANGE'] ?? '';
    if (is_string($range) && preg_match('/bytes=(\d*)-(\d*)/', $range, $m) && ($m[1] !== '' || $m[2] !== '')) {
        if ($m[1] === '') {
            // Suffix range "bytes=-N" = the LAST N bytes (RFC 9110), not bytes 0..N. Media players
            // use it to read trailing metadata; serving the head instead hands them garbage.
            $rangeStart = max(0, $size - (int)$m[2]);
            $rangeEnd = $end;
        } else {
            $rangeStart = (int)$m[1];
            $rangeEnd = $m[2] !== '' ? (int)$m[2] : $end;
        }
        if ($rangeStart <= $rangeEnd && $rangeStart < $size) {
            $start = max(0, $rangeStart);
            $end = min($end, $rangeEnd);
            $status = 206;
        }
    }

    $length = $size > 0 ? ($end - $start + 1) : 0;
    http_response_code($status);
    // Stored types are client-supplied; only ever serve a video type, and forbid sniffing.
    header('Content-Type: ' . recording_safe_mime($mime));
    header('X-Content-Type-Options: nosniff');
    header("Content-Security-Policy: default-src 'none'; media-src 'self'; sandbox");
    header('Accept-Ranges: bytes');
    header('Cache-Control: no-store, no-cache, must-revalidate, max-age=0');
    header('Pragma: no-cache');
    header('Expires: 0');
    if ($status === 206) {
        header("Content-Range: bytes {$start}-{$end}/{$size}");
    }
    header('Content-Length: ' . $length);

    $fp = fopen($path, 'rb');
    if ($fp === false) {
        http_response_code(500);
        echo 'Failed to open file';
        exit;
    }
    if ($start > 0) {
        fseek($fp, $start);
    }

    $remaining = $length;
    $chunk = 1024 * 1024;
    while ($remaining > 0 && !feof($fp)) {
        $readLen = min($chunk, $remaining);
        $buf = fread($fp, $readLen);
        if ($buf === false) break;
        echo $buf;
        $remaining -= strlen($buf);
        if (function_exists('fastcgi_finish_request')) {
            // noop, let normal output flush control handle it
        }
        flush();
    }
    fclose($fp);
    exit;
}

$method = $_SERVER['REQUEST_METHOD'];
// Registered in api/_schema.php ('recordings'): with a current schema marker the tables exist, so no
// schema statements run here; otherwise run the checks as before.
if (pg_schema_is_current()) {
    $recordingSchemaReady = true;
} else {
    $recordingSchemaReady = ensure_recording_schema($pdo);
    if ($recordingSchemaReady) {
        ensure_recheck_schema($pdo);
    }
}

if ($method === 'GET') {
    $companyId = require_company_id();
    $scriptDir = rtrim(str_replace('\\', '/', dirname((string)($_SERVER['SCRIPT_NAME'] ?? '/api'))), '/');
    if ($scriptDir === '') $scriptDir = '/api';
    $mode = isset($_GET['mode']) ? strtolower(trim((string)$_GET['mode'])) : 'list';

    // mode=file streams actual media to <video> elements — browsers cannot send custom auth headers
    // on media requests, so require_staff() would always 401. Instead it's protected by an HMAC
    // signature (see media_url_signature()) minted only by this staff-authenticated list endpoint;
    // a bare companyId + recordingId is no longer sufficient (that was a guessable-ID IDOR).
    if (!in_array($mode, ['file', 'clipfile', 'snapfile'], true)) {
        require_staff();
    }

    // Free disk on the recording volume — the exam editor shows it next to "Full recording".
    if ($mode === 'capacity') {
        $free = recording_free_bytes();
        json_response([
            'freeGb' => $free !== null ? round($free / 1073741824, 1) : null,
            'minFreeGb' => full_recording_min_free_gb(),
        ]);
    }

    // Evidence clip part / timeline snapshot files: signed URLs (see evidence_clip_public()).
    if ($mode === 'clipfile' || $mode === 'snapfile') {
        if (!$recordingSchemaReady || !ensure_evidence_schema($pdo)) {
            http_response_code(404);
            echo 'Not found';
            exit;
        }
        $sig = trim((string)($_GET['sig'] ?? ''));
        if ($mode === 'clipfile') {
            $clipId = (int)($_GET['clipId'] ?? 0);
            $part = (int)($_GET['part'] ?? -1);
            if ($clipId <= 0 || $part < 0 || !media_url_signature_valid('evclip', $companyId, $clipId, (string)$part, $sig)) {
                http_response_code(403);
                echo 'Forbidden';
                exit;
            }
            $stmt = $pdo->prepare('SELECT dir_path, parts_json, mime_type FROM evidence_clips WHERE id = ? AND company_id = ? LIMIT 1');
            $stmt->execute([$clipId, $companyId]);
            $row = $stmt->fetch();
            $stmt->closeCursor();
            $parts = $row ? json_decode((string)$row['parts_json'], true) : null;
            $file = '';
            foreach (is_array($parts) ? $parts : [] as $p) {
                if ((int)($p['index'] ?? -1) === $part) $file = basename((string)($p['file'] ?? ''));
            }
            if ($file === '') {
                http_response_code(404);
                echo 'Not found';
                exit;
            }
            $mime = (string)($row['mime_type'] ?? 'video/webm');
            if (!empty($_GET['dl'])) {
                header('Content-Disposition: attachment; filename="evidence_clip_' . $clipId . '_part' . ($part + 1) . '.' . file_ext_from_mime($mime) . '"');
            }
            stream_file_with_range((string)$row['dir_path'] . DIRECTORY_SEPARATOR . $file, $mime);
        }
        $snapId = (int)($_GET['snapId'] ?? 0);
        if ($snapId <= 0 || !media_url_signature_valid('evsnap', $companyId, $snapId, '', $sig)) {
            http_response_code(403);
            echo 'Forbidden';
            exit;
        }
        $stmt = $pdo->prepare('SELECT file_path FROM evidence_snapshots WHERE id = ? AND company_id = ? LIMIT 1');
        $stmt->execute([$snapId, $companyId]);
        $path = (string)($stmt->fetchColumn() ?: '');
        $stmt->closeCursor();
        serve_evidence_image($path);
    }

    // One recording's evidence: its clips and its timeline snapshots (Recordings screen).
    if ($mode === 'evidence') {
        $recordingId = (int)($_GET['recordingId'] ?? 0);
        if (!$recordingSchemaReady || $recordingId <= 0 || !ensure_evidence_schema($pdo)) {
            json_response(['clips' => [], 'snapshots' => []]);
        }
        $stmt = $pdo->prepare('SELECT * FROM evidence_clips WHERE recording_id = ? AND company_id = ? ORDER BY started_at ASC, id ASC LIMIT 500');
        $stmt->execute([$recordingId, $companyId]);
        $clipRows = $stmt->fetchAll();
        $stmt->closeCursor();
        $stmt = $pdo->prepare('SELECT id, captured_at, size_bytes FROM evidence_snapshots WHERE recording_id = ? AND company_id = ? ORDER BY captured_at ASC LIMIT 2000');
        $stmt->execute([$recordingId, $companyId]);
        $snapshots = [];
        $base = evidence_script_dir();
        foreach ($stmt->fetchAll() as $snap) {
            $sid = (int)$snap['id'];
            $snapshots[] = [
                'id' => $sid,
                'capturedAt' => datetime_to_ms($snap['captured_at']) ?? 0,
                'sizeBytes' => (int)$snap['size_bytes'],
                'url' => "{$base}/recordings.php?mode=snapfile&snapId={$sid}&companyId={$companyId}&sig=" . urlencode(media_url_signature('evsnap', $companyId, $sid)),
            ];
        }
        $stmt->closeCursor();
        json_response(['clips' => evidence_clips_public($pdo, $clipRows), 'snapshots' => $snapshots]);
    }

    // Clips for a set of incidents (?incidentIds=a,b,c — Security Feed) or for one candidate's
    // attempts (?examId=&studentId= — incident evidence dialog). Used to show "Play clip".
    if ($mode === 'clips') {
        if (!$recordingSchemaReady || !ensure_evidence_schema($pdo)) {
            json_response(['clips' => []]);
        }
        $incidentIds = [];
        foreach (explode(',', (string)($_GET['incidentIds'] ?? '')) as $raw) {
            $id = evidence_safe_incident_id($raw);
            if ($id !== '') $incidentIds[$id] = true;
            if (count($incidentIds) >= 200) break;
        }
        $incidentIds = array_keys($incidentIds);
        $examFilter = trim((string)($_GET['examId'] ?? ''));
        $studentFilter = trim((string)($_GET['studentId'] ?? ''));
        if ($incidentIds !== []) {
            $stmt = $pdo->prepare('SELECT DISTINCT c.* FROM evidence_clip_incidents ci
                                   JOIN evidence_clips c ON c.id = ci.clip_id
                                   WHERE ci.company_id = ? AND ci.incident_id IN (' . implode(',', array_fill(0, count($incidentIds), '?')) . ')
                                   ORDER BY c.id ASC LIMIT 500');
            $stmt->execute(array_merge([$companyId], $incidentIds));
        } elseif ($examFilter !== '' && $studentFilter !== '') {
            $stmt = $pdo->prepare('SELECT * FROM evidence_clips WHERE company_id = ? AND exam_id = ? AND student_id = ? ORDER BY started_at ASC, id ASC LIMIT 500');
            $stmt->execute([$companyId, $examFilter, $studentFilter]);
        } else {
            json_response(['clips' => []]);
        }
        $rows = $stmt->fetchAll();
        $stmt->closeCursor();
        json_response(['clips' => evidence_clips_public($pdo, $rows)]);
    }


    if ($mode === 'summary') {
        if (!$recordingSchemaReady) {
            json_response([
                'summary' => [
                    'cameraCount' => 0,
                    'screenCount' => 0,
                    'combinedCount' => 0,
                    'totalCount' => 0,
                ]
            ]);
        }
        $stmt = $pdo->prepare("SELECT rs.stream_type, COUNT(*) AS cnt
                               FROM recording_streams rs
                               JOIN recording_sessions r ON r.id = rs.recording_session_id
                               WHERE r.company_id = ? AND rs.size_bytes > 0
                               GROUP BY rs.stream_type");
        $stmt->execute([$companyId]);
        $rows = $stmt->fetchAll();
        $stmt->closeCursor();

        $summary = [
            'cameraCount' => 0,
            'screenCount' => 0,
            'combinedCount' => 0,
            'totalCount' => 0,
        ];
        foreach ($rows as $row) {
            $type = (string)$row['stream_type'];
            $cnt = (int)$row['cnt'];
            if ($type === 'camera') $summary['cameraCount'] = $cnt;
            if ($type === 'screen') $summary['screenCount'] = $cnt;
            if ($type === 'combined') $summary['combinedCount'] = $cnt;
            $summary['totalCount'] += $cnt;
        }
        json_response(['summary' => $summary]);
    }

    if ($mode === 'file') {
        if (!$recordingSchemaReady) {
            http_response_code(404);
            echo 'Not found';
            exit;
        }
        $recordingId = isset($_GET['recordingId']) ? (int)$_GET['recordingId'] : 0;
        $streamType = isset($_GET['streamType']) ? strtolower(trim((string)$_GET['streamType'])) : '';
        if ($recordingId <= 0 || !in_array($streamType, ['camera', 'screen', 'combined'], true)) {
            json_response(['error' => 'recordingId and valid streamType are required.'], 400);
        }
        $sig = trim((string)($_GET['sig'] ?? ''));
        if (!media_url_signature_valid('recording', $companyId, $recordingId, $streamType, $sig)) {
            http_response_code(403);
            echo 'Forbidden';
            exit;
        }

        $stmt = $pdo->prepare("SELECT rs.file_path, rs.mime_type
                               FROM recording_streams rs
                               JOIN recording_sessions r ON r.id = rs.recording_session_id
                               WHERE r.company_id = ? AND r.id = ? AND rs.stream_type = ?
                               LIMIT 1");
        $stmt->execute([$companyId, $recordingId, $streamType]);
        $row = $stmt->fetch();
        $stmt->closeCursor();
        if (!$row) {
            http_response_code(404);
            echo 'Not found';
            exit;
        }

        $path = (string)$row['file_path'];
        $mime = (string)($row['mime_type'] ?? 'video/webm');
        if (!empty($_GET['dl'])) {
            $ext = file_ext_from_mime($mime);
            $filename = "recording_{$recordingId}_{$streamType}.{$ext}";
            header('Content-Disposition: attachment; filename="' . $filename . '"');
        }
        stream_file_with_range($path, $mime);
    }

    $limit = isset($_GET['limit']) ? (int)$_GET['limit'] : 120;
    if ($limit <= 0) $limit = 120;
    if ($limit > 500) $limit = 500;
    $examId = isset($_GET['examId']) ? trim((string)$_GET['examId']) : '';
    $studentId = isset($_GET['studentId']) ? trim((string)$_GET['studentId']) : '';

    if (!$recordingSchemaReady) {
        json_response(['recordings' => []]);
    }

    // Reconcile stranded recordings before listing. A recording still marked INIT/RECORDING for a
    // candidate who has NO IN_PROGRESS exam session is orphaned — the exam ended (submit/terminate)
    // or the client died before its COMPLETE call. Close them so the admin never sees a perpetual
    // "recording" row. The 2-minute grace avoids racing a recording that just started before its
    // exam_session row has flipped to IN_PROGRESS.
    try {
        if (db_table_exists($pdo, 'exam_sessions')) {
            $sweep = $pdo->prepare(
                "UPDATE recording_sessions r
                    SET r.status = 'COMPLETED',
                        r.ended_at = NOW(3),
                        r.duration_sec = CASE
                            WHEN r.duration_sec IS NULL OR r.duration_sec = 0
                            THEN GREATEST(0, TIMESTAMPDIFF(SECOND, r.started_at, NOW(3)))
                            ELSE r.duration_sec
                        END
                  WHERE r.company_id = ?
                    AND r.status IN ('INIT', 'RECORDING')
                    AND r.started_at < (NOW(3) - INTERVAL 2 MINUTE)
                    AND NOT EXISTS (
                        SELECT 1 FROM exam_sessions s
                         WHERE s.company_id = r.company_id
                           AND s.exam_id = r.exam_id
                           AND s.student_id = r.student_id
                           AND s.status = 'IN_PROGRESS'
                    )"
            );
            $sweep->execute([$companyId]);
            $sweep->closeCursor();
        }
    } catch (Throwable $e) {
        // Best-effort reconciliation — never block the listing on it.
    }

    $evidenceReady = ensure_evidence_schema($pdo);
    $captureCols = recording_capture_columns_ready($pdo)
        ? 'capture_mode, capture_note'
        : "'FULL' AS capture_mode, NULL AS capture_note";
    $sql = "SELECT id, exam_id, student_id, session_id, status, started_at, ended_at, duration_sec, {$captureCols}
            FROM recording_sessions
            WHERE company_id = ?";
    $params = [$companyId];
    if ($examId !== '') {
        $sql .= " AND exam_id = ?";
        $params[] = $examId;
    }
    if ($studentId !== '') {
        $sql .= " AND student_id = ?";
        $params[] = $studentId;
    }
    $sql .= " ORDER BY started_at DESC LIMIT {$limit}";

    $stmt = $pdo->prepare($sql);
    $stmt->execute($params);
    $sessions = $stmt->fetchAll();
    $stmt->closeCursor();

    $rechecks = [];
    $recheckStmt = $pdo->prepare('SELECT recording_id, status, found_count, error, started_at, finished_at FROM recording_rechecks WHERE company_id = ?');
    $recheckStmt->execute([$companyId]);
    foreach ($recheckStmt->fetchAll() as $row) {
        $rechecks[(int)$row['recording_id']] = $row;
    }
    $recheckStmt->closeCursor();

    // Evidence counts per recording (CLIPS sessions) in two grouped queries.
    $clipCounts = [];
    $snapCounts = [];
    if ($evidenceReady && $sessions !== []) {
        $ids = array_map(static fn($s) => (int)$s['id'], $sessions);
        $in = implode(',', array_fill(0, count($ids), '?'));
        $cStmt = $pdo->prepare("SELECT recording_id, COUNT(*) AS cnt, COALESCE(SUM(size_bytes), 0) AS bytes FROM evidence_clips WHERE recording_id IN ({$in}) GROUP BY recording_id");
        $cStmt->execute($ids);
        foreach ($cStmt->fetchAll() as $c) $clipCounts[(int)$c['recording_id']] = [(int)$c['cnt'], (int)$c['bytes']];
        $cStmt->closeCursor();
        $sStmt = $pdo->prepare("SELECT recording_id, COUNT(*) AS cnt, COALESCE(SUM(size_bytes), 0) AS bytes FROM evidence_snapshots WHERE recording_id IN ({$in}) GROUP BY recording_id");
        $sStmt->execute($ids);
        foreach ($sStmt->fetchAll() as $c) $snapCounts[(int)$c['recording_id']] = [(int)$c['cnt'], (int)$c['bytes']];
        $sStmt->closeCursor();
    }

    $records = [];
    foreach ($sessions as $s) {
        $rid = (int)$s['id'];
        $streamStmt = $pdo->prepare("SELECT stream_type, mime_type, size_bytes, created_at
                                     FROM recording_streams
                                     WHERE recording_session_id = ?");
        $streamStmt->execute([$rid]);
        $streamsRaw = $streamStmt->fetchAll();
        $streamStmt->closeCursor();

        $streams = array_map(function ($row) use ($rid, $companyId, $scriptDir) {
            $type = (string)$row['stream_type'];
            $size = (int)$row['size_bytes'];
            $sig = media_url_signature('recording', $companyId, $rid, $type);
            return [
                'streamType' => $type,
                'mimeType' => $row['mime_type'] ?? null,
                'sizeBytes' => $size,
                'hasFile' => $size > 0,
                'fileUrl' => $size > 0
                    ? ("{$scriptDir}/recordings.php?mode=file&recordingId={$rid}&streamType={$type}&companyId={$companyId}&sig=" . urlencode($sig))
                    : null,
                'createdAt' => datetime_to_ms($row['created_at'] ?? null),
            ];
        }, $streamsRaw);

        $recheck = $rechecks[$rid] ?? null;

        $records[] = [
            'id' => $rid,
            'examId' => $s['exam_id'],
            'studentId' => $s['student_id'],
            'sessionId' => $s['session_id'] !== null ? (int)$s['session_id'] : null,
            'status' => $s['status'],
            'startedAt' => datetime_to_ms($s['started_at']) ?? 0,
            'endedAt' => datetime_to_ms($s['ended_at'] ?? null),
            'durationSec' => $s['duration_sec'] !== null ? (int)$s['duration_sec'] : null,
            'streams' => $streams,
            'captureMode' => strtoupper((string)($s['capture_mode'] ?? 'FULL')) === 'CLIPS' ? 'CLIPS' : 'FULL',
            'captureNote' => $s['capture_note'] ?? null,
            'clipCount' => $clipCounts[$rid][0] ?? 0,
            'snapshotCount' => $snapCounts[$rid][0] ?? 0,
            'evidenceBytes' => ($clipCounts[$rid][1] ?? 0) + ($snapCounts[$rid][1] ?? 0),
            'recheckStatus' => $recheck ? $recheck['status'] : null,
            'recheckFoundCount' => $recheck && $recheck['found_count'] !== null ? (int)$recheck['found_count'] : null,
            'recheckError' => $recheck ? $recheck['error'] : null,
            'recheckFinishedAt' => $recheck ? datetime_to_ms($recheck['finished_at'] ?? null) : null,
        ];
    }

    json_response(['recordings' => $records]);
}

if ($method === 'POST') {
    $payload = null;
    $companyId = null;
    $action = '';

    $contentType = $_SERVER['CONTENT_TYPE'] ?? '';
    if (is_string($contentType) && stripos($contentType, 'multipart/form-data') !== false) {
        // A body over post_max_size reaches PHP with $_POST and $_FILES both EMPTY (no action, no
        // company), and a file over upload_max_filesize arrives with UPLOAD_ERR_INI_SIZE. Answer with
        // a clear, final 413 (clients do not retry 4xx) and leave a trace in the PHP error log.
        $bodyLength = (int)($_SERVER['CONTENT_LENGTH'] ?? 0);
        if ($bodyLength > 0 && $_POST === [] && $_FILES === []) {
            error_log(sprintf('recordings.php: multipart upload of %d bytes dropped by PHP (post_max_size=%s, upload_max_filesize=%s)',
                $bodyLength, (string)ini_get('post_max_size'), (string)ini_get('upload_max_filesize')));
            json_response([
                'error' => 'UPLOAD_TOO_LARGE',
                'message' => 'The upload is larger than the server accepts (post_max_size ' . ini_get('post_max_size') . ').',
            ], 413);
        }
        foreach ($_FILES as $field => $f) {
            $err = is_array($f) ? ($f['error'] ?? UPLOAD_ERR_OK) : UPLOAD_ERR_OK;
            if ($err === UPLOAD_ERR_INI_SIZE || $err === UPLOAD_ERR_FORM_SIZE) {
                error_log(sprintf('recordings.php: upload field %s (action %s) over upload_max_filesize=%s',
                    (string)$field, (string)($_POST['action'] ?? ''), (string)ini_get('upload_max_filesize')));
                json_response([
                    'error' => 'UPLOAD_TOO_LARGE',
                    'message' => 'The uploaded file is larger than the server accepts (upload_max_filesize ' . ini_get('upload_max_filesize') . ').',
                ], 413);
            }
        }
        $companyId = require_company_id();
        $action = strtoupper(trim((string)($_POST['action'] ?? '')));
    } else {
        $payload = json_input();
        $companyId = require_company_id($payload);
        $action = strtoupper(trim((string)($payload['action'] ?? '')));
    }

    if ($action === 'INIT') {
        if (!$recordingSchemaReady) {
            json_response(['error' => 'RECORDING_SCHEMA_UNAVAILABLE', 'message' => 'Recording tables are unavailable. Please run schema migration.'], 503);
        }
        $examId = trim((string)(($payload['examId'] ?? $_POST['examId'] ?? '')));
        $studentId = trim((string)(($payload['studentId'] ?? $_POST['studentId'] ?? '')));
        $sessionIdRaw = $payload['sessionId'] ?? $_POST['sessionId'] ?? null;
        $sessionId = is_numeric($sessionIdRaw) ? (int)$sessionIdRaw : null;
        if ($examId === '' || $studentId === '') {
            json_response(['error' => 'examId and studentId are required.'], 400);
        }
        require_candidate_or_staff($examId, $studentId, (int)$companyId);
        // Only during a live attempt, and a bounded number per attempt.
        $live = db_scalar_int($pdo, "SELECT COUNT(*) FROM exam_sessions WHERE company_id = ? AND exam_id = ? AND student_id = ? AND status = 'IN_PROGRESS'", [$companyId, $examId, $studentId]);
        if ($live === 0) {
            json_response(['error' => 'NO_ACTIVE_SESSION', 'message' => 'There is no exam in progress to record.'], 409);
        }
        if ($sessionId !== null && db_scalar_int($pdo, 'SELECT COUNT(*) FROM recording_sessions WHERE session_id = ? AND company_id = ?', [$sessionId, $companyId]) >= RECORDING_MAX_PER_SESSION) {
            json_response(['error' => 'RECORDING_LIMIT', 'message' => 'Too many recordings for this attempt.'], 429);
        }

        // Capture mode comes from the exam (never from the client). A FULL recording is only STARTED
        // while the volume has room for it; otherwise this attempt records evidence clips and the
        // admin sees why (recording_sessions.capture_note, Recordings screen).
        $requestedMode = 'CLIPS';
        if (db_column_exists($pdo, 'exams', 'recording_mode')) {
            $modeStmt = $pdo->prepare('SELECT recording_mode FROM exams WHERE id = ? AND company_id = ? LIMIT 1');
            $modeStmt->execute([$examId, $companyId]);
            $requestedMode = normalize_recording_mode($modeStmt->fetchColumn() ?: 'CLIPS');
            $modeStmt->closeCursor();
        }
        $captureMode = $requestedMode;
        $captureNote = null;
        if ($requestedMode === 'FULL') {
            $free = recording_free_bytes();
            $minGb = full_recording_min_free_gb();
            if ($free !== null && $free < $minGb * 1073741824) {
                $captureMode = 'CLIPS';
                $captureNote = sprintf('Full recording was not started: only %.1f GB free on the server (needs %s GB). Evidence clips were recorded instead.', $free / 1073741824, rtrim(rtrim(number_format($minGb, 1, '.', ''), '0'), '.'));
            }
        }
        $evidenceReady = ensure_evidence_schema($pdo);

        if ($evidenceReady && recording_capture_columns_ready($pdo)) {
            $stmt = $pdo->prepare("INSERT INTO recording_sessions (company_id, exam_id, student_id, session_id, status, started_at, capture_mode, capture_note)
                                   VALUES (?, ?, ?, ?, 'RECORDING', NOW(3), ?, ?)");
            $stmt->execute([$companyId, $examId, $studentId, $sessionId, $captureMode, $captureNote]);
        } else {
            // Evidence storage unavailable (no ALTER/CREATE rights): keep the old behaviour.
            $captureMode = 'FULL';
            $stmt = $pdo->prepare("INSERT INTO recording_sessions (company_id, exam_id, student_id, session_id, status, started_at)
                                   VALUES (?, ?, ?, ?, 'RECORDING', NOW(3))");
            $stmt->execute([$companyId, $examId, $studentId, $sessionId]);
        }
        $recordingId = (int)$pdo->lastInsertId();
        if ($captureNote !== null) {
            audit_log($pdo, [
                'companyId' => $companyId,
                'actorRole' => 'SYSTEM',
                'actorId' => $studentId,
                'action' => 'RECORDING_FULL_REFUSED',
                'targetType' => 'exam',
                'targetId' => $examId,
                'message' => $captureNote,
                'metadata' => ['recordingId' => $recordingId, 'sessionId' => $sessionId],
            ]);
        }

        audit_log($pdo, [
            'companyId' => $companyId,
            'actorRole' => 'SYSTEM',
            'actorId' => $studentId,
            'action' => 'RECORDING_INIT',
            'targetType' => 'exam',
            'targetId' => $examId,
            'message' => "Recording started (#{$recordingId})",
            'metadata' => ['recordingId' => $recordingId, 'sessionId' => $sessionId, 'captureMode' => $captureMode]
        ]);

        json_response(['ok' => true, 'recordingId' => $recordingId, 'captureMode' => $captureMode, 'fallback' => $captureNote !== null]);
    }

    if ($action === 'CHUNK') {
        if (!$recordingSchemaReady) {
            json_response(['error' => 'RECORDING_SCHEMA_UNAVAILABLE', 'message' => 'Recording tables are unavailable. Please run schema migration.'], 503);
        }
        $recordingId = isset($_POST['recordingId']) ? (int)$_POST['recordingId'] : (int)($payload['recordingId'] ?? 0);
        $streamType = strtolower(trim((string)($_POST['streamType'] ?? ($payload['streamType'] ?? ''))));
        $mimeType = recording_safe_mime((string)($_POST['mimeType'] ?? ($payload['mimeType'] ?? 'video/webm')));
        if ($recordingId <= 0 || !in_array($streamType, ['camera', 'screen', 'combined'], true)) {
            json_response(['error' => 'recordingId and valid streamType are required.'], 400);
        }
        if (!isset($_FILES['chunk']) || !is_uploaded_file($_FILES['chunk']['tmp_name'])) {
            json_response(['error' => 'chunk file is required.'], 400);
        }

        $captureSelect = recording_capture_columns_ready($pdo) ? 'capture_mode' : "'FULL' AS capture_mode";
        $rsStmt = $pdo->prepare("SELECT id, exam_id, student_id, {$captureSelect}
                                 FROM recording_sessions
                                 WHERE id = ? AND company_id = ?
                                 LIMIT 1");
        $rsStmt->execute([$recordingId, $companyId]);
        $session = $rsStmt->fetch();
        $rsStmt->closeCursor();
        if (!$session) {
            json_response(['error' => 'RECORDING_NOT_FOUND'], 404);
        }
        // Only that candidate (or staff) may add to their recording — ids are sequential.
        require_candidate_or_staff((string)$session['exam_id'], (string)$session['student_id'], (int)$companyId);
        // An evidence-clip attempt stores no continuous video. A page still running an older build
        // would keep sending chunks; answer 200 (so it does not retry) without storing anything.
        if (strtoupper((string)($session['capture_mode'] ?? 'FULL')) === 'CLIPS') {
            json_response(['ok' => true, 'written' => 0, 'ignored' => 'CAPTURE_MODE_CLIPS']);
        }
        $existingBytes = db_scalar_int($pdo, 'SELECT COALESCE(SUM(size_bytes), 0) FROM recording_streams WHERE recording_session_id = ? AND stream_type = ?', [$recordingId, $streamType]);
        if ($existingBytes + (int)($_FILES['chunk']['size'] ?? 0) > RECORDING_MAX_STREAM_BYTES) {
            json_response(['error' => 'RECORDING_TOO_LARGE', 'message' => 'This recording has reached its size limit.'], 413);
        }

        $ext = file_ext_from_mime($mimeType);
        $root = storage_root();
        $dir = $root . DIRECTORY_SEPARATOR
            . (int)$companyId . DIRECTORY_SEPARATOR
            . safe_path_segment($session['exam_id']) . DIRECTORY_SEPARATOR
            . safe_path_segment($session['student_id']) . DIRECTORY_SEPARATOR
            . (int)$recordingId;
        ensure_dir($dir);
        $path = $dir . DIRECTORY_SEPARATOR . $streamType . '.' . $ext;

        $tmp = $_FILES['chunk']['tmp_name'];
        $data = file_get_contents($tmp);
        if ($data === false) {
            json_response(['error' => 'Failed to read uploaded chunk.'], 500);
        }
        $written = file_put_contents($path, $data, FILE_APPEND | LOCK_EX);
        if ($written === false) {
            json_response(['error' => 'Failed to store chunk.'], 500);
        }

        $upsert = $pdo->prepare("INSERT INTO recording_streams
            (recording_session_id, stream_type, mime_type, file_path, size_bytes, chunk_count)
            VALUES (?, ?, ?, ?, ?, 1)
            ON DUPLICATE KEY UPDATE
                mime_type = VALUES(mime_type),
                file_path = VALUES(file_path),
                size_bytes = size_bytes + VALUES(size_bytes),
                chunk_count = chunk_count + 1");
        $upsert->execute([$recordingId, $streamType, $mimeType, $path, (int)$written]);

        // Only promote INIT -> RECORDING. A chunk still draining from the client's upload queue after
        // the recording was finalized (client COMPLETE, or the server-side close-out when the exam
        // session ended) used to flip a COMPLETED/FAILED recording back to RECORDING, leaving it
        // looking live/stuck again. The bytes are still appended above; only the status is protected.
        $statusStmt = $pdo->prepare("UPDATE recording_sessions SET status = 'RECORDING' WHERE id = ? AND company_id = ? AND status = 'INIT'");
        $statusStmt->execute([$recordingId, $companyId]);

        json_response(['ok' => true, 'written' => (int)$written]);
    }

    // Evidence clip (CLIPS mode): the 15 s segments around one or more incidents, uploaded together
    // as parts part0..partN (each an independently playable WebM/MP4). Auth exactly like CHUNK.
    // Evidence timeline snapshot (CLIPS mode): one small camera + screen JPEG, every ~60 s.
    if ($action === 'CLIP' || $action === 'SNAPSHOT') {
        if (!$recordingSchemaReady || !ensure_evidence_schema($pdo)) {
            json_response(['error' => 'EVIDENCE_SCHEMA_UNAVAILABLE', 'message' => 'Evidence storage is unavailable.'], 503);
        }
        $recordingId = (int)($_POST['recordingId'] ?? 0);
        if ($recordingId <= 0) {
            json_response(['error' => 'recordingId is required.'], 400);
        }
        $recStmt = $pdo->prepare('SELECT id, company_id, exam_id, student_id, session_id, capture_mode FROM recording_sessions WHERE id = ? AND company_id = ? LIMIT 1');
        $recStmt->execute([$recordingId, $companyId]);
        $rec = $recStmt->fetch();
        $recStmt->closeCursor();
        if (!$rec) {
            json_response(['error' => 'RECORDING_NOT_FOUND'], 404);
        }
        require_candidate_or_staff((string)$rec['exam_id'], (string)$rec['student_id'], (int)$companyId);
        if (strtoupper((string)$rec['capture_mode']) !== 'CLIPS') {
            json_response(['error' => 'NOT_A_CLIP_SESSION', 'message' => 'This attempt is recorded in full.'], 409);
        }
        if (!evidence_disk_ok()) {
            // 507: the client drops this piece of evidence rather than retrying.
            json_response(['error' => 'EVIDENCE_DISK_LOW', 'message' => 'The server is low on disk space.'], 507);
        }
        $dir = evidence_dir_for($rec);
        $sessionRef = $rec['session_id'] !== null ? (int)$rec['session_id'] : null;

        if ($action === 'SNAPSHOT') {
            $file = $_FILES['image'] ?? null;
            if (!$file || !is_uploaded_file((string)$file['tmp_name'])) {
                json_response(['error' => 'image file is required.'], 400);
            }
            $size = (int)($file['size'] ?? 0);
            if ($size <= 0 || $size > EVIDENCE_SNAPSHOT_MAX_BYTES || !evidence_is_jpeg_file((string)$file['tmp_name'])) {
                json_response(['error' => 'INVALID_SNAPSHOT', 'message' => 'Snapshot must be a JPEG under 400 KB.'], 400);
            }
            $last = $pdo->prepare('SELECT COUNT(*) AS cnt, MAX(created_at) AS last_at, TIMESTAMPDIFF(SECOND, MAX(created_at), NOW()) AS age FROM evidence_snapshots WHERE recording_id = ?');
            $last->execute([$recordingId]);
            $lastRow = $last->fetch() ?: [];
            $last->closeCursor();
            if ((int)($lastRow['cnt'] ?? 0) >= EVIDENCE_MAX_SNAPSHOTS_PER_RECORDING
                || ($lastRow['age'] !== null && (int)$lastRow['age'] < EVIDENCE_SNAPSHOT_MIN_GAP_SEC)) {
                json_response(['ok' => true, 'skipped' => true]);
            }
            ensure_dir($dir);
            $capturedAt = evidence_ms_to_datetime($_POST['capturedAt'] ?? null);
            $path = $dir . DIRECTORY_SEPARATOR . 'snap_' . str_replace(['-', ' ', ':', '.'], '', $capturedAt) . '_' . bin2hex(random_bytes(3)) . '.jpg';
            if (!@move_uploaded_file((string)$file['tmp_name'], $path)) {
                json_response(['error' => 'Failed to store snapshot.'], 500);
            }
            @chmod($path, 0664);
            $ins = $pdo->prepare('INSERT INTO evidence_snapshots (company_id, recording_id, session_id, exam_id, student_id, captured_at, file_path, size_bytes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
            $ins->execute([$companyId, $recordingId, $sessionRef, (string)$rec['exam_id'], (string)$rec['student_id'], $capturedAt, $path, $size]);
            json_response(['ok' => true, 'snapshotId' => (int)$pdo->lastInsertId()]);
        }

        // CLIP — ONE slice of ONE part per request (the live PHP limits are upload_max_filesize=2M,
        // post_max_size=8M). The client names the clip with its own clipKey; the first slice that
        // arrives creates the row, later ones append. Slices carry their byte offset in the part,
        // so a retried slice the server already has is acknowledged without being written twice.
        $file = $_FILES['chunk'] ?? null;
        if (!$file || !is_uploaded_file((string)$file['tmp_name'])) {
            json_response(['error' => 'chunk file is required.'], 400);
        }
        $clipKey = (string)($_POST['clipKey'] ?? '');
        if (!preg_match('/^[A-Za-z0-9_-]{8,64}$/', $clipKey)) {
            json_response(['error' => 'A valid clipKey is required.'], 400);
        }
        $partIndex = (int)($_POST['partIndex'] ?? -1);
        $partSize = (int)($_POST['partSize'] ?? 0);
        $offset = (int)($_POST['offset'] ?? -1);
        $sliceSize = (int)($file['size'] ?? 0);
        if ($partIndex < 0 || $partIndex >= EVIDENCE_CLIP_MAX_PARTS || $partSize <= 0 || $partSize > EVIDENCE_PART_MAX_BYTES
            || $offset < 0 || $sliceSize <= 0 || $offset + $sliceSize > $partSize) {
            json_response(['error' => 'INVALID_CLIP', 'message' => 'Invalid clip part / offset.'], 400);
        }
        if ($offset === 0 && !evidence_is_video_file((string)$file['tmp_name'])) {
            json_response(['error' => 'INVALID_CLIP', 'message' => 'Clip parts must be video files.'], 400);
        }

        $mimeType = recording_safe_mime((string)($_POST['mimeType'] ?? 'video/webm'));
        $ext = file_ext_from_mime($mimeType);
        $incidentIds = [];
        $rawIds = json_decode((string)($_POST['incidentIds'] ?? '[]'), true);
        foreach (is_array($rawIds) ? $rawIds : [] as $raw) {
            $iid = evidence_safe_incident_id($raw);
            if ($iid !== '') $incidentIds[$iid] = true;
            if (count($incidentIds) >= EVIDENCE_MAX_INCIDENTS_PER_CLIP) break;
        }
        $primary = evidence_safe_incident_id($_POST['incidentId'] ?? '');
        if ($primary === '' && $incidentIds !== []) $primary = (string)array_key_first($incidentIds);
        if ($primary !== '') $incidentIds[$primary] = true;

        $findClip = function () use ($pdo, $recordingId, $clipKey) {
            $stmt = $pdo->prepare('SELECT id, dir_path, parts_json FROM evidence_clips WHERE recording_id = ? AND client_key = ? LIMIT 1');
            $stmt->execute([$recordingId, $clipKey]);
            $row = $stmt->fetch();
            $stmt->closeCursor();
            return $row ?: null;
        };
        $clip = $findClip();
        if ($clip === null) {
            if (db_scalar_int($pdo, 'SELECT COUNT(*) FROM evidence_clips WHERE recording_id = ?', [$recordingId]) >= EVIDENCE_MAX_CLIPS_PER_RECORDING) {
                json_response(['error' => 'CLIP_LIMIT', 'message' => 'Too many evidence clips for this attempt.'], 429);
            }
            $violationType = strtoupper((string)preg_replace('/[^A-Za-z_]/', '', (string)($_POST['violationType'] ?? '')));
            $violationType = $violationType !== '' ? substr($violationType, 0, 32) : null;
            $counts = in_array(strtolower((string)($_POST['countsTowardLimit'] ?? '')), ['1', 'true'], true) ? 1 : 0;
            // Link to the violation row when it has already landed (normally: the clip waits for the
            // segment after the incident). Matching on incidentId works without it.
            $violationId = null;
            if ($primary !== '' && $sessionRef !== null) {
                try {
                    $vStmt = $pdo->prepare("SELECT id FROM violation_logs
                                            WHERE session_id = ? AND JSON_UNQUOTE(JSON_EXTRACT(metadata_json, '$.incidentId')) = ?
                                            ORDER BY occurred_at ASC LIMIT 1");
                    $vStmt->execute([$sessionRef, $primary]);
                    $vid = $vStmt->fetchColumn();
                    $vStmt->closeCursor();
                    if ($vid) $violationId = (int)$vid;
                } catch (Throwable $e) {
                    // best-effort
                }
            }
            try {
                $ins = $pdo->prepare('INSERT INTO evidence_clips
                    (company_id, recording_id, session_id, exam_id, student_id, client_key, incident_id, violation_id, violation_type, counts_toward_limit, event_at, started_at, ended_at, mime_type, dir_path, parts_json, size_bytes)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)');
                $ins->execute([
                    $companyId, $recordingId, $sessionRef, (string)$rec['exam_id'], (string)$rec['student_id'], $clipKey,
                    $primary !== '' ? $primary : null, $violationId, $violationType, $counts,
                    evidence_ms_to_datetime($_POST['eventAt'] ?? null),
                    evidence_ms_to_datetime($_POST['startedAt'] ?? null),
                    evidence_ms_to_datetime($_POST['endedAt'] ?? null),
                    $mimeType, $dir, '[]',
                ]);
            } catch (Throwable $e) {
                // A concurrent first slice won the unique (recording_id, client_key) race.
            }
            $clip = $findClip();
            if ($clip === null) {
                json_response(['error' => 'Failed to create clip.'], 500);
            }
        }
        $clipId = (int)$clip['id'];
        $clipDir = (string)$clip['dir_path'];
        if ($incidentIds !== []) {
            $link = $pdo->prepare('INSERT IGNORE INTO evidence_clip_incidents (clip_id, company_id, incident_id) VALUES (?, ?, ?)');
            foreach (array_keys($incidentIds) as $iid) {
                $link->execute([$clipId, $companyId, (string)$iid]);
            }
        }

        $parts = json_decode((string)$clip['parts_json'], true);
        $parts = is_array($parts) ? $parts : [];
        $declared = 0;
        foreach ($parts as $p) {
            if ((int)($p['index'] ?? -1) !== $partIndex) $declared += (int)($p['size'] ?? 0);
        }
        if ($declared + $partSize > EVIDENCE_CLIP_MAX_BYTES) {
            json_response(['error' => 'CLIP_TOO_LARGE', 'message' => 'Evidence clips are limited to 8 MB.'], 413);
        }

        ensure_dir($clipDir);
        $name = "clip_{$clipId}_{$partIndex}.{$ext}";
        $path = $clipDir . DIRECTORY_SEPARATOR . $name;
        $fh = @fopen($path, 'cb');
        if ($fh === false || !flock($fh, LOCK_EX)) {
            json_response(['error' => 'Failed to store clip.'], 500);
        }
        clearstatcache(true, $path);
        $have = (int)filesize($path);
        if ($offset + $sliceSize <= $have) {
            // Retry of a slice already stored: acknowledge, write nothing.
            $received = $have;
        } elseif ($offset !== $have) {
            flock($fh, LOCK_UN);
            fclose($fh);
            json_response(['error' => 'OFFSET_MISMATCH', 'message' => 'Clip part offset does not match.', 'expectedOffset' => $have], 409);
        } else {
            fseek($fh, $have);
            $in = @fopen((string)$file['tmp_name'], 'rb');
            $copied = $in !== false ? stream_copy_to_stream($in, $fh) : false;
            if ($in !== false) fclose($in);
            fflush($fh);
            if ($copied === false || $copied !== $sliceSize) {
                ftruncate($fh, $have);
                flock($fh, LOCK_UN);
                fclose($fh);
                json_response(['error' => 'Failed to store clip.'], 500);
            }
            $received = $have + $copied;
        }
        flock($fh, LOCK_UN);
        fclose($fh);
        @chmod($path, 0664);

        // Record the part (re-read under a row lock so two parts can't overwrite each other's entry).
        $pdo->beginTransaction();
        try {
            $lock = $pdo->prepare('SELECT parts_json FROM evidence_clips WHERE id = ? FOR UPDATE');
            $lock->execute([$clipId]);
            $current = json_decode((string)$lock->fetchColumn(), true);
            $lock->closeCursor();
            $current = is_array($current) ? $current : [];
            $entry = [
                'index' => $partIndex,
                'file' => $name,
                'size' => $partSize,
                'received' => min($received, $partSize),
                'startedAt' => is_numeric($_POST['partStartedAt'] ?? null) ? (int)$_POST['partStartedAt'] : null,
                'endedAt' => is_numeric($_POST['partEndedAt'] ?? null) ? (int)$_POST['partEndedAt'] : null,
            ];
            $current = array_values(array_filter($current, static fn($p) => (int)($p['index'] ?? -1) !== $partIndex));
            $current[] = $entry;
            usort($current, static fn($a, $b) => (int)$a['index'] <=> (int)$b['index']);
            $total = array_sum(array_map(static fn($p) => (int)($p['received'] ?? 0), $current));
            $upd = $pdo->prepare('UPDATE evidence_clips SET parts_json = ?, size_bytes = ? WHERE id = ?');
            $upd->execute([json_encode($current), $total, $clipId]);
            $pdo->commit();
        } catch (Throwable $e) {
            if ($pdo->inTransaction()) $pdo->rollBack();
            json_response(['error' => 'Failed to record clip part.'], 500);
        }
        json_response(['ok' => true, 'clipId' => $clipId, 'received' => min($received, $partSize), 'complete' => $received >= $partSize]);
    }

    if ($action === 'COMPLETE') {
        if (!$recordingSchemaReady) {
            json_response(['error' => 'RECORDING_SCHEMA_UNAVAILABLE', 'message' => 'Recording tables are unavailable. Please run schema migration.'], 503);
        }
        $recordingId = (int)($payload['recordingId'] ?? $_POST['recordingId'] ?? 0);
        $durationSecRaw = $payload['durationSec'] ?? $_POST['durationSec'] ?? null;
        $durationSec = is_numeric($durationSecRaw) ? max(0, (int)$durationSecRaw) : null;
        $status = strtoupper(trim((string)($payload['status'] ?? $_POST['status'] ?? 'COMPLETED')));
        if (!in_array($status, ['COMPLETED', 'FAILED'], true)) {
            $status = 'COMPLETED';
        }
        if ($recordingId <= 0) {
            json_response(['error' => 'recordingId is required.'], 400);
        }
        $ownStmt = $pdo->prepare('SELECT exam_id, student_id FROM recording_sessions WHERE id = ? AND company_id = ? LIMIT 1');
        $ownStmt->execute([$recordingId, $companyId]);
        $ownRow = $ownStmt->fetch();
        $ownStmt->closeCursor();
        if (!$ownRow) {
            json_response(['error' => 'RECORDING_NOT_FOUND'], 404);
        }
        require_candidate_or_staff((string)$ownRow['exam_id'], (string)$ownRow['student_id'], (int)$companyId);

        $stmt = $pdo->prepare("UPDATE recording_sessions
                               SET status = ?, ended_at = NOW(3), duration_sec = ?
                               WHERE id = ? AND company_id = ?");
        $stmt->execute([$status, $durationSec, $recordingId, $companyId]);

        json_response(['ok' => true]);
    }

    // Admin-triggered, on-demand re-analysis of a recording's camera stream against the live AI
    // detection engine — the same manual recheck workflow used to catch what live detection
    // missed for Nandhakumar S's sessions, now reachable as a button instead of an ad hoc script.
    // The actual work runs in scripts/recheck_recording.php as a detached background process
    // (it can take several minutes on a long recording), so this only starts the job and returns.
    if ($action === 'RECHECK') {
        if (!$recordingSchemaReady) {
            json_response(['error' => 'RECORDING_SCHEMA_UNAVAILABLE', 'message' => 'Recording tables are unavailable. Please run schema migration.'], 503);
        }
        $actorRole = require_role(['ADMIN', 'SUPER_ADMIN'], $payload);
        $recordingId = (int)($payload['recordingId'] ?? 0);
        if ($recordingId <= 0) {
            json_response(['error' => 'recordingId is required.'], 400);
        }

        // Evidence-clip attempts have no continuous video to re-analyse (the Recordings screen hides
        // the button for them; this is the server-side answer).
        if (recording_capture_columns_ready($pdo)
            && db_scalar_int($pdo, "SELECT COUNT(*) FROM recording_sessions WHERE id = ? AND company_id = ? AND capture_mode = 'CLIPS'", [$recordingId, $companyId]) > 0) {
            json_response(['error' => 'CLIPS_SESSION', 'message' => 'This attempt was recorded as evidence clips, so there is no continuous camera video to re-check. Review its clips and snapshots instead.'], 409);
        }
        // The camera-only stream (older recordings), or else the combined screen + camera stream
        // (full recordings since evidence clips: only the combined stream is recorded) — the recheck
        // script crops the camera picture-in-picture out of it.
        $recStmt = $pdo->prepare("SELECT r.id, r.session_id
                                  FROM recording_sessions r
                                  JOIN recording_streams s ON s.recording_session_id = r.id AND s.stream_type IN ('camera', 'combined') AND s.size_bytes > 0
                                  WHERE r.id = ? AND r.company_id = ? LIMIT 1");
        $recStmt->execute([$recordingId, $companyId]);
        $rec = $recStmt->fetch();
        $recStmt->closeCursor();
        if (!$rec) {
            json_response(['error' => 'No camera recording found for this session.'], 404);
        }
        if ($rec['session_id'] === null) {
            json_response(['error' => 'This recording has no linked exam session.'], 409);
        }

        $existing = $pdo->prepare('SELECT status FROM recording_rechecks WHERE recording_id = ?');
        $existing->execute([$recordingId]);
        $existingStatus = $existing->fetchColumn();
        $existing->closeCursor();
        if ($existingStatus === 'PENDING' || $existingStatus === 'RUNNING') {
            json_response(['error' => 'A recheck is already in progress for this recording.'], 409);
        }

        $upsert = $pdo->prepare('INSERT INTO recording_rechecks (recording_id, company_id, session_id, status, found_count, error, started_at, finished_at)
                                 VALUES (?, ?, ?, "PENDING", NULL, NULL, NOW(3), NULL)
                                 ON DUPLICATE KEY UPDATE
                                     status = "PENDING", found_count = NULL, error = NULL,
                                     started_at = NOW(3), finished_at = NULL');
        $upsert->execute([$recordingId, $companyId, (int)$rec['session_id']]);

        // storage/logs is owned by the deploy user (gokul), not group-writable by www-data — unlike
        // its sibling storage/recordings and storage/live. Log into a www-data-writable directory
        // instead of touching that directory's permissions.
        $recheckLogDir = storage_root() . '/_recheck_logs';
        ensure_dir($recheckLogDir);
        // NOT PHP_BINARY: under php-fpm that resolves to the fpm binary itself, not a CLI runner.
        $phpBin = '/usr/bin/php';
        $script = escapeshellarg(__DIR__ . '/../scripts/recheck_recording.php');
        $logPath = escapeshellarg($recheckLogDir . '/recheck_' . $recordingId . '.log');
        $cmd = escapeshellarg($phpBin) . ' ' . $script . ' ' . escapeshellarg((string)$recordingId)
            . ' >> ' . $logPath . ' 2>&1 &';
        exec($cmd);

        audit_log($pdo, [
            'companyId' => $companyId, 'actorRole' => $actorRole, 'actorId' => get_actor_id($payload),
            'action' => 'RECORDING_RECHECK_START', 'targetType' => 'recording', 'targetId' => (string)$recordingId,
            'message' => "Started on-demand recheck for recording {$recordingId}",
        ]);

        json_response(['ok' => true, 'status' => 'PENDING']);
    }

    json_response(['error' => 'Invalid action.'], 400);
}

json_response(['error' => 'Method not allowed.'], 405);
