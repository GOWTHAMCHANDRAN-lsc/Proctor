<?php
declare(strict_types=1);

require __DIR__ . '/_bootstrap.php';

/** Upper bound for one stored evidence image (base64 data URL characters). */
const VIOLATION_SNAPSHOT_MAX_CHARS = 1500000;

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

/**
 * Evidence images as files. A new violation's image (a data URL, ~100-350 KB) used to be stored in
 * violation_logs.snapshot_base64 — on a 1,000-candidate exam that is gigabytes of LONGTEXT in the
 * InnoDB buffer pool and binlog. New rows store the decoded image under
 * storage/evidence/<company>/<yyyymm>/<session>-<random>.<ext> with the relative path in
 * snapshot_path; reads rebuild the exact same data URL, so API responses are unchanged. Only a
 * canonical base64 image data URL (what canvas.toDataURL produces) is stored as a file — it
 * round-trips byte for byte; anything else, or a failed write, is stored in the column as before.
 * Old rows are untouched. VIOLATION_SNAPSHOT_FILES=0 switches new rows back to the column.
 * storage/ must not be web-served (nginx: location ^~ /storage/ { deny all; }).
 */
function violation_evidence_root(): string {
    return pg_storage_dir() . DIRECTORY_SEPARATOR . 'evidence';
}

const VIOLATION_EVIDENCE_TYPES = ['jpeg' => 'jpg', 'png' => 'png', 'webp' => 'webp'];

/** Write the image; returns the relative path for snapshot_path, or null to keep it in the column. */
function violation_snapshot_to_file(string $dataUrl, int $companyId, int $sessionId): ?string {
    if (preg_match('#^data:image/(jpeg|png|webp);base64,#', $dataUrl, $m) !== 1) {
        return null;
    }
    $prefixLen = strlen($m[0]);
    $b64 = substr($dataUrl, $prefixLen);
    $bytes = base64_decode($b64, true);
    if ($bytes === false || $bytes === '' || base64_encode($bytes) !== $b64) {
        return null; // not canonical base64: would not round-trip exactly
    }
    $ext = VIOLATION_EVIDENCE_TYPES[$m[1]];
    $rel = 'evidence/' . $companyId . '/' . gmdate('Ym') . '/' . $sessionId . '-' . bin2hex(random_bytes(8)) . '.' . $ext;
    $abs = pg_storage_dir() . DIRECTORY_SEPARATOR . str_replace('/', DIRECTORY_SEPARATOR, $rel);
    $dir = dirname($abs);
    $oldUmask = umask(0002);   // group-writable, like recordings.php ensure_dir()
    $made = is_dir($dir) || @mkdir($dir, 0775, true);
    umask($oldUmask);
    if (!$made && !is_dir($dir)) {
        error_log('[violations] cannot create ' . $dir . '; storing the snapshot in the database');
        return null;
    }
    $tmp = $abs . '.tmp';
    if (@file_put_contents($tmp, $bytes, LOCK_EX) !== strlen($bytes) || !@rename($tmp, $abs)) {
        @unlink($tmp);
        error_log('[violations] cannot write ' . $abs . '; storing the snapshot in the database');
        return null;
    }
    return $rel;
}

/** The stored data URL for a snapshot_path, exactly as it was posted; null if missing/invalid. */
function violation_snapshot_from_file(?string $rel): ?string {
    if (!is_string($rel) || preg_match('#^evidence/\d+/\d{6}/[A-Za-z0-9_-]+\.(jpg|png|webp)$#', $rel, $m) !== 1) {
        return null;
    }
    $bytes = @file_get_contents(pg_storage_dir() . DIRECTORY_SEPARATOR . str_replace('/', DIRECTORY_SEPARATOR, $rel));
    if (!is_string($bytes) || $bytes === '') {
        return null;
    }
    $mime = ['jpg' => 'jpeg', 'png' => 'png', 'webp' => 'webp'][$m[1]];
    return 'data:image/' . $mime . ';base64,' . base64_encode($bytes);
}

function violation_category_for_type(string $type): string {
    return match ($type) {
        'AUDIO_DETECTED' => 'microphone',
        'TAB_SWITCH', 'COPY_PASTE' => 'browser',
        'FULLSCREEN_EXIT' => 'screen',
        'LOCATION_CHANGE' => 'location',
        'SUSPICIOUS_BEHAVIOR' => 'behavior',
        default => 'camera',
    };
}

$method = $_SERVER['REQUEST_METHOD'];
// Registered in api/_schema.php ('violations'): runs only while the schema marker is stale.
if (!pg_schema_is_current()) {
    ensure_violation_enum($pdo);
    ensure_violation_metadata_schema($pdo);
}

