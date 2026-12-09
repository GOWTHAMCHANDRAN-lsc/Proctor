<?php
declare(strict_types=1);

/**
 * Apply every registered schema check once, add the hot-path indexes, and write the schema marker
 * (storage/schema_version + storage/schema_columns.json) so web requests skip all schema checks.
 * See api/_schema.php for how the gate works and how to register a new column/table.
 *
 * Run on every deploy, BEFORE the new frontend is switched in (as the web user, or any user that can
 * write storage/ — the files are created group-writable 0664):
 *
 *   php scripts/migrate.php              # run all steps + indexes, write the marker
 *   php scripts/migrate.php --status     # only report whether the marker is current (exit 0 = current)
 *   php scripts/migrate.php --no-indexes # skip the index builds (e.g. during an exam window)
 *   php scripts/migrate.php --force      # write the marker even if a step failed
 *
 * Exit codes: 0 ok, 1 a step/index failed (marker NOT written unless --force), 2 marker not writable,
 * 3 marker stale (--status). Idempotent: re-running when everything is in place only reads metadata.
 * Index builds use ALGORITHM=INPLACE, LOCK=NONE (reads and writes continue while they run).
 */

if (PHP_SAPI !== 'cli') {
    http_response_code(404);
    exit;
}

define('PG_SCHEMA_MIGRATE_CLI', true);
if (!isset($_SERVER['REQUEST_METHOD'])) {
    $_SERVER['REQUEST_METHOD'] = 'CLI';
}
require __DIR__ . '/../api/_bootstrap.php';

$args = array_slice($argv ?? [], 1);
$statusOnly = in_array('--status', $args, true);
$noIndexes = in_array('--no-indexes', $args, true);
$force = in_array('--force', $args, true);

$log = static function (string $line): void {
    fwrite(STDOUT, '[migrate ' . gmdate('H:i:s') . '] ' . $line . PHP_EOL);
};

$log('schema version ' . SCHEMA_VERSION . ', marker ' . pg_schema_marker_path());
$current = pg_schema_is_current(true);
if ($statusOnly) {
    $log($current ? 'marker is CURRENT' : 'marker is STALE (web requests will migrate under a lock, or run this script)');
    exit($current ? 0 : 3);
}

$lockName = null;
try {
    // Same lock the web path takes, so a web request never migrates concurrently with this script.
    $got = (int)$pdo->query("SELECT GET_LOCK(CONCAT('pg_schema_migrate:', DATABASE()), 120)")->fetchColumn() === 1;
    if (!$got) {
        $log('could not take the migration lock within 120 s — another migration is running?');
        exit(1);
    }
    $lockName = true;

    $started = microtime(true);
    $failed = pg_schema_run_all($pdo, $env, $log);
    $indexFailed = [];
    if ($noIndexes) {
        $log('indexes skipped (--no-indexes)');
    } else {
        $indexFailed = pg_schema_ensure_indexes($pdo, $log);
    }

    $allFailed = $failed + array_combine(
        array_map(static fn($k) => "index:{$k}", array_keys($indexFailed)),
        array_values($indexFailed)
    );
    if (count($allFailed) > 0 && !$force) {
        $log('FAILED: ' . implode(', ', array_keys($allFailed)) . ' — marker NOT written (fix and re-run, or use --force)');
        exit(1);
    }
    if (!pg_schema_write_marker($pdo, $allFailed)) {
        $log('could not write ' . pg_schema_marker_path() . ' / ' . pg_schema_columns_path() . ' — is storage/ writable?');
        exit(2);
    }
    $log(sprintf('marker written (%s) in %.1f s', pg_schema_fingerprint(), microtime(true) - $started));
    exit(count($allFailed) > 0 ? 1 : 0);
} finally {
    if ($lockName) {
        try {
            $pdo->query("SELECT RELEASE_LOCK(CONCAT('pg_schema_migrate:', DATABASE()))")->closeCursor();
        } catch (Throwable $e) {
            // released on disconnect
        }
    }
}
