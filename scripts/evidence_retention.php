<?php
declare(strict_types=1);

/**
 * Evidence retention: deletes old evidence clips and timeline snapshots (exam recording mode
 * "Evidence clips", stored under storage/recordings/_evidence by api/recordings.php).
 *
 *   EVIDENCE_RETENTION_DAYS  (default 30)  clips + snapshots older than this are deleted ...
 *   FLAGGED_RETENTION_DAYS   (default 90)  ... except for attempts with a COUNTED violation, which
 *                                          are kept this long instead.
 *   RECORDING_RETENTION_DAYS (default unset = never)
 *                                          Full (continuous) recordings are NEVER deleted unless this
 *                                          is set. When set, finished full recordings older than it
 *                                          (flagged attempts: older than max(it, FLAGGED_RETENTION_DAYS))
 *                                          lose their video files; the recording row stays.
 *
 * Values are read from the process environment first, then from .env.
 *
 * Usage:  php scripts/evidence_retention.php [--dry-run] [--verbose]
 * Cron:   17 3 * * *  www-data  /usr/bin/php /srv/apps/proctor/scripts/evidence_retention.php >> /srv/apps/proctor/storage/recordings/_recheck_logs/retention.log 2>&1
 */

if (PHP_SAPI !== 'cli') {
    http_response_code(404);
    exit;
}
if (!isset($_SERVER['REQUEST_METHOD'])) {
    $_SERVER['REQUEST_METHOD'] = 'CLI';
}

require __DIR__ . '/../api/_bootstrap.php';

$args = array_slice($argv, 1);
$dryRun = in_array('--dry-run', $args, true) || in_array('-n', $args, true);
$verbose = in_array('--verbose', $args, true) || in_array('-v', $args, true);
if (in_array('--help', $args, true) || in_array('-h', $args, true)) {
    fwrite(STDOUT, "usage: php evidence_retention.php [--dry-run] [--verbose]\n");
    exit(0);
}

function retention_setting(string $key): ?string {
    $env = getenv($key);
    if ($env !== false && trim($env) !== '') return trim($env);
    $val = pg_env($key, null);
    return $val !== null && trim((string)$val) !== '' ? trim((string)$val) : null;
}

function retention_days(string $key, ?int $default): ?int {
    $raw = retention_setting($key);
    if ($raw === null) return $default;
    if (!ctype_digit($raw) || (int)$raw < 1) {
        fwrite(STDERR, "{$key}={$raw} is not a whole number of days >= 1 — using " . ($default === null ? 'unset' : (string)$default) . "\n");
        return $default;
    }
    return (int)$raw;
}

function retention_log(string $msg): void {
    fwrite(STDOUT, '[' . gmdate('Y-m-d H:i:s') . 'Z] ' . $msg . "\n");
}

$evidenceDays = retention_days('EVIDENCE_RETENTION_DAYS', 30);
$flaggedDays = max((int)$evidenceDays, (int)retention_days('FLAGGED_RETENTION_DAYS', 90));
$recordingDays = retention_days('RECORDING_RETENTION_DAYS', null);

$projectRoot = realpath(__DIR__ . '/..') ?: dirname(__DIR__);
$recordingsRoot = $projectRoot . DIRECTORY_SEPARATOR . 'storage' . DIRECTORY_SEPARATOR . 'recordings';
$evidenceRoot = $recordingsRoot . DIRECTORY_SEPARATOR . '_evidence';

/** Only ever unlink files inside $root (a corrupt row must not point the script elsewhere). */
function retention_unlink(string $path, string $root, bool $dryRun, int &$bytes): bool {
    $real = realpath($path);
    $rootReal = realpath($root);
    if ($real === false || $rootReal === false || strpos($real, $rootReal . DIRECTORY_SEPARATOR) !== 0 || !is_file($real)) {
        return false;
    }
    $bytes += (int)@filesize($real);
    return $dryRun ? true : @unlink($real);
}

retention_log(($dryRun ? 'DRY RUN — nothing is deleted. ' : '')
    . "Evidence: {$evidenceDays} days, flagged attempts: {$flaggedDays} days, full recordings: "
    . ($recordingDays === null ? 'kept forever (RECORDING_RETENTION_DAYS unset)' : "{$recordingDays} days"));

