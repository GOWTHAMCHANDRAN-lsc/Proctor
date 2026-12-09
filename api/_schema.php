<?php
declare(strict_types=1);

/**
 * Schema checks once per deploy, not once per request.
 *
 * Every endpoint used to run its own "ensure" checks (CREATE TABLE IF NOT EXISTS, SHOW COLUMNS before
 * ALTER TABLE ... ADD COLUMN, SHOW INDEX, enum checks, the super-admin seed) on EVERY request — about 27
 * statements in _bootstrap.php alone, ~40 on a live-wall push. With ~1,000 candidates online that is
 * tens of thousands of metadata queries a minute that never change anything.
 *
 * Now:
 *  - Every check lives in the registry below (pg_schema_registry()).
 *  - scripts/migrate.php (run by every deploy) runs the whole registry, adds the indexes in
 *    pg_schema_indexes(), snapshots the column list to storage/schema_columns.json and writes the
 *    marker storage/schema_version = pg_schema_fingerprint().
 *  - On a web request, _bootstrap.php reads the marker (a file read, no SQL). When it matches, no check
 *    runs at all. When it does not (code deployed without running migrate.php), ONE request takes the
 *    MySQL lock GET_LOCK('pg_schema_migrate:<db>'), runs the registry and writes the marker; requests
 *    arriving meanwhile wait on that lock and then find the marker current. A request that cannot get
 *    the lock in time falls back to the old behaviour (all checks, ungated) — never to skipping them.
 *  - db_column_exists() / db_table_exists() answer "exists" from the snapshot (columns are never
 *    dropped by this app), so the per-request SHOW COLUMNS in query builders disappear too. A column
 *    missing from the snapshot is still checked live, so a column added at runtime by an unregistered
 *    db_add_column_if_missing() is found.
 *
 * HOW TO REGISTER A SCHEMA CHANGE (read this before adding a column):
 *  1. Put the CREATE TABLE / db_add_column_if_missing() call in a step of pg_schema_registry() (add a
 *     new step or extend the step of the endpoint that needs it). The function it calls must be
 *     defined in THIS file or _bootstrap.php (not in an endpoint file), so migrate.php can run it.
 *  2. Bump SCHEMA_VERSION. That makes the marker stale, so the next deploy's migrate.php (or, failing
 *     that, the first web request) applies it.
 *  3. At the endpoint call site, run it only while the schema is not current:
 *         if (!pg_schema_is_current()) { ensure_my_thing($pdo); }
 *  An ensure call that is NOT registered keeps running on every request exactly as before (still
 *  correct, just not free) — db_add_column_if_missing() costs one SHOW COLUMNS once its column exists.
 *
 * Emergency switch: PG_SCHEMA_GATE=0 in .env turns gating off (every request runs every check again,
 * the pre-gating behaviour). Default on.
 */

/** Bump on every change to the registry (new table / column / enum member / step). */
const SCHEMA_VERSION = '2026-12-09.4';

function pg_storage_dir(): string {
    $root = realpath(__DIR__ . '/..');
    return ($root !== false ? $root : __DIR__ . '/..') . DIRECTORY_SEPARATOR . 'storage';
}

function pg_schema_marker_path(): string {
    return pg_storage_dir() . DIRECTORY_SEPARATOR . 'schema_version';
}

function pg_schema_columns_path(): string {
    return pg_storage_dir() . DIRECTORY_SEPARATOR . 'schema_columns.json';
}

function pg_schema_gate_enabled(): bool {
    return (string)pg_env('PG_SCHEMA_GATE', '1') !== '0';
}

/**
 * What the marker must say for the schema to count as current: the schema version plus a hash of the
 * database it was applied to and of the super-admin seed list (so pointing .env at another database,
 * or adding a SUPER_ADMIN_EMAILS entry, re-runs the checks once).
 */
function pg_schema_fingerprint(): string {
    $env = $GLOBALS['__pg_env'] ?? [];
    $parts = [
        (string)($env['MYSQL_HOST'] ?? '127.0.0.1'),
        (string)($env['MYSQL_PORT'] ?? '3306'),
        (string)($env['MYSQL_DATABASE'] ?? 'proctorguard'),
        implode(',', list_seed_super_admin_emails(is_array($env) ? $env : [])),
    ];
    return SCHEMA_VERSION . '|' . substr(sha1(implode('|', $parts)), 0, 16);
}

/** Per-request state: null = not read yet. */
function &pg_schema_state(): array {
    static $state = ['current' => null, 'columns' => null];
    return $state;
}

/**
 * True when the marker file says the registry has run for this code + database. Read once per request
 * (pass $reload to re-read, e.g. after waiting for another process's migration).
 */