if ($method === 'GET') {
    require_staff(); // admin-only read: blocks tokenless/forged-header access
    $companyId = require_company_id();
    $limit = isset($_GET['limit']) ? (int)$_GET['limit'] : 20;
    if ($limit <= 0) $limit = 20;
    if ($limit > 2000) $limit = 2000;
    $sessionId = isset($_GET['sessionId']) ? (int)$_GET['sessionId'] : null;
    $studentFilter = isset($_GET['studentId']) ? trim((string)$_GET['studentId']) : '';
    $examFilter = isset($_GET['examId']) ? trim((string)$_GET['examId']) : '';
    // ?noSnapshots=1 skips the base64 evidence images (often tens of KB each). Count-only callers like
    // the Dashboard tile poll 200 rows every 15 s and never display them.
    $snapshotColumn = (($_GET['noSnapshots'] ?? '') === '1') ? 'NULL AS snapshot_base64' : 'vl.snapshot_base64';
    // Paging for report exports (fetchIncidents in services/resultReports.ts).
    $offset = isset($_GET['offset']) ? max(0, (int)$_GET['offset']) : 0;
    // ?ids=1,2,3 loads specific rows (with their evidence images): screens poll the feed with
    // noSnapshots=1 and fetch only the images they actually show — combined camera + screen
    // evidence is ~100-250 KB per image, far too much to re-download on every poll.
    $idFilter = [];
    if (isset($_GET['ids'])) {
        foreach (explode(',', (string)$_GET['ids']) as $rawId) {
            $rawId = trim($rawId);
            if ($rawId !== '' && ctype_digit($rawId)) $idFilter[] = (int)$rawId;
            if (count($idFilter) >= 200) break;
        }
        $idFilter = array_values(array_unique($idFilter));
        if (count($idFilter) === 0) json_response(['violations' => []]);
    }
    if (!db_table_exists($pdo, 'violation_logs') || !db_table_exists($pdo, 'exam_sessions')) {
        json_response(['violations' => []]);
    }

    $hasCategory = db_column_exists($pdo, 'violation_logs', 'category');
    $hasConfidence = db_column_exists($pdo, 'violation_logs', 'confidence');
    $hasMetadataJson = db_column_exists($pdo, 'violation_logs', 'metadata_json');
    $hasReviews = db_table_exists($pdo, 'violation_reviews');
    $hasSnapshotPath = db_column_exists($pdo, 'violation_logs', 'snapshot_path');
    $wantSnapshots = $snapshotColumn !== 'NULL AS snapshot_base64';
    $snapshotPathColumn = $hasSnapshotPath && $wantSnapshots ? 'vl.snapshot_path' : 'NULL AS snapshot_path';
    $hasSnapshotExpr = $hasSnapshotPath
        ? '(vl.snapshot_base64 IS NOT NULL OR vl.snapshot_path IS NOT NULL)'
        : '(vl.snapshot_base64 IS NOT NULL)';

    if ($sessionId) {
        $stmt = $pdo->prepare('SELECT
                vl.id,
                vl.session_id,
                es.exam_id,
                es.student_id,
                vl.occurred_at,
                vl.type,
                ' . ($hasCategory ? 'vl.category' : 'NULL AS category') . ',
                ' . ($hasConfidence ? 'vl.confidence' : 'NULL AS confidence') . ',
                vl.description,
                ' . $snapshotColumn . ',
                ' . $snapshotPathColumn . ',
                ' . $hasSnapshotExpr . ' AS has_snapshot,
                ' . ($hasMetadataJson ? 'vl.metadata_json' : 'NULL AS metadata_json') . ',
                ' . ($hasReviews ? 'vr.decision' : 'NULL') . ' AS review_decision,
                ' . ($hasReviews ? 'vr.note' : 'NULL') . ' AS review_note,
                ' . ($hasReviews ? 'vr.reviewer' : 'NULL') . ' AS review_reviewer,
                ' . ($hasReviews ? 'vr.reviewed_at' : 'NULL') . ' AS review_time
            FROM violation_logs vl
            JOIN exam_sessions es ON es.id = vl.session_id
            ' . ($hasReviews ? 'LEFT JOIN violation_reviews vr ON vr.violation_id = vl.id' : '') . '
            WHERE vl.session_id = ? AND es.company_id = ?
            ' . (count($idFilter) > 0 ? 'AND vl.id IN (' . implode(',', array_fill(0, count($idFilter), '?')) . ')' : '') . '
            ORDER BY vl.occurred_at DESC
            LIMIT ? OFFSET ?');
        $bindIndex = 1;
        $stmt->bindValue($bindIndex++, $sessionId, PDO::PARAM_INT);
        $stmt->bindValue($bindIndex++, $companyId, PDO::PARAM_INT);
        foreach ($idFilter as $id) {
            $stmt->bindValue($bindIndex++, $id, PDO::PARAM_INT);
        }
        $stmt->bindValue($bindIndex++, $limit, PDO::PARAM_INT);
        $stmt->bindValue($bindIndex++, $offset, PDO::PARAM_INT);
        $stmt->execute();
        $rows = $stmt->fetchAll();
        $stmt->closeCursor();
    } else {
        $stmt = $pdo->prepare('SELECT
                vl.id,
                vl.session_id,
                es.exam_id,
                es.student_id,
                vl.occurred_at,
                vl.type,
                ' . ($hasCategory ? 'vl.category' : 'NULL AS category') . ',
                ' . ($hasConfidence ? 'vl.confidence' : 'NULL AS confidence') . ',
                vl.description,
                ' . $snapshotColumn . ',
                ' . $snapshotPathColumn . ',
                ' . $hasSnapshotExpr . ' AS has_snapshot,
                ' . ($hasMetadataJson ? 'vl.metadata_json' : 'NULL AS metadata_json') . ',
                ' . ($hasReviews ? 'vr.decision' : 'NULL') . ' AS review_decision,
                ' . ($hasReviews ? 'vr.note' : 'NULL') . ' AS review_note,
                ' . ($hasReviews ? 'vr.reviewer' : 'NULL') . ' AS review_reviewer,
                ' . ($hasReviews ? 'vr.reviewed_at' : 'NULL') . ' AS review_time
            FROM violation_logs vl
            JOIN exam_sessions es ON es.id = vl.session_id
            ' . ($hasReviews ? 'LEFT JOIN violation_reviews vr ON vr.violation_id = vl.id' : '') . '
            WHERE vl.company_id = ?
            ' . ($studentFilter !== '' ? 'AND es.student_id = ?' : '') . '
            ' . ($examFilter !== '' ? 'AND es.exam_id = ?' : '') . '
            ' . (count($idFilter) > 0 ? 'AND vl.id IN (' . implode(',', array_fill(0, count($idFilter), '?')) . ')' : '') . '
            ORDER BY vl.occurred_at DESC
            LIMIT ? OFFSET ?');
        $bindIndex = 1;
        $stmt->bindValue($bindIndex++, $companyId, PDO::PARAM_INT);
        if ($studentFilter !== '') {
            $stmt->bindValue($bindIndex++, $studentFilter, PDO::PARAM_STR);
        }
        if ($examFilter !== '') {
            $stmt->bindValue($bindIndex++, $examFilter, PDO::PARAM_STR);
        }
        foreach ($idFilter as $id) {
            $stmt->bindValue($bindIndex++, $id, PDO::PARAM_INT);
        }
        $stmt->bindValue($bindIndex++, $limit, PDO::PARAM_INT);
        $stmt->bindValue($bindIndex++, $offset, PDO::PARAM_INT);
        $stmt->execute();
        $rows = $stmt->fetchAll();
        $stmt->closeCursor();
    }

    $violations = array_map(function ($row) {
        $metadata = null;
        if (isset($row['metadata_json']) && is_string($row['metadata_json']) && $row['metadata_json'] !== '') {
            $decoded = json_decode($row['metadata_json'], true);
            $metadata = is_array($decoded) ? $decoded : null;
        }
        return [
            'id' => $row['id'],
            'sessionId' => isset($row['session_id']) ? (int)$row['session_id'] : null,
            'examId' => $row['exam_id'],
            'studentId' => $row['student_id'],
            'timestamp' => datetime_to_ms($row['occurred_at']) ?? 0,
            'type' => $row['type'],
            'category' => $row['category'] ?? violation_category_for_type((string)$row['type']),
            'confidence' => isset($row['confidence']) && $row['confidence'] !== null ? (float)$row['confidence'] : null,
            'description' => $row['description'],
            // File-stored evidence (new rows) comes back as the same data URL the column would hold.
            'snapshot' => $row['snapshot_base64'] ?? violation_snapshot_from_file($row['snapshot_path'] ?? null),
            'hasSnapshot' => !empty($row['has_snapshot']),
            'metadata' => $metadata,
            'review' => [
                'decision' => $row['review_decision'] ?? null,
                'note' => $row['review_note'] ?? null,
                'reviewer' => $row['review_reviewer'] ?? null,
                'reviewedAt' => isset($row['review_time']) ? (datetime_to_ms($row['review_time']) ?? null) : null,
            ],
        ];
    }, $rows);

    json_response(['violations' => $violations]);
}

if ($method === 'POST') {
    $payload = json_input();
    $companyId = require_company_id($payload);
    $action = $payload['action'] ?? null;
    if ($action === 'review') {
        $actorRole = require_role(['ADMIN', 'PROCTOR'], $payload);
        if (!db_table_exists($pdo, 'violation_logs') || !db_table_exists($pdo, 'violation_reviews')) {
            json_response(['error' => 'Violation review storage is unavailable on this database.'], 503);
        }
        $violationId = isset($payload['violationId']) ? (int)$payload['violationId'] : 0;
        $decision = isset($payload['decision']) ? strtoupper(trim((string)$payload['decision'])) : '';
        // violation_reviews.decision is ENUM('CLEARED','CONFIRMED','ESCALATED'): anything else used
        // to reach the INSERT and fail as a 500 instead of a clear 400.
        if ($decision !== '' && !in_array($decision, ['CLEARED', 'CONFIRMED', 'ESCALATED'], true)) {
            json_response(['error' => 'decision must be one of CLEARED, CONFIRMED, ESCALATED.'], 400);
        }
        $reviewer = isset($payload['reviewer']) ? (string)$payload['reviewer'] : (get_actor_id($payload) ?? null);
        $note = isset($payload['note']) ? (string)$payload['note'] : null;

        if ($violationId <= 0 || $decision === '') {
            json_response(['error' => 'violationId and decision are required.'], 400);
        }

        $check = $pdo->prepare('SELECT id FROM violation_logs WHERE id = ? AND company_id = ?');
        $check->execute([$violationId, $companyId]);
        if (!$check->fetch()) {
            json_response(['error' => 'Violation not found.'], 404);
        }

        $stmt = $pdo->prepare('INSERT INTO violation_reviews (violation_id, decision, reviewer, note, reviewed_at)
                               VALUES (?, ?, ?, ?, NOW(3))
                               ON DUPLICATE KEY UPDATE decision = VALUES(decision),
                                                       reviewer = VALUES(reviewer),
                                                       note = VALUES(note),
                                                       reviewed_at = VALUES(reviewed_at)');
        $stmt->execute([$violationId, $decision, $reviewer, $note]);
        audit_log($pdo, [
            'companyId' => $companyId,
            'actorRole' => $actorRole,
            'actorId' => $reviewer,
            'action' => 'VIOLATION_REVIEW',
            'targetType' => 'violation',
            'targetId' => (string)$violationId,
            'message' => "Violation reviewed: {$decision}",
            'metadata' => ['note' => $note]
        ]);
        json_response(['ok' => true]);
    }

    $examId = $payload['examId'] ?? null;
    $studentId = $payload['studentId'] ?? null;
    $violations = [];

    if (isset($payload['violations']) && is_array($payload['violations'])) {
        $violations = $payload['violations'];
    } elseif (isset($payload['violation']) && is_array($payload['violation'])) {
        $violations = [$payload['violation']];
    }

    if (!$examId || !$studentId || count($violations) === 0) {
        json_response(['error' => 'examId, studentId, and violations are required.'], 400);
    }
    // Only the candidate (their own exam token) or staff may write violations for this attempt.
    require_candidate_or_staff((string)$examId, (string)$studentId, (int)$companyId);
    if (!db_table_exists($pdo, 'violation_logs') || !db_table_exists($pdo, 'exam_sessions')) {
        json_response(['error' => 'Violation storage is unavailable on this database.'], 503);
    }

    // Resolve the session once for the whole batch. Prefer the exact session the client is
    // running under; fall back to the latest attempt only when it isn't supplied (or is stale
    // after an admin reset). Guessing per-violation attached evidence to the wrong attempt.
    $requestedSessionId = isset($payload['sessionId']) && is_numeric($payload['sessionId'])
        ? (int)$payload['sessionId']
        : null;
    $sessionRowId = null;
    if ($requestedSessionId) {
        $stmt = $pdo->prepare('SELECT id FROM exam_sessions
                               WHERE id = ? AND company_id = ? AND exam_id = ? AND student_id = ?');
        $stmt->execute([$requestedSessionId, $companyId, $examId, $studentId]);
        $row = $stmt->fetch();
        $stmt->closeCursor();
        if ($row) $sessionRowId = (int)$row['id'];
    }
    if ($sessionRowId === null) {
        $stmt = $pdo->prepare('SELECT id FROM exam_sessions
                               WHERE company_id = ? AND exam_id = ? AND student_id = ?
                               ORDER BY start_time DESC
                               LIMIT 1');
        $stmt->execute([$companyId, $examId, $studentId]);
        $row = $stmt->fetch();
        $stmt->closeCursor();
        if ($row) $sessionRowId = (int)$row['id'];
    }
    if ($sessionRowId === null) {
        // saved: 0 tells the client to keep the evidence queued and retry later.
        json_response(['saved' => 0, 'errors' => ['Session not found for this exam attempt.']]);
    }

    $errors = [];
    $count = 0;
    $snapshotFiles = (string)pg_env('VIOLATION_SNAPSHOT_FILES', '1') !== '0'
        && db_column_exists($pdo, 'violation_logs', 'snapshot_path');
    $allowedTypes = ['TAB_SWITCH','NO_FACE','MULTIPLE_FACES','GAZE_AWAY','AUDIO_DETECTED','FULLSCREEN_EXIT','COPY_PASTE','PHONE_DETECTED','ANOMALY_OBJECT','LOCATION_CHANGE','IDENTITY_CHANGE','SUSPICIOUS_BEHAVIOR'];
    foreach ($violations as $v) {
        $type = strtoupper(trim((string)($v['type'] ?? '')));
        $description = $v['description'] ?? '';
        $snapshot = $v['snapshot'] ?? null;
        // Evidence images are combined camera + screen JPEGs (~1280x480, normally well under 250 KB,
        // ~340 KB as base64). Anything far beyond that is not an evidence frame: keep the event but
        // drop the image rather than storing megabytes per row.
        if (!is_string($snapshot) || $snapshot === '' || strlen($snapshot) > VIOLATION_SNAPSHOT_MAX_CHARS) {
            $snapshot = null;
        }
        $category = trim((string)($v['category'] ?? violation_category_for_type($type)));
        $confidence = isset($v['confidence']) && is_numeric($v['confidence'])
            ? max(0, min(1, (float)$v['confidence']))
            : null;
        $metadata = isset($v['metadata']) && (is_array($v['metadata']) || is_object($v['metadata']))
            ? json_encode($v['metadata'])
            : null;
        $timestamp = isset($v['timestamp']) && is_numeric($v['timestamp']) ? ((float)$v['timestamp'] / 1000) : microtime(true);
        // The event time comes from the candidate's clock (kept so queued evidence retains when it
        // happened). A clock running fast, or a junk value, must not date an incident in the future
        // — it would pin itself to the top of every newest-first feed and skew incident grouping —
        // and an out-of-range value makes FROM_UNIXTIME() NULL, failing the insert outright.
        $nowTs = microtime(true);
        if (!is_finite($timestamp) || $timestamp <= 0 || $timestamp > $nowTs) {
            $timestamp = $nowTs;
        }

        if (!in_array($type, $allowedTypes, true)) {
            $errors[] = "Invalid violation type: {$type}";
            continue;
        }

        $snapshotPath = null;
        try {
            $snapshotPath = ($snapshotFiles && $snapshot !== null)
                ? violation_snapshot_to_file($snapshot, (int)$companyId, (int)$sessionRowId)
                : null;
            $values = [
                $companyId,
                $sessionRowId,
                $timestamp,
                $type,
                $category !== '' ? $category : violation_category_for_type($type),
                $confidence,
                $description,
                $snapshotPath !== null ? null : $snapshot,
                $metadata,
            ];
            if ($snapshotFiles) {
                $values[] = $snapshotPath;
            }
            $stmt = $pdo->prepare('INSERT INTO violation_logs
                (company_id, session_id, occurred_at, type, category, confidence, description, snapshot_base64, metadata_json'
                . ($snapshotFiles ? ', snapshot_path' : '') . ')
                VALUES (?, ?, FROM_UNIXTIME(?), ?, ?, ?, ?, ?, ?' . ($snapshotFiles ? ', ?' : '') . ')');
            $stmt->execute($values);
            $count++;
            audit_log($pdo, [
                'companyId' => $companyId,
                'actorRole' => 'STUDENT',
                'actorId' => $studentId,
                'action' => 'VIOLATION_ADD',
                'targetType' => 'exam',
                'targetId' => $examId,
                'message' => $type,
                'metadata' => ['description' => $description, 'category' => $category, 'confidence' => $confidence]
            ]);
        } catch (Throwable $e) {
            if (is_string($snapshotPath)) {
                @unlink(pg_storage_dir() . DIRECTORY_SEPARATOR . str_replace('/', DIRECTORY_SEPARATOR, $snapshotPath));
            }
            $errors[] = $e->getMessage();
        }
    }

    json_response(['saved' => $count, 'errors' => $errors]);
}

json_response(['error' => 'Method not allowed.'], 405);