$hasViolations = db_table_exists($pdo, 'violation_logs') && db_column_exists($pdo, 'violation_logs', 'metadata_json');
$hasClipTable = db_table_exists($pdo, 'evidence_clips');
// An attempt is "flagged" when it has a violation that counted toward a limit (or an evidence clip
// of a counted incident). Violations from before incidents were tagged always counted.
$flaggedSql = static function (string $sessionCol) use ($hasViolations, $hasClipTable): string {
    $sql = $hasClipTable
        ? "EXISTS (SELECT 1 FROM evidence_clips fc WHERE fc.session_id = {$sessionCol} AND fc.counts_toward_limit = 1)"
        : 'FALSE';
    if ($hasViolations) {
        $sql .= " OR EXISTS (SELECT 1 FROM violation_logs fv WHERE fv.session_id = {$sessionCol}
                    AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(fv.metadata_json, '$.countsTowardLimit')), 'true') = 'true')";
    }
    return "({$sessionCol} IS NOT NULL AND ({$sql}))";
};

$totals = ['clips' => 0, 'clipFiles' => 0, 'snapshots' => 0, 'streams' => 0, 'bytes' => 0, 'missingFiles' => 0];

try {
    $evidenceReady = db_table_exists($pdo, 'evidence_clips') && db_table_exists($pdo, 'evidence_snapshots');
    if (!$evidenceReady) {
        retention_log('No evidence tables yet — nothing to do for clips/snapshots.');
    } else {
        // ── Clips ────────────────────────────────────────────────────────────────────────────────
        $lastId = 0;
        while (true) {
            $stmt = $pdo->prepare("SELECT c.id, c.dir_path, c.parts_json, c.session_id, c.size_bytes
                FROM evidence_clips c
                WHERE c.id > ?
                  AND c.created_at < (NOW() - INTERVAL {$evidenceDays} DAY)
                  AND (c.created_at < (NOW() - INTERVAL {$flaggedDays} DAY) OR NOT " . $flaggedSql('c.session_id') . ")
                ORDER BY c.id ASC LIMIT 500");
            $stmt->execute([$lastId]);
            $rows = $stmt->fetchAll();
            $stmt->closeCursor();
            if ($rows === []) break;
            foreach ($rows as $row) {
                $lastId = (int)$row['id'];
                $parts = json_decode((string)$row['parts_json'], true);
                foreach (is_array($parts) ? $parts : [] as $p) {
                    $file = basename((string)($p['file'] ?? ''));
                    if ($file === '') continue;
                    if (retention_unlink((string)$row['dir_path'] . DIRECTORY_SEPARATOR . $file, $evidenceRoot, $dryRun, $totals['bytes'])) {
                        $totals['clipFiles']++;
                    } else {
                        $totals['missingFiles']++;
                    }
                }
                if (!$dryRun) {
                    $pdo->prepare('DELETE FROM evidence_clip_incidents WHERE clip_id = ?')->execute([$lastId]);
                    $pdo->prepare('DELETE FROM evidence_clips WHERE id = ?')->execute([$lastId]);
                }
                $totals['clips']++;
                if ($verbose) retention_log("clip #{$lastId} (session " . ($row['session_id'] ?? '-') . ')');
            }
        }

        // ── Timeline snapshots ───────────────────────────────────────────────────────────────────
        $lastId = 0;
        while (true) {
            $stmt = $pdo->prepare("SELECT s.id, s.file_path, s.session_id
                FROM evidence_snapshots s
                WHERE s.id > ?
                  AND s.created_at < (NOW() - INTERVAL {$evidenceDays} DAY)
                  AND (s.created_at < (NOW() - INTERVAL {$flaggedDays} DAY) OR NOT " . $flaggedSql('s.session_id') . ")
                ORDER BY s.id ASC LIMIT 1000");
            $stmt->execute([$lastId]);
            $rows = $stmt->fetchAll();
            $stmt->closeCursor();
            if ($rows === []) break;
            $ids = [];
            foreach ($rows as $row) {
                $lastId = (int)$row['id'];
                if (!retention_unlink((string)$row['file_path'], $evidenceRoot, $dryRun, $totals['bytes'])) {
                    $totals['missingFiles']++;
                }
                $ids[] = $lastId;
            }
            if (!$dryRun && $ids !== []) {
                $pdo->prepare('DELETE FROM evidence_snapshots WHERE id IN (' . implode(',', array_fill(0, count($ids), '?')) . ')')->execute($ids);
            }
            $totals['snapshots'] += count($ids);
        }

        // Remove evidence directories left empty (deepest first).
        if (!$dryRun && is_dir($evidenceRoot)) {
            $it = new RecursiveIteratorIterator(new RecursiveDirectoryIterator($evidenceRoot, FilesystemIterator::SKIP_DOTS), RecursiveIteratorIterator::CHILD_FIRST);
            foreach ($it as $entry) {
                if ($entry->isDir()) @rmdir($entry->getPathname()); // only succeeds when empty
            }
        }
    }

    // ── Full recordings: only when RECORDING_RETENTION_DAYS is explicitly set ──────────────────
    if ($recordingDays !== null && db_table_exists($pdo, 'recording_streams')) {
        $fullDays = $recordingDays;
        $fullFlaggedDays = max($recordingDays, $flaggedDays);
        $modeFilter = db_column_exists($pdo, 'recording_sessions', 'capture_mode') ? "AND r.capture_mode <> 'CLIPS'" : '';
        $lastId = 0;
        while (true) {
            $stmt = $pdo->prepare("SELECT rs.id, rs.file_path, r.id AS recording_id, r.session_id
                FROM recording_streams rs
                JOIN recording_sessions r ON r.id = rs.recording_session_id
                WHERE rs.id > ?
                  AND r.status IN ('COMPLETED', 'FAILED') {$modeFilter}
                  AND COALESCE(r.ended_at, r.started_at) < (NOW() - INTERVAL {$fullDays} DAY)
                  AND (COALESCE(r.ended_at, r.started_at) < (NOW() - INTERVAL {$fullFlaggedDays} DAY) OR NOT " . $flaggedSql('r.session_id') . ")
                ORDER BY rs.id ASC LIMIT 200");
            $stmt->execute([$lastId]);
            $rows = $stmt->fetchAll();
            $stmt->closeCursor();
            if ($rows === []) break;
            foreach ($rows as $row) {
                $lastId = (int)$row['id'];
                // Never inside _evidence; only the recordings tree.
                $path = (string)$row['file_path'];
                $inEvidence = strpos((string)realpath($path), (string)realpath($evidenceRoot)) === 0 && realpath($evidenceRoot) !== false;
                if ($inEvidence || !retention_unlink($path, $recordingsRoot, $dryRun, $totals['bytes'])) {
                    $totals['missingFiles']++;
                }
                if (!$dryRun) {
                    $pdo->prepare('DELETE FROM recording_streams WHERE id = ?')->execute([$lastId]);
                }
                $totals['streams']++;
                if ($verbose) retention_log("full recording #{$row['recording_id']} stream row #{$lastId}");
            }
        }
    }
} catch (Throwable $e) {
    retention_log('FAILED: ' . $e->getMessage());
    exit(1);
}

retention_log(sprintf(
    '%s %d clip(s) (%d file(s)), %d snapshot(s), %d full-recording stream(s); %.1f MB%s; %d file(s) already missing.',
    $dryRun ? 'Would delete' : 'Deleted',
    $totals['clips'], $totals['clipFiles'], $totals['snapshots'], $totals['streams'],
    $totals['bytes'] / 1048576, $dryRun ? ' would be freed' : ' freed', $totals['missingFiles']
));

if (!$dryRun && ($totals['clips'] + $totals['snapshots'] + $totals['streams']) > 0) {
    try {
        audit_log($pdo, [
            'companyId' => 1,
            'actorRole' => 'SYSTEM',
            'actorId' => 'retention',
            'action' => 'EVIDENCE_RETENTION',
            'targetType' => 'storage',
            'targetId' => 'evidence',
            'message' => "Retention removed {$totals['clips']} clips, {$totals['snapshots']} snapshots, {$totals['streams']} full-recording streams",
            'metadata' => $totals + ['evidenceDays' => $evidenceDays, 'flaggedDays' => $flaggedDays, 'recordingDays' => $recordingDays],
        ]);
    } catch (Throwable $e) {
        // logging only
    }
}
