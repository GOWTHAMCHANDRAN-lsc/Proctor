<?php
// Recording / recheck / evidence-clip schema helpers. Used by api/recordings.php and by the schema
// registry in api/_schema.php ('recordings' step), so scripts/migrate.php creates these tables at deploy
// time instead of the first recordings request during an exam.

function recording_table_exists(PDO $pdo, string $tableName): bool {
    $stmt = $pdo->prepare("SELECT 1
                           FROM information_schema.TABLES
                           WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?
                           LIMIT 1");
    $stmt->execute([$tableName]);
    $exists = (bool)$stmt->fetchColumn();
    $stmt->closeCursor();
    return $exists;
}

function ensure_recording_schema(PDO $pdo): bool {
    $sessionsExists = recording_table_exists($pdo, 'recording_sessions');
    $streamsExists = recording_table_exists($pdo, 'recording_streams');
    if ($sessionsExists && $streamsExists) {
        return true;
    }

    try {
        if (!$sessionsExists) {
            $pdo->exec("CREATE TABLE IF NOT EXISTS recording_sessions (
      id           BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      company_id   INT NOT NULL DEFAULT 1,
      exam_id      VARCHAR(64) NOT NULL,
      student_id   VARCHAR(64) NOT NULL,
      session_id   BIGINT UNSIGNED NULL,
      status       ENUM('INIT','RECORDING','COMPLETED','FAILED') NOT NULL DEFAULT 'INIT',
      started_at   TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      ended_at     TIMESTAMP NULL DEFAULT NULL,
      duration_sec INT NULL,
      created_at   TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at   TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_recording_session_lookup (company_id, exam_id, student_id, started_at),
      INDEX idx_recording_session_status (status)
    ) ENGINE=InnoDB");
        }

        if (!$streamsExists) {
            $pdo->exec("CREATE TABLE IF NOT EXISTS recording_streams (
      id                   BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      recording_session_id BIGINT UNSIGNED NOT NULL,
      stream_type          ENUM('camera','screen','combined') NOT NULL,
      mime_type            VARCHAR(128) NULL,
      file_path            VARCHAR(1024) NOT NULL,
      size_bytes           BIGINT UNSIGNED NOT NULL DEFAULT 0,
      chunk_count          INT NOT NULL DEFAULT 0,
      created_at           TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at           TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uk_recording_stream_unique (recording_session_id, stream_type),
      INDEX idx_recording_stream_type (stream_type),
      CONSTRAINT fk_recording_stream_session
        FOREIGN KEY (recording_session_id) REFERENCES recording_sessions(id)
        ON DELETE CASCADE
    ) ENGINE=InnoDB");
        }
    } catch (Throwable $e) {
        // Fall through to existence re-check. This avoids hard-failing when
        // DB user has no CREATE permission but tables are already provisioned.
    }

    $sessionsExists = recording_table_exists($pdo, 'recording_sessions');
    $streamsExists = recording_table_exists($pdo, 'recording_streams');
    return $sessionsExists && $streamsExists;
}

/** Tracks the on-demand "recheck this recording against the live AI detector" jobs kicked off
 *  from the admin Recordings panel. One row per recording; a fresh recheck overwrites it in place
 *  (see the ON DUPLICATE KEY UPDATE on RECHECK below) rather than accumulating history. */
function ensure_recheck_schema(PDO $pdo): void {
    $pdo->exec("CREATE TABLE IF NOT EXISTS recording_rechecks (
        recording_id BIGINT UNSIGNED NOT NULL PRIMARY KEY,
        company_id   INT NOT NULL,
        session_id   BIGINT UNSIGNED NULL,
        status       ENUM('PENDING','RUNNING','DONE','FAILED') NOT NULL DEFAULT 'PENDING',
        found_count  INT NULL,
        error        TEXT NULL,
        started_at   TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        finished_at  TIMESTAMP NULL DEFAULT NULL,
        INDEX idx_recording_rechecks_company (company_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci");
}

/** recording_sessions.capture_mode / capture_note + the three evidence tables. Best-effort. */
function ensure_evidence_schema(PDO $pdo): bool {
    static $ready = null;
    if ($ready !== null) return $ready;
    $tablesReady = static fn(): bool => db_table_exists($pdo, 'evidence_clips')
        && db_table_exists($pdo, 'evidence_clip_incidents')
        && db_table_exists($pdo, 'evidence_snapshots');
    // Fast path (every request after the first migration): two cached SHOW COLUMNS + three SHOW TABLES.
    if (db_column_exists($pdo, 'recording_sessions', 'capture_note') && $tablesReady()
        && db_column_exists($pdo, 'evidence_clips', 'client_key')) {
        $ready = true;
        return true;
    }
    db_add_column_if_missing($pdo, 'recording_sessions', 'capture_mode', "VARCHAR(16) NOT NULL DEFAULT 'FULL'");
    db_add_column_if_missing($pdo, 'recording_sessions', 'capture_note', 'VARCHAR(255) NULL');
    try {
        $pdo->exec("CREATE TABLE IF NOT EXISTS evidence_clips (
            id                  BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
            company_id          INT NOT NULL,
            recording_id        BIGINT UNSIGNED NOT NULL,
            session_id          BIGINT UNSIGNED NULL,
            exam_id             VARCHAR(64) NOT NULL,
            student_id          VARCHAR(64) NOT NULL,
            client_key          VARCHAR(64) NULL,
            incident_id         VARCHAR(80) NULL,
            violation_id        BIGINT UNSIGNED NULL,
            violation_type      VARCHAR(32) NULL,
            counts_toward_limit TINYINT(1) NOT NULL DEFAULT 0,
            event_at            DATETIME(3) NULL,
            started_at          DATETIME(3) NULL,
            ended_at            DATETIME(3) NULL,
            mime_type           VARCHAR(128) NULL,
            dir_path            VARCHAR(1024) NOT NULL,
            parts_json          TEXT NOT NULL,
            size_bytes          BIGINT UNSIGNED NOT NULL DEFAULT 0,
            created_at          TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            UNIQUE KEY uk_evidence_clip_key (recording_id, client_key),
            INDEX idx_evidence_clips_recording (recording_id),
            INDEX idx_evidence_clips_session (company_id, session_id),
            INDEX idx_evidence_clips_student (company_id, exam_id, student_id),
            INDEX idx_evidence_clips_created (created_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci");
        $pdo->exec("CREATE TABLE IF NOT EXISTS evidence_clip_incidents (
            clip_id     BIGINT UNSIGNED NOT NULL,
            company_id  INT NOT NULL,
            incident_id VARCHAR(80) NOT NULL,
            PRIMARY KEY (clip_id, incident_id),
            INDEX idx_evidence_clip_incident (company_id, incident_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci");
        $pdo->exec("CREATE TABLE IF NOT EXISTS evidence_snapshots (
            id           BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
            company_id   INT NOT NULL,
            recording_id BIGINT UNSIGNED NOT NULL,
            session_id   BIGINT UNSIGNED NULL,
            exam_id      VARCHAR(64) NOT NULL,
            student_id   VARCHAR(64) NOT NULL,
            captured_at  DATETIME(3) NOT NULL,
            file_path    VARCHAR(1024) NOT NULL,
            size_bytes   INT UNSIGNED NOT NULL DEFAULT 0,
            created_at   TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_evidence_snapshots_recording (recording_id, captured_at),
            INDEX idx_evidence_snapshots_created (created_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci");
    } catch (Throwable $e) {
        // No CREATE permission: fall through to the existence check.
    }
    // evidence_clips created by an earlier build (before per-part uploads) lacks client_key.
    if (db_table_exists($pdo, 'evidence_clips') && !db_column_exists($pdo, 'evidence_clips', 'client_key')) {
        try {
            $pdo->exec('ALTER TABLE evidence_clips ADD COLUMN client_key VARCHAR(64) NULL AFTER student_id, ADD UNIQUE KEY uk_evidence_clip_key (recording_id, client_key)');
        } catch (Throwable $e) {
            // best-effort
        }
    }
    $ready = $tablesReady();
    return $ready;
}