function pg_schema_is_current(bool $reload = false): bool {
    $state = &pg_schema_state();
    if ($state['current'] !== null && !$reload) {
        return $state['current'];
    }
    if (!pg_schema_gate_enabled()) {
        return $state['current'] = false;
    }
    $raw = @file_get_contents(pg_schema_marker_path());
    $line = is_string($raw) ? trim((string)strtok($raw, "\n")) : '';
    return $state['current'] = ($line !== '' && hash_equals(pg_schema_fingerprint(), $line));
}

/** Lazily loaded column snapshot: ['table' => ['col' => true, ...]], or [] when unavailable. */
function pg_schema_snapshot(): array {
    $state = &pg_schema_state();
    if ($state['columns'] !== null) {
        return $state['columns'];
    }
    $state['columns'] = [];
    if (!pg_schema_is_current()) {
        return $state['columns'];
    }
    $raw = @file_get_contents(pg_schema_columns_path());
    $decoded = is_string($raw) ? json_decode($raw, true) : null;
    if (is_array($decoded) && isset($decoded['tables']) && is_array($decoded['tables'])
        && ($decoded['fingerprint'] ?? '') === pg_schema_fingerprint()) {
        foreach ($decoded['tables'] as $table => $cols) {
            if (is_array($cols)) {
                $state['columns'][strtolower((string)$table)] = array_fill_keys(array_map('strtolower', $cols), true);
            }
        }
    }
    return $state['columns'];
}

/** True only when the snapshot positively lists the column (false = unknown, check live). */
function pg_schema_snapshot_has_column(string $table, string $column): bool {
    $snap = pg_schema_snapshot();
    return isset($snap[strtolower($table)][strtolower($column)]);
}

function pg_schema_snapshot_has_table(string $table): bool {
    $snap = pg_schema_snapshot();
    return isset($snap[strtolower($table)]);
}

/** Atomic write (tmp file + rename) so a reader never sees a half-written marker. */
function pg_schema_write_file(string $path, string $contents): bool {
    $dir = dirname($path);
    if (!is_dir($dir) && !@mkdir($dir, 0775, true) && !is_dir($dir)) {
        return false;
    }
    $tmp = $path . '.' . getmypid() . '.' . bin2hex(random_bytes(3)) . '.tmp';
    if (@file_put_contents($tmp, $contents, LOCK_EX) === false) {
        return false;
    }
    @chmod($tmp, 0664);
    if (!@rename($tmp, $path)) {
        @unlink($tmp);
        return false;
    }
    return true;
}

/** Fresh (uncached) column check, for code that must see a column it may have just added. */
function pg_db_column_exists_fresh(PDO $pdo, string $table, string $column): bool {
    try {
        $stmt = $pdo->prepare("SHOW COLUMNS FROM {$table} LIKE ?");
        $stmt->execute([$column]);
        $exists = (bool)$stmt->fetch();
        $stmt->closeCursor();
        return $exists;
    } catch (Throwable $e) {
        return false;
    }
}

function pg_db_index_exists(PDO $pdo, string $table, string $indexName): bool {
    try {
        $stmt = $pdo->prepare('SELECT 1 FROM information_schema.STATISTICS
                                WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ? LIMIT 1');
        $stmt->execute([$table, $indexName]);
        $exists = (bool)$stmt->fetchColumn();
        $stmt->closeCursor();
        return $exists;
    } catch (Throwable $e) {
        return false;
    }
}

// ---------------------------------------------------------------------------------------------------
// Ensure functions moved here from the endpoints (so migrate.php can run them). Bodies unchanged.
// ---------------------------------------------------------------------------------------------------

/** exam_sessions device/location columns + location log + access-request tables (was sessions.php). */
function ensure_session_security_schema(PDO $pdo): void {
    db_add_column_if_missing($pdo, 'exam_sessions', 'device_metadata_json', 'JSON NULL AFTER device_fingerprint');
    db_add_column_if_missing($pdo, 'exam_sessions', 'location_lat', 'DECIMAL(10,7) NULL AFTER location');
    db_add_column_if_missing($pdo, 'exam_sessions', 'location_lng', 'DECIMAL(10,7) NULL AFTER location_lat');
    db_add_column_if_missing($pdo, 'exam_sessions', 'location_accuracy_m', 'INT NULL AFTER location_lng');
    db_add_column_if_missing($pdo, 'exam_sessions', 'mac_address', 'VARCHAR(32) NULL AFTER device_metadata_json');
    db_add_column_if_missing($pdo, 'exam_sessions', 'mac_bound', 'TINYINT(1) NOT NULL DEFAULT 0 AFTER mac_address');
    $pdo->exec("CREATE TABLE IF NOT EXISTS exam_location_logs (
      id                     BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      company_id             INT NOT NULL DEFAULT 1,
      session_id             BIGINT UNSIGNED NOT NULL,
      exam_id                VARCHAR(64) NOT NULL,
      student_id             VARCHAR(64) NOT NULL,
      latitude               DECIMAL(10,7) NULL,
      longitude              DECIMAL(10,7) NULL,
      accuracy_m             INT NULL,
      location_label         VARCHAR(255) NULL,
      distance_from_start_m  INT NULL,
      flagged                TINYINT(1) NOT NULL DEFAULT 0,
      created_at             TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_location_session (session_id, created_at),
      INDEX idx_location_flagged (company_id, flagged, created_at)
    ) ENGINE=InnoDB");
    ensure_access_request_schema($pdo);
}

/** exam_access_requests (was duplicated in sessions.php and access_requests.php). */
function ensure_access_request_schema(PDO $pdo): void {
    $pdo->exec("CREATE TABLE IF NOT EXISTS exam_access_requests (
      id                     BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      company_id             INT NOT NULL DEFAULT 1,
      exam_id                VARCHAR(64) NOT NULL,
      student_id             VARCHAR(64) NOT NULL,
      session_id             BIGINT UNSIGNED NULL,
      status                 ENUM('PENDING','GRANTED','REVOKED') NOT NULL DEFAULT 'PENDING',
      reason                 TEXT NULL,
      violation_summary_json JSON NULL,
      review_note            TEXT NULL,
      reviewed_by            VARCHAR(64) NULL,
      requested_at           TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      reviewed_at            TIMESTAMP NULL DEFAULT NULL,
      INDEX idx_access_request_lookup (company_id, exam_id, student_id, status),
      INDEX idx_access_request_created (requested_at)
    ) ENGINE=InnoDB");
    db_add_column_if_missing($pdo, 'exam_access_requests', 'request_type', "VARCHAR(32) NOT NULL DEFAULT 'REATTEMPT' AFTER session_id");
    db_add_column_if_missing($pdo, 'exam_access_requests', 'previous_device_fingerprint', "VARCHAR(128) NULL AFTER reason");
    db_add_column_if_missing($pdo, 'exam_access_requests', 'new_device_fingerprint', "VARCHAR(128) NULL AFTER previous_device_fingerprint");
    db_add_column_if_missing($pdo, 'exam_access_requests', 'previous_device_json', "JSON NULL AFTER new_device_fingerprint");
    db_add_column_if_missing($pdo, 'exam_access_requests', 'new_device_json', "JSON NULL AFTER previous_device_json");
}

/** LOCATION_CHANGE enum member + violation metadata columns (was sessions.php). */
function ensure_location_violation_support(PDO $pdo): void {
    try {
        $stmt = $pdo->query("SHOW COLUMNS FROM violation_logs LIKE 'type'");
        $column = $stmt ? $stmt->fetch() : null;
        if ($stmt) $stmt->closeCursor();
        $type = is_array($column) ? (string)($column['Type'] ?? '') : '';
        if (stripos($type, 'LOCATION_CHANGE') === false) {
            $pdo->exec("ALTER TABLE violation_logs MODIFY type ENUM('TAB_SWITCH','NO_FACE','MULTIPLE_FACES','GAZE_AWAY','AUDIO_DETECTED','FULLSCREEN_EXIT','COPY_PASTE','PHONE_DETECTED','ANOMALY_OBJECT','LOCATION_CHANGE') NOT NULL");
        }
    } catch (Throwable $e) {
        // Best effort only.
    }
    ensure_violation_metadata_schema($pdo);
}

/** Full violation type enum (was violations.php). */
function ensure_violation_enum(PDO $pdo): void {
    try {
        $stmt = $pdo->query("SHOW COLUMNS FROM violation_logs LIKE 'type'");
        $column = $stmt ? $stmt->fetch() : null;
        if ($stmt) $stmt->closeCursor();
        $type = is_array($column) ? (string)($column['Type'] ?? '') : '';
        if (stripos($type, 'GAZE_AWAY') !== false && stripos($type, 'LOCATION_CHANGE') !== false && stripos($type, 'IDENTITY_CHANGE') !== false && stripos($type, 'SUSPICIOUS_BEHAVIOR') !== false) {
            return;
        }
        $pdo->exec("ALTER TABLE violation_logs MODIFY type ENUM('TAB_SWITCH','NO_FACE','MULTIPLE_FACES','GAZE_AWAY','AUDIO_DETECTED','FULLSCREEN_EXIT','COPY_PASTE','PHONE_DETECTED','ANOMALY_OBJECT','LOCATION_CHANGE','IDENTITY_CHANGE','SUSPICIOUS_BEHAVIOR') NOT NULL");
    } catch (Throwable $e) {
        // Existing deployments may not allow online enum migration; insert errors will surface normally.
    }
}

/** Violation metadata columns (was violations.php). */
function ensure_violation_metadata_schema(PDO $pdo): void {
    db_add_column_if_missing($pdo, 'violation_logs', 'category', "VARCHAR(32) NULL AFTER type");
    db_add_column_if_missing($pdo, 'violation_logs', 'confidence', "DECIMAL(5,4) NULL AFTER category");
    db_add_column_if_missing($pdo, 'violation_logs', 'metadata_json', "JSON NULL AFTER snapshot_base64");
}

/**
 * violation_logs.snapshot_path: evidence images of new rows are files under storage/evidence/ (see
 * violations.php); old rows keep snapshot_base64. Appended without AFTER so MySQL 8 adds it INSTANT.
 */
function ensure_violation_snapshot_path_column(PDO $pdo): void {
    db_add_column_if_missing($pdo, 'violation_logs', 'snapshot_path', 'VARCHAR(255) NULL');
}

/** live_proctor_frames presence (was live.php). */
function live_table_exists(PDO $pdo): bool {
    static $exists = null;
    if ($exists !== null) return $exists;
    $stmt = $pdo->prepare("SELECT 1 FROM information_schema.TABLES
                           WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'live_proctor_frames' LIMIT 1");
    $stmt->execute();
    $exists = (bool)$stmt->fetchColumn();
    $stmt->closeCursor();
    return $exists;
}

/** live_proctor_frames table (was live.php). Returns whether the table is usable. */
function ensure_live_schema(PDO $pdo): bool {
    if (live_table_exists($pdo)) return true;
    try {
        $pdo->exec("CREATE TABLE IF NOT EXISTS live_proctor_frames (
          session_id          BIGINT UNSIGNED NOT NULL PRIMARY KEY,
          company_id          INT NOT NULL DEFAULT 1,
          exam_id             VARCHAR(64) NOT NULL,
          student_id          VARCHAR(64) NOT NULL,
          face_count          INT NULL,
          gaze_away           TINYINT(1) NOT NULL DEFAULT 0,
          eyes_closed         TINYINT(1) NOT NULL DEFAULT 0,
          mouth_open          TINYINT(1) NOT NULL DEFAULT 0,
          phone               TINYINT(1) NOT NULL DEFAULT 0,
          multiple_faces      TINYINT(1) NOT NULL DEFAULT 0,
          risk_score          INT NULL,
          risk_level          VARCHAR(8) NULL,
          ai_note             VARCHAR(255) NULL,
          last_violation_type VARCHAR(32) NULL,
          last_violation_at   TIMESTAMP NULL DEFAULT NULL,
          frame_path          VARCHAR(1024) NOT NULL,
          size_bytes          INT NOT NULL DEFAULT 0,
          started_at          TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at          TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          INDEX idx_live_company_updated (company_id, updated_at)
        ) ENGINE=InnoDB");
    } catch (Throwable $e) {
        // fall through to re-check (DB user may lack CREATE but table already present)
    }
    return pg_db_column_exists_fresh($pdo, 'live_proctor_frames', 'session_id');
}

/** live_proctor_frames table + the columns added after v1 (was the top of live.php). */
function ensure_live_schema_full(PDO $pdo): bool {
    $ready = ensure_live_schema($pdo);
    if ($ready) {
        // v7 virtual-proctor fields on pre-existing installs.
        db_add_column_if_missing($pdo, 'live_proctor_frames', 'risk_score', "INT NULL AFTER multiple_faces");
        db_add_column_if_missing($pdo, 'live_proctor_frames', 'risk_level', "VARCHAR(8) NULL AFTER risk_score");
        db_add_column_if_missing($pdo, 'live_proctor_frames', 'ai_note', "VARCHAR(255) NULL AFTER risk_level");
        // When a proctor opens a candidate we set this a few seconds ahead; while it's in the future the
        // student's push loop switches to a high frame-rate so the focused view looks like live video.
        db_add_column_if_missing($pdo, 'live_proctor_frames', 'watched_until', "TIMESTAMP NULL DEFAULT NULL AFTER ai_note");
    }
    return $ready;
}

/** Was exams.php. */
function ensure_exam_batch_assignment_schema(PDO $pdo): void {
    $pdo->exec("CREATE TABLE IF NOT EXISTS exam_batch_assignments (
      exam_id     VARCHAR(64) NOT NULL,
      batch_id    BIGINT UNSIGNED NOT NULL,
      assigned_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (exam_id, batch_id),
      INDEX idx_exam_batch_assignments_batch (batch_id)
    ) ENGINE=InnoDB");
}

/** Was exams.php. */
function ensure_exam_invitation_schema(PDO $pdo): void {
    $fresh = !db_table_exists($pdo, 'exam_invitations');
    $pdo->exec("CREATE TABLE IF NOT EXISTS exam_invitations (
      exam_id    VARCHAR(64) NOT NULL,
      student_id VARCHAR(64) NOT NULL,
      sent_at    TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (exam_id, student_id),
      INDEX idx_exam_invitations_student (student_id)
    ) ENGINE=InnoDB");

    if ($fresh) {
        // Anyone already assigned when this table first appears has, by assumption, already been sent
        // their link. Seeding them keeps the first post-upgrade send from re-mailing candidates who
        // are already sitting a live exam — only students assigned from now on count as uninvited.
        $pdo->exec('INSERT IGNORE INTO exam_invitations (exam_id, student_id)
                    SELECT exam_id, student_id FROM exam_assignments');
    }
}

// Per-exam, per-kind overrides for the invitation / reminder email an admin composes in the Mail
// Composer. Kept in its own table rather than on `exams` so saving a template never has to run the
// full sp_upsert_exam path (which rewrites questions, sections and assignments). Was exams.php.
function ensure_exam_mail_template_schema(PDO $pdo): void {
    $pdo->exec("CREATE TABLE IF NOT EXISTS exam_mail_templates (
      exam_id    VARCHAR(64) NOT NULL,
      kind       ENUM('INVITE','REMINDER') NOT NULL,
      subject    VARCHAR(255) NOT NULL DEFAULT '',
      message    TEXT NULL,
      options_json JSON NULL,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (exam_id, kind),
      CONSTRAINT fk_exam_mail_templates_exam
        FOREIGN KEY (exam_id) REFERENCES exams(id)
        ON DELETE CASCADE
    ) ENGINE=InnoDB");
    // Per-exam email design (header title, button text, accent colour, block switches, closing note)
    // from the exam editor's Emails section. NULL = the built-in design.
    db_add_column_if_missing($pdo, 'exam_mail_templates', 'options_json', 'JSON NULL AFTER message');
}

/** Everything exams.php used to run at the top of every request. */
function ensure_exams_endpoint_schema(PDO $pdo): void {
    if (!function_exists('ensure_exam_notification_schedule_schema')) {
        require_once __DIR__ . '/notify_schedules.php';
    }
    ensure_exam_batch_assignment_schema($pdo);
    ensure_exam_invitation_schema($pdo);
    ensure_exam_mail_template_schema($pdo);
    // Automatic notifications set in the exam editor (fired by scripts/notify_worker.php).
    ensure_exam_notification_schedule_schema($pdo);
    // Per-exam PROCTORED / UNPROCTORED mode plus the "show alerts" and "end on limit" switches.
    ensure_exam_proctoring_mode_columns($pdo);
    db_add_column_if_missing($pdo, 'exams', 'timezone', 'VARCHAR(64) NULL AFTER end_time');
    db_add_column_if_missing($pdo, 'exams', 'proctor_timing_json', 'JSON NULL AFTER violation_limits_json');
    // Certificate issuance is on-demand only (never automatic on pass) and gated per-exam by this
    // flag, set on exam creation — see api/certificates.php's maybe_issue_certificate().
    db_add_column_if_missing($pdo, 'exams', 'certificate_enabled', 'TINYINT(1) NOT NULL DEFAULT 0');
    // Post-exam feedback form on the candidate's completion screen. Default on = what every existing
    // exam already does.
    db_add_column_if_missing($pdo, 'exams', 'feedback_enabled', 'TINYINT(1) NOT NULL DEFAULT 1');
    // On = every attempt ends at the exam's end time (a candidate who starts at 11:59 for a window
    // closing at 12:00 gets one minute). Off = each attempt runs its full duration from its own start,
    // which is what every existing exam already does. Read by sessions.php and results.php.
    db_add_column_if_missing($pdo, 'exams', 'end_at_exam_close', 'TINYINT(1) NOT NULL DEFAULT 0');
    // Optional late-entry cut-off (start time + N minutes) for a candidate's first entry. Off by default,
    // so existing exams are unchanged. Enforced by sessions.php start.
    ensure_exam_late_entry_columns($pdo);
    // Recording mode: CLIPS (evidence clips + timeline snapshots, the default for every exam) or FULL
    // (one continuous combined recording). Read by recordings.php INIT.
    ensure_exam_recording_mode_column($pdo);
    // Optional cap on the length of a descriptive (TEXT) answer. NULL = no limit, which is what every
    // existing question keeps, so adding this changes nothing until an admin sets a value.
    db_add_column_if_missing($pdo, 'questions', 'word_limit', 'INT NULL AFTER marks');
}

/**
 * Biometric enrollment columns (was enrollment.php). students.php adds the same three columns without
 * an AFTER clause; whichever runs first wins, as before.
 */
function ensure_enrollment_schema(PDO $pdo): void {
    db_add_column_if_missing($pdo, 'students', 'face_descriptor', 'TEXT NULL AFTER registration_id');
    db_add_column_if_missing($pdo, 'students', 'face_photo', 'MEDIUMTEXT NULL AFTER face_descriptor');
    db_add_column_if_missing($pdo, 'students', 'enrolled_at', 'TIMESTAMP NULL DEFAULT NULL AFTER face_photo');
}

/** Post-exam feedback table (was feedback.php). */
function ensure_feedback_schema(PDO $pdo): void {
    $pdo->exec("CREATE TABLE IF NOT EXISTS session_feedback (
      id               BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      company_id       INT NOT NULL DEFAULT 1,
      session_id       BIGINT UNSIGNED NULL,
      exam_id          VARCHAR(64) NOT NULL,
      student_id       VARCHAR(64) NOT NULL,
      batch_id         BIGINT UNSIGNED NULL,
      rating           TINYINT UNSIGNED NOT NULL,
      clarity_rating   TINYINT UNSIGNED NULL,
      platform_rating  TINYINT UNSIGNED NULL,
      comment          TEXT NULL,
      created_at       TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uk_feedback_session (session_id),
      INDEX idx_feedback_exam (company_id, exam_id, created_at),
      INDEX idx_feedback_student (company_id, student_id, created_at),
      INDEX idx_feedback_batch (company_id, batch_id, created_at)
    ) ENGINE=InnoDB");
}

/** Same definition as database/schema.sql (was link.php). */
function link_ensure_rate_table(PDO $pdo): void {
    $pdo->exec("CREATE TABLE IF NOT EXISTS rate_limits (
      id               BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      action           VARCHAR(64) NOT NULL,
      identifier       VARCHAR(255) NOT NULL,
      attempts         INT NOT NULL DEFAULT 1,
      first_attempt_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      last_attempt_at  TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      UNIQUE KEY uq_rate_limits_action_identifier (action, identifier),
      KEY idx_rate_limits_expire (action, last_attempt_at)
    ) ENGINE=InnoDB");
}

/** batches table + legacy students.batch_id (was students.php, which used information_schema helpers). */
function ensure_student_batch_schema(PDO $pdo): void {
    $pdo->exec("CREATE TABLE IF NOT EXISTS batches (
      id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      company_id  INT NOT NULL DEFAULT 1,
      name        VARCHAR(255) NOT NULL,
      description TEXT NULL,
      created_at  TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uq_batches_company_name (company_id, name)
    ) ENGINE=InnoDB");

    if (!pg_db_column_exists_fresh($pdo, 'students', 'batch_id')) {
        $pdo->exec("ALTER TABLE students ADD COLUMN batch_id BIGINT UNSIGNED NULL");
    }

    if (!pg_db_index_exists($pdo, 'students', 'idx_students_company_batch')) {
        $pdo->exec("ALTER TABLE students ADD INDEX idx_students_company_batch (company_id, batch_id)");
    }
}

// Biometric enrollment columns (shared with enrollment.php). Idempotent. Was students.php.
function ensure_student_enrollment_schema(PDO $pdo): void {
    if (!pg_db_column_exists_fresh($pdo, 'students', 'face_descriptor')) {
        $pdo->exec("ALTER TABLE students ADD COLUMN face_descriptor TEXT NULL");
    }
    if (!pg_db_column_exists_fresh($pdo, 'students', 'face_photo')) {
        $pdo->exec("ALTER TABLE students ADD COLUMN face_photo MEDIUMTEXT NULL");
    }
    if (!pg_db_column_exists_fresh($pdo, 'students', 'enrolled_at')) {
        $pdo->exec("ALTER TABLE students ADD COLUMN enrolled_at TIMESTAMP NULL DEFAULT NULL");
    }
}

/** Certificate issuance queue (was api/certificates.php, which sessions.php includes). */
function ensure_certificates_schema(PDO $pdo): void {
    $pdo->exec("CREATE TABLE IF NOT EXISTS certificate_issuances (
        id                      BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        company_id              INT NOT NULL,
        session_id              BIGINT UNSIGNED NOT NULL,
        student_id              VARCHAR(64) NOT NULL,
        exam_id                 VARCHAR(64) NOT NULL,
        verification_id         VARCHAR(64) NOT NULL,
        external_certificate_id VARCHAR(128) NULL,
        verification_url        VARCHAR(512) NULL,
        status                  ENUM('PENDING','ISSUED','FAILED','DEAD') NOT NULL DEFAULT 'PENDING',
        attempts                INT NOT NULL DEFAULT 0,
        error                   TEXT NULL,
        issued_at               TIMESTAMP NULL DEFAULT NULL,
        last_emailed_at         TIMESTAMP NULL DEFAULT NULL,
        email_count             INT NOT NULL DEFAULT 0,
        created_at              TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY uq_certificate_issuances_session (session_id),
        UNIQUE KEY uq_certificate_issuances_verification (verification_id),
        INDEX idx_certificate_issuances_company (company_id),
        INDEX idx_certificate_issuances_status (status)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci");

    // Migrate deployments created before 'DEAD' was added to the status enum.
    try {
        $col = $pdo->query("SHOW COLUMNS FROM certificate_issuances LIKE 'status'")->fetch();
        $type = is_array($col) ? (string)($col['Type'] ?? '') : '';
        if ($type !== '' && stripos($type, 'DEAD') === false) {
            $pdo->exec("ALTER TABLE certificate_issuances MODIFY status ENUM('PENDING','ISSUED','FAILED','DEAD') NOT NULL DEFAULT 'PENDING'");
        }
    } catch (Throwable $e) {
        // Best-effort schema migration; normal query errors still surface elsewhere.
    }
}

// ---------------------------------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------------------------------

/** What _bootstrap.php used to run on every request. */
function pg_schema_core(PDO $pdo, array $env): void {
    ensure_audit_role_enum($pdo);
    ensure_question_type_schema($pdo);
    ensure_marks_decimal_schema($pdo);
    ensure_company_directory_schema($pdo);
    ensure_platform_user_schema($pdo, $env);
    ensure_student_company_scoped_uniqueness($pdo);
}

/**
 * Ordered steps; each is callable(PDO, array $env): void and must be idempotent. See the header of
 * this file for how to add one.
 */
function pg_schema_registry(): array {
    return [
        'core' => 'pg_schema_core',
        'students' => static function (PDO $pdo): void {
            ensure_student_batch_schema($pdo);
            ensure_student_batches_schema($pdo);
            ensure_whatsapp_schema($pdo);
            ensure_student_enrollment_schema($pdo);
        },
        'sessions' => static function (PDO $pdo): void {
            ensure_session_security_schema($pdo);   // includes exam_access_requests (access_requests.php)
            ensure_location_violation_support($pdo);
            db_add_column_if_missing($pdo, 'exam_sessions', 'termination_reason', 'VARCHAR(255) NULL AFTER passed');
        },
        'violations' => static function (PDO $pdo): void {
            ensure_violation_enum($pdo);
            ensure_violation_metadata_schema($pdo);
            ensure_violation_snapshot_path_column($pdo);
        },
        'live' => static function (PDO $pdo): void {
            ensure_live_schema_full($pdo);
        },
        'exams' => 'ensure_exams_endpoint_schema',
        'enrollment' => 'ensure_enrollment_schema',
        'feedback' => 'ensure_feedback_schema',
        'certificates' => 'ensure_certificates_schema',
        'link' => static function (PDO $pdo): void {
            link_ensure_rate_table($pdo);
            ensure_exam_short_link_schema($pdo);
        },
        'recordings' => static function (PDO $pdo): void {
            require_once __DIR__ . '/_recording_schema.php';
            if (ensure_recording_schema($pdo)) {
                ensure_recheck_schema($pdo);
                ensure_evidence_schema($pdo);
            }
        },
    ];
}

/**
 * Indexes the hot queries need. Added by scripts/migrate.php only (never from a web request): online
 * (ALGORITHM=INPLACE, LOCK=NONE) and skipped when an index with the same name, or one whose leading
 * columns already match, exists.
 */
function pg_schema_indexes(): array {
    return [
        // Security feed / dashboards: newest violations of a company.
        ['violation_logs', 'idx_vl_company_occurred', ['company_id', 'occurred_at']],
        // Monitoring "active + last 24 h" and per-company session lists.
        ['exam_sessions', 'idx_es_company_start', ['company_id', 'start_time']],
        // Start / save_progress / complete: latest attempt of (company, exam, student).
        ['exam_sessions', 'idx_es_company_exam_student_start', ['company_id', 'exam_id', 'student_id', 'start_time']],
        // Reconnect counts, block / renew checks, Monitoring IP / device flags.
        ['exam_access_logs', 'idx_eal_exam_student_action', ['exam_id', 'student_id', 'action', 'status', 'created_at']],
    ];
}

/** Run one step; returns null on success or the error message. */
function pg_schema_run_step(PDO $pdo, string $name, array $env = []): ?string {
    $steps = pg_schema_registry();
    if (!isset($steps[$name])) {
        return "unknown step {$name}";
    }
    try {
        ($steps[$name])($pdo, $env);
        return null;
    } catch (Throwable $e) {
        return get_class($e) . ': ' . $e->getMessage();
    }
}

/** Run every step in order. Returns [stepName => error] for the steps that threw. */
function pg_schema_run_all(PDO $pdo, array $env, ?callable $log = null): array {
    $failed = [];
    foreach (array_keys(pg_schema_registry()) as $name) {
        $t = microtime(true);
        $err = pg_schema_run_step($pdo, $name, $env);
        if ($err !== null) {
            $failed[$name] = $err;
        }
        if ($log) {
            $log(sprintf('step %-12s %s (%.0f ms)', $name, $err === null ? 'ok' : 'FAILED: ' . $err, (microtime(true) - $t) * 1000));
        }
    }
    return $failed;
}

/** Add the indexes of pg_schema_indexes() that are missing. Returns [indexName => error]. */
function pg_schema_ensure_indexes(PDO $pdo, ?callable $log = null): array {
    $failed = [];
    foreach (pg_schema_indexes() as [$table, $name, $columns]) {
        try {
            if (!db_table_exists($pdo, $table)) {
                $log && $log("index {$name}: table {$table} missing, skipped");
                continue;
            }
            $stmt = $pdo->prepare('SELECT INDEX_NAME, SEQ_IN_INDEX, COLUMN_NAME FROM information_schema.STATISTICS
                                    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY INDEX_NAME, SEQ_IN_INDEX');
            $stmt->execute([$table]);
            $byIndex = [];
            foreach ($stmt->fetchAll() as $r) {
                $byIndex[(string)$r['INDEX_NAME']][] = strtolower((string)$r['COLUMN_NAME']);
            }
            $stmt->closeCursor();
            $want = array_map('strtolower', $columns);
            $covered = isset($byIndex[$name]);
            foreach ($byIndex as $cols) {
                if (array_slice($cols, 0, count($want)) === $want) {
                    $covered = true;
                }
            }
            if ($covered) {
                $log && $log("index {$name}: present");
                continue;
            }
            $t = microtime(true);
            $colSql = implode(', ', array_map(static fn($c) => "`{$c}`", $columns));
            $pdo->exec("ALTER TABLE `{$table}` ADD INDEX `{$name}` ({$colSql}), ALGORITHM=INPLACE, LOCK=NONE");
            $log && $log(sprintf('index %s: created on %s(%s) in %.1f s', $name, $table, implode(',', $columns), microtime(true) - $t));
        } catch (Throwable $e) {
            $failed[$name] = $e->getMessage();
            $log && $log("index {$name}: FAILED: " . $e->getMessage());
        }
    }
    return $failed;
}

/** Column snapshot + marker. Returns false when either file could not be written. */
function pg_schema_write_marker(PDO $pdo, array $failedSteps = []): bool {
    $fingerprint = pg_schema_fingerprint();
    $tables = [];
    $stmt = $pdo->query('SELECT TABLE_NAME, COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_NAME, ORDINAL_POSITION');
    foreach ($stmt->fetchAll() as $r) {
        $tables[(string)$r['TABLE_NAME']][] = (string)$r['COLUMN_NAME'];
    }
    $stmt->closeCursor();
    $okColumns = pg_schema_write_file(pg_schema_columns_path(), (string)json_encode([
        'fingerprint' => $fingerprint,
        'writtenAt' => gmdate('c'),
        'tables' => $tables,
    ]));
    $okMarker = $okColumns && pg_schema_write_file(pg_schema_marker_path(), $fingerprint . "\n"
        . 'written ' . gmdate('c') . ' by ' . (PHP_SAPI === 'cli' ? 'migrate.php' : 'web request')
        . (count($failedSteps) > 0 ? "\nfailed steps: " . implode(', ', array_keys($failedSteps)) : '') . "\n");
    if ($okMarker) {
        $state = &pg_schema_state();
        $state['current'] = true;
        $state['columns'] = null;
    }
    return $okMarker;
}

/**
 * Called by _bootstrap.php on every request. Costs nothing when the marker is current. Otherwise one
 * request per database migrates under a MySQL named lock while the others wait for it.
 */
function pg_schema_ensure_current(PDO $pdo, array $env): void {
    if (pg_schema_is_current() || !pg_schema_gate_enabled()) {
        return;
    }
    $got = false;
    try {
        $got = (int)$pdo->query("SELECT GET_LOCK(CONCAT('pg_schema_migrate:', DATABASE()), 20)")->fetchColumn() === 1;
    } catch (Throwable $e) {
        $got = false;
    }
    if (!$got) {
        error_log('[proctor-schema] could not take the migration lock; running schema checks ungated for this request');
        return; // caller falls back to the ungated checks
    }
    try {
        if (pg_schema_is_current(true)) {
            return; // another request migrated while we waited
        }
        $failed = pg_schema_run_all($pdo, $env);
        foreach ($failed as $step => $err) {
            error_log("[proctor-schema] step {$step} failed: {$err}");
        }
        // Written even when a step failed (and logged): otherwise every request would re-run the whole
        // registry under the lock. Each step is best-effort, as the per-request checks always were;
        // scripts/migrate.php reports failures and exits non-zero.
        $written = false;
        try {
            $written = pg_schema_write_marker($pdo, $failed);
        } catch (Throwable $e) {
            error_log('[proctor-schema] marker write failed: ' . $e->getMessage());
        }
        if (!$written) {
            error_log('[proctor-schema] could not write ' . pg_schema_marker_path() . ' — check that storage/ is writable by PHP-FPM');
            $state = &pg_schema_state();
            $state['current'] = true; // this request has just run everything
        }
    } catch (Throwable $e) {
        error_log('[proctor-schema] migration failed: ' . $e->getMessage());
    } finally {
        try {
            $pdo->query("SELECT RELEASE_LOCK(CONCAT('pg_schema_migrate:', DATABASE()))")->closeCursor();
        } catch (Throwable $e) {
            // The lock is released when the connection closes anyway.
        }
    }
}
