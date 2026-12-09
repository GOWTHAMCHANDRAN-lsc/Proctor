<?php
declare(strict_types=1);

header('Content-Type: application/json');

/**
 * CORS: only reflect an Origin that is on the allow-list, instead of the previous wildcard `*`
 * which let any website script the API. The list comes from CORS_ALLOWED_ORIGINS in .env
 * (comma-separated); if unset it falls back to the app's own production origin. Read directly from
 * the .env file here because the full env loader runs later in this bootstrap. Same-origin calls
 * (the app itself) are unaffected — browsers don't apply CORS to them.
 */
(function () {
    $allowed = [];
    $envFile = __DIR__ . '/../.env';
    if (is_readable($envFile)) {
        foreach (file($envFile, FILE_IGNORE_NEW_LINES | FILE_SKIP_EMPTY_LINES) as $line) {
            if (strncmp($line, 'CORS_ALLOWED_ORIGINS=', 21) === 0) {
                $raw = trim(substr($line, 21), " \t\"'");
                $allowed = array_values(array_filter(array_map('trim', explode(',', $raw))));
                break;
            }
        }
    }
    if (empty($allowed)) {
        $allowed = ['https://proctor.lsc-crm.in'];
    }
    $origin = $_SERVER['HTTP_ORIGIN'] ?? '';
    header('Vary: Origin');
    if ($origin !== '' && in_array($origin, $allowed, true)) {
        header('Access-Control-Allow-Origin: ' . $origin);
    } else {
        // Non-allowed / no Origin: pin to the primary allowed origin so cross-site scripts get blocked.
        header('Access-Control-Allow-Origin: ' . $allowed[0]);
    }
})();
header('Access-Control-Allow-Headers: Content-Type, X-Company-Id, X-User-Role, X-Actor-Id, X-Auth-Token, X-Exam-Token, Authorization');
header('Access-Control-Allow-Methods: GET, POST, PUT, DELETE, OPTIONS');
header('Access-Control-Max-Age: 600');

// Baseline hardening headers.
header('X-Content-Type-Options: nosniff');
header('X-Frame-Options: DENY');
header('Referrer-Policy: strict-origin-when-cross-origin');

ini_set('display_errors', '0');
ini_set('display_startup_errors', '0');
error_reporting(E_ALL);

if ($_SERVER['REQUEST_METHOD'] === 'OPTIONS') {
    http_response_code(204);
    exit;
}

const ENV_PATHS = [
    __DIR__ . '/../.env',
];

// Backwards compatibility: some scripts referenced a single ENV_PATH constant.
// Point it at the primary entry in ENV_PATHS so those scripts keep working.
if (!defined('ENV_PATH')) {
    define('ENV_PATH', ENV_PATHS[0] ?? (__DIR__ . '/../.env'));
}

function load_env_file(string $path): array {
    if (!is_readable($path)) {
        return [];
    }
    $lines = file($path, FILE_IGNORE_NEW_LINES | FILE_SKIP_EMPTY_LINES);
    $env = [];
    foreach ($lines as $line) {
        $line = trim($line);
        if ($line === '' || ($line[0] ?? '') === '#') {
            continue;
        }
        $parts = explode('=', $line, 2);
        if (count($parts) !== 2) {
            continue;
        }
        $key = trim($parts[0]);
        $value = trim($parts[1]);
        if ($value !== '' && $value[0] === '"' && substr($value, -1) === '"') {
            $value = substr($value, 1, -1);
        }
        $env[$key] = $value;
    }
    return $env;
}

function load_env_files(array $paths): array {
    $env = [];
    foreach ($paths as $path) {
        if (!is_readable($path)) {
            continue;
        }
        $env = array_merge($env, load_env_file($path));
    }
    return $env;
}

function json_input(): array {
    $raw = file_get_contents('php://input');
    if ($raw === false || trim($raw) === '') {
        return [];
    }
    $data = json_decode($raw, true);
    if (json_last_error() !== JSON_ERROR_NONE) {
        json_response(['error' => 'Invalid JSON payload.'], 400);
    }
    return is_array($data) ? $data : [];
}

function json_response(array $data, int $status = 200): void {
    http_response_code($status);
    $json = json_encode($data, JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE);
    if ($json === false) {
        $json = json_encode(['error' => 'Response encoding failed.'], JSON_UNESCAPED_UNICODE);
    }
    echo $json;
    exit;
}

/**
 * Send the JSON response now and, unlike json_response(), let the caller keep running afterward —
 * for slow best-effort work (an external API call, an email send) that must not make the client wait
 * on it. Under PHP-FPM, fastcgi_finish_request() flushes the response and closes the client
 * connection immediately while this worker process keeps executing; on SAPIs without it (e.g. the
 * CLI built-in server) this just flushes output buffers, so behavior only ever improves, never
 * regresses to something worse than a plain synchronous response.
 */
function respond_then_continue(array $data, int $status = 200): void {
    http_response_code($status);
    $json = json_encode($data, JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE);
    echo $json !== false ? $json : json_encode(['error' => 'Response encoding failed.'], JSON_UNESCAPED_UNICODE);
    if (function_exists('fastcgi_finish_request')) {
        fastcgi_finish_request();
        return;
    }
    if (function_exists('ob_get_level')) {
        while (ob_get_level() > 0) {
            ob_end_flush();
        }
    }
    flush();
}

/** Read a value from the loaded .env (populated at the end of this bootstrap). */
function pg_env(string $key, $default = null) {
    return $GLOBALS['__pg_env'][$key] ?? $default;
}

function base64url_encode(string $bin): string {
    return rtrim(strtr(base64_encode($bin), '+/', '-_'), '=');
}
function base64url_decode(string $s): string {
    return (string)base64_decode(strtr($s, '-_', '+/'));
}

/**
 * Mint a signed session token: base64url(json claims) . base64url(HMAC-SHA256). The server issues
 * this ONLY after verifying credentials (local password or the external auth service), so a caller
 * cannot forge a role/company the way the old X-User-Role / X-Company-Id headers allowed.
 */
function mint_session_token(array $claims, int $ttlSeconds = 43200): string {
    $secret = (string)pg_env('SESSION_SECRET', '');
    $claims['iat'] = time();
    $claims['exp'] = time() + $ttlSeconds;
    $payload = base64url_encode((string)json_encode($claims));
    $sig = base64url_encode(hash_hmac('sha256', $payload, $secret, true));
    return $payload . '.' . $sig;
}

/** Verify a session token; returns the claims array or null (bad signature / expired / malformed). */
function verify_session_token(string $token): ?array {
    $secret = (string)pg_env('SESSION_SECRET', '');
    if ($secret === '' || strpos($token, '.') === false) {
        return null;
    }
    [$payload, $sig] = explode('.', $token, 2);
    if ($payload === '' || $sig === '') {
        return null;
    }
    $expected = base64url_encode(hash_hmac('sha256', $payload, $secret, true));
    if (!hash_equals($expected, $sig)) {
        return null;
    }
    $claims = json_decode(base64url_decode($payload), true);
    if (!is_array($claims) || (int)($claims['exp'] ?? 0) < time()) {
        return null;
    }
    return $claims;
}

/** Verified claims for the current request (from X-Auth-Token), parsed once and cached. */
function current_session_claims(): ?array {
    static $cached = false;
    static $claims = null;
    if ($cached) {
        return $claims;
    }
    $cached = true;
    $token = trim((string)($_SERVER['HTTP_X_AUTH_TOKEN'] ?? ''));
    if ($token === '' && !empty($_SERVER['HTTP_AUTHORIZATION'])) {
        if (preg_match('/^Bearer\s+(.+)$/i', (string)$_SERVER['HTTP_AUTHORIZATION'], $m)) {
            $token = trim($m[1]);
        }
    }
    $claims = $token !== '' ? verify_session_token($token) : null;

    // Revocation: a token is self-contained and lives 12h, so without this check disabling,
    // deleting, re-roling or moving a staff user to another company did NOT take effect until the
    // token expired — a disabled proctor kept full access to live walls / recordings for hours.
    // Re-check the directory row (one PK lookup, staff requests only). Fails OPEN on a DB error so
    // a transient glitch can't log every admin out.
    if ($claims !== null && isset($claims['uid']) && (int)$claims['uid'] > 0) {
        $pdo = $GLOBALS['pdo'] ?? null;
        if ($pdo instanceof PDO) {
            try {
                $st = $pdo->prepare('SELECT role, status, company_id FROM platform_users WHERE id = ? LIMIT 1');
                $st->execute([(int)$claims['uid']]);
                $row = $st->fetch();
                $st->closeCursor();
                $tokenRole = strtoupper(trim((string)($claims['role'] ?? '')));
                if (!$row
                    || strtoupper((string)$row['status']) === 'DISABLED'
                    || strtoupper((string)$row['role']) !== $tokenRole
                    || ($tokenRole !== 'SUPER_ADMIN' && (int)($row['company_id'] ?? 0) !== (int)($claims['cid'] ?? 0))
                ) {
                    $claims = null;
                }
            } catch (Throwable $e) {
                // Fail open — keep the verified claims.
            }
        }
    }
    return $claims;
}

/** True once token enforcement is switched on (forged headers no longer grant privilege). */
function auth_enforced(): bool {
    return (string)pg_env('AUTH_ENFORCE_TOKEN', '0') === '1';
}

/**
 * Exam-access tokens (the ?token=... links emailed to candidates) carry {eid, sid, cid}. They used
 * to be UNSIGNED base64(json), so a candidate could decode their own link, change `sid` to another
 * student (impersonation) or `eid` to an exam they weren't assigned, re-encode, and start it — the
 * server trusted whatever studentId/examId arrived. These helpers add an HMAC signature over the
 * canonical (eid|sid|cid) so a tampered token no longer verifies.
 *
 * The token stays a single base64url(json) blob (the `sig` lives INSIDE the json) so the URL format
 * and the browser-side decoder are unchanged; only start-of-exam now demands a valid signature.
 */
function exam_token_signature(string $eid, string $sid, int $cid): string {
    $secret = (string)pg_env('SESSION_SECRET', '');
    if ($secret === '') return '';
    return base64url_encode(hash_hmac('sha256', $eid . '|' . $sid . '|' . $cid, $secret, true));
}

/** Mint a signed exam-access token: base64url(json{eid,sid,cid,sig}). Deterministic per (eid,sid,cid). */
function mint_exam_access_token(string $eid, string $sid, int $cid): string {
    $claims = ['eid' => $eid, 'sid' => $sid, 'cid' => $cid, 'sig' => exam_token_signature($eid, $sid, $cid)];
    return base64url_encode((string)json_encode($claims));
}

/**
 * Verify that a decoded exam-token payload's signature matches its (eid,sid,cid). Returns true only
 * for a correctly signed token. An unsigned/legacy token (no `sig`) returns false — callers decide
 * whether to reject (enforced) or allow (grace period) based on exam_token_enforced().
 */
function exam_token_valid(array $payload): bool {
    $eid = (string)($payload['eid'] ?? '');
    $sid = (string)($payload['sid'] ?? '');
    $cid = (int)($payload['cid'] ?? 0);
    $sig = (string)($payload['sig'] ?? '');
    if ($eid === '' || $sid === '' || $cid <= 0 || $sig === '') return false;
    $expected = exam_token_signature($eid, $sid, $cid);
    return $expected !== '' && hash_equals($expected, $sig);
}

/**
 * When on, exam start REQUIRES a validly signed access token — unsigned/tampered links are rejected.
 * Defaults OFF so links already emailed keep working; flip EXAM_ENFORCE_TOKEN=1 in .env once fresh
 * signed links have been re-sent (mirrors the AUTH_ENFORCE_TOKEN rollout).
 */
function exam_token_enforced(): bool {
    return (string)pg_env('EXAM_ENFORCE_TOKEN', '0') === '1';
}

/**
 * Candidate write endpoints (session submit/autosave/terminate, violations, recordings, live wall,
 * feedback): unless the caller is signed-in staff, the request must carry the candidate's OWN signed
 * exam token (X-Exam-Token, sent on every student request by services/api.ts) for exactly this
 * exam, student and company. Without it, anyone who learned a classmate's student id could end,
 * zero or overwrite their attempt.
 */
function require_candidate_or_staff(string $examId, string $studentId, int $companyId): void {
    if (current_session_claims() !== null) {
        return; // verified staff session token
    }
    $claims = current_exam_token_claims();
    if ($claims === null
        || (string)($claims['eid'] ?? '') !== $examId
        || (string)($claims['sid'] ?? '') !== $studentId
        || (int)($claims['cid'] ?? 0) !== $companyId) {
        json_response([
            'error' => 'INVALID_ACCESS_TOKEN',
            'message' => 'This request does not match your exam link. Please reopen the link from your invitation.',
        ], 403);
    }
}

/**
 * Signs a staff-only-generated media URL (recording playback file / live proctor frame) so it can be
 * fetched via a plain <video>/<img> src — the browser sends no custom headers on those requests, so
 * require_staff() can't gate them directly. Instead, the URL is only ever minted by an already
 * staff-authenticated list/wall request, with this signature baked in; the raw file/frame endpoint
 * verifies it instead of trusting a bare companyId + guessable sequential id.
 */
function media_url_signature(string $scope, int $companyId, int $id, string $extra = ''): string {
    $secret = (string)pg_env('SESSION_SECRET', '');
    if ($secret === '') return '';
    return base64url_encode(hash_hmac('sha256', "{$scope}|{$companyId}|{$id}|{$extra}", $secret, true));
}

function media_url_signature_valid(string $scope, int $companyId, int $id, string $extra, string $sig): bool {
    if ($sig === '') return false;
    $expected = media_url_signature($scope, $companyId, $id, $extra);
    return $expected !== '' && hash_equals($expected, $sig);
}

/**
 * Read an exam-access token from the X-Exam-Token header (sent by the student frontend when it
 * has no staff session token). Returns the decoded claims array {eid, sid, cid, sig} if the token
 * is present AND passes HMAC verification, otherwise null.
 */
function current_exam_token_claims(): ?array {
    static $cached = false;
    static $claims = null;
    if ($cached) {
        return $claims;
    }
    $cached = true;
    $raw = trim((string)($_SERVER['HTTP_X_EXAM_TOKEN'] ?? ''));
    if ($raw === '') {
        return null;
    }
    $decoded = json_decode(base64url_decode($raw), true);
    if (!is_array($decoded)) {
        return null;
    }
    if (!exam_token_valid($decoded)) {
        return null;
    }
    $claims = $decoded;
    return $claims;
}

function get_company_id(?array $payload = null): ?int {
    $header = $_SERVER['HTTP_X_COMPANY_ID'] ?? '';
    $headerId  = (is_string($header) && trim($header) !== '') ? (int)$header : null;
    $getId     = isset($_GET['companyId']) ? (int)$_GET['companyId'] : null;
    $payloadId = (is_array($payload) && isset($payload['companyId'])) ? (int)$payload['companyId'] : null;

    // With a verified token, a regular staff user is pinned to the company in the token — query /
    // payload / header can never widen their scope. A SUPER_ADMIN may still pick any company per
    // request (the dropdown), so we honour the explicit choice for them.
    $claims = current_session_claims();
    if ($claims !== null) {
        $role = strtoupper((string)($claims['role'] ?? 'STUDENT'));
        if ($role === 'SUPER_ADMIN') {
            return $getId ?? $payloadId ?? $headerId ?? (isset($claims['cid']) ? (int)$claims['cid'] : null);
        }
        return isset($claims['cid']) && (int)$claims['cid'] > 0 ? (int)$claims['cid'] : null;
    }

    // No token: legacy behaviour (students, and staff during the pre-enforcement rollout window).
    if (get_actor_role($payload) === 'SUPER_ADMIN') {
        return $getId ?? $payloadId ?? $headerId;
    }
    return $headerId ?? $getId ?? $payloadId;
}

function require_company_id(?array $payload = null): int {
    $companyId = get_company_id($payload);
    if ($companyId === null || $companyId <= 0) {
        json_response(['error' => 'companyId is required.'], 400);
    }
    return $companyId;
}

function get_actor_role(?array $payload = null): string {
    $allowed = ['ADMIN', 'SUPER_ADMIN', 'PROCTOR', 'VIEWER', 'STUDENT', 'SYSTEM'];

    // A verified session token is the authoritative source of the caller's role.
    $claims = current_session_claims();
    if ($claims !== null) {
        $role = strtoupper(trim((string)($claims['role'] ?? 'STUDENT')));
        return in_array($role, $allowed, true) ? $role : 'STUDENT';
    }

    // No valid token. Once enforcement is on, a forged X-User-Role header grants nothing — the caller
    // is treated as an unprivileged STUDENT. During the rollout window we still honour the header so
    // the already-deployed frontend keeps working until it starts sending tokens.
    if (auth_enforced()) {
        return 'STUDENT';
    }
    $role = $_SERVER['HTTP_X_USER_ROLE'] ?? ($payload['actorRole'] ?? 'STUDENT');
    $role = strtoupper(trim((string)$role));
    return in_array($role, $allowed, true) ? $role : 'STUDENT';
}

function role_matches_required(string $actualRole, string $requiredRole): bool {
    if ($actualRole === $requiredRole) {
        return true;
    }
    if ($actualRole === 'SUPER_ADMIN' && $requiredRole === 'ADMIN') {
        return true;
    }
    return false;
}

function get_actor_id(?array $payload = null): ?string {
    // Prefer the identity baked into the verified token so it can't be spoofed.
    $claims = current_session_claims();
    if ($claims !== null) {
        $tokEmail = trim((string)($claims['email'] ?? $claims['sub'] ?? ''));
        if ($tokEmail !== '') {
            return $tokEmail;
        }
    }
    $header = $_SERVER['HTTP_X_ACTOR_ID'] ?? null;
    if (is_string($header) && trim($header) !== '') {
        return trim($header);
    }
    if (is_array($payload) && isset($payload['actorId']) && trim((string)$payload['actorId']) !== '') {
        return trim((string)$payload['actorId']);
    }
    return null;
}

function require_role(array $roles, ?array $payload = null): string {
    $role = get_actor_role($payload);
    $normalized = array_map(static fn($r) => strtoupper((string)$r), $roles);
    foreach ($normalized as $requiredRole) {
        if (role_matches_required($role, $requiredRole)) {
            return $role;
        }
    }
    // Distinguish "not signed in" (no valid token while enforcement is on) from "signed in but wrong
    // role". The 401 tells the frontend to drop the stale session and send the user back to login.
    if (auth_enforced() && current_session_claims() === null) {
        json_response(['error' => 'Authentication required.'], 401);
    }
    json_response(['error' => 'Forbidden for this role.'], 403);
}

/**
 * Gate an endpoint to any authenticated staff member (not students). Under token enforcement this
 * requires a valid session token; a tokenless / forged-header request is treated as STUDENT and
 * rejected with 401. Use on admin-only read endpoints that previously only checked a company id.
 */
function require_staff(?array $payload = null): string {
    return require_role(['SUPER_ADMIN', 'ADMIN', 'PROCTOR', 'VIEWER'], $payload);
}

function db_column_exists(PDO $pdo, string $table, string $column): bool {
    // Once scripts/migrate.php (or the first request after a deploy) has applied the schema, the column
    // snapshot answers "exists" without a query (see api/_schema.php). Checked before the per-request
    // cache so a column added earlier in this same request is seen too.
    if (pg_schema_snapshot_has_column($table, $column)) {
        return true;
    }
    try {
        static $columnCache = [];
        $cacheKey = "{$table}.{$column}";
        if (array_key_exists($cacheKey, $columnCache)) {
            return $columnCache[$cacheKey];
        }
        $stmt = $pdo->prepare("SHOW COLUMNS FROM {$table} LIKE ?");
        $stmt->execute([$column]);
        $exists = (bool)$stmt->fetch();
        $stmt->closeCursor();
        $columnCache[$cacheKey] = $exists;
        return $exists;
    } catch (Throwable $e) {
        return false;
    }
}

function db_table_exists(PDO $pdo, string $table): bool {
    if (pg_schema_snapshot_has_table($table)) {
        return true;
    }
    try {
        $stmt = $pdo->prepare('SHOW TABLES LIKE ?');
        $stmt->execute([$table]);
        $exists = (bool)$stmt->fetch();
        $stmt->closeCursor();
        return $exists;
    } catch (Throwable $e) {
        return false;
    }
}

/**
 * Finalize any recording rows for a candidate that are still stuck in INIT/RECORDING.
 *
 * The client sends a COMPLETE call when the exam ends, but a tab close, browser crash, network
 * drop, or navigation can prevent that — leaving the recording in 'RECORDING' forever even though
 * the exam is over. This is the authoritative server-side close-out: whenever a session ends
 * (submit / terminate) we sweep the candidate's open recordings to COMPLETED. Matches on
 * exam_id + student_id (always populated) rather than session_id, which can be NULL if recording
 * started before the session id was known. Best-effort: never throws into the caller.
 */
/**
 * Number of real INCIDENTS per session, keyed by session id.
 *
 * The detectors re-report a problem for as long as it lasts: NO_FACE fires every ~10s and the
 * behavioural patterns re-fire on their own cooldowns. A raw COUNT(*) of violation_logs therefore
 * reports one 19-minute webcam failure as "112 violations", which is what admins saw against a
 * candidate's name. This counts CONTINUOUS RUNS instead: consecutive events of the same type AND
 * behavioural pattern, within EPISODE_GAP_SEC of each other, are one incident.
 *
 * Mirrors groupViolationEpisodes() in services/violationEpisodes.ts — keep the two in step.
 */
const EPISODE_GAP_SEC = 60;

/**
 * Trim a descriptive answer to at most `$limit` words.
 *
 * A "word" is a run of non-whitespace characters — the same definition as countWords() in
 * services/wordCount.ts. The two MUST agree: if the browser counts 100 words and the server counts
 * 98, a candidate gets silently docked words they can see on screen. Multibyte-safe so answers in
 * non-Latin scripts are not mangled.
 */
function truncate_to_words(string $text, int $limit): string {
    if ($limit <= 0) return $text;

    $matches = [];
    // PREG_OFFSET_CAPTURE gives byte offsets, so cutting with substr() keeps the candidate's own
    // spacing and line breaks intact up to the cut.
    if (preg_match_all('/\S+/u', $text, $matches, PREG_OFFSET_CAPTURE) === false) {
        return $text;
    }
    $words = $matches[0];
    if (count($words) <= $limit) {
        return $text;
    }

    $last = $words[$limit - 1];
    $end = $last[1] + strlen($last[0]);
    return substr($text, 0, $end);
}

/**
 * A drop-in replacement for the `violation_logs` table that yields ONE ROW PER INCIDENT (the first
 * event of each continuous run) instead of one row per detector event. Same column names, so any
 * `FROM violation_logs vl` / `JOIN violation_logs vl` becomes `FROM <this> vl` and every COUNT(*)
 * over it starts reporting incidents rather than pings.
 */
function violation_episodes_subquery(PDO $pdo): string {
    $hasMetadata = db_column_exists($pdo, 'violation_logs', 'metadata_json');
    $patternExpr = $hasMetadata
        ? "COALESCE(JSON_UNQUOTE(JSON_EXTRACT(v.metadata_json, '$.pattern')), '')"
        : "''";

    return "(
        SELECT id, company_id, session_id, type, occurred_at, description
          FROM (
            SELECT v.id, v.company_id, v.session_id, v.type, v.occurred_at, v.description,
                   LAG(v.occurred_at) OVER (
                     PARTITION BY v.company_id, v.session_id, v.type, {$patternExpr}
                     ORDER BY v.occurred_at
                   ) AS prev_ts
              FROM violation_logs v
          ) runs
         WHERE prev_ts IS NULL
            OR TIMESTAMPDIFF(SECOND, prev_ts, occurred_at) > " . EPISODE_GAP_SEC . "
    )";
}

function violation_episode_counts(PDO $pdo, int $companyId): array {
    try {
        $hasMetadata = db_column_exists($pdo, 'violation_logs', 'metadata_json');
        // A behavioural pattern ("extended_absence" vs "talking_alone") makes two events distinct
        // incidents even though both are SUSPICIOUS_BEHAVIOR.
        $patternExpr = $hasMetadata
            ? "COALESCE(JSON_UNQUOTE(JSON_EXTRACT(vl.metadata_json, '$.pattern')), '')"
            : "''";

        $sql = "
            SELECT session_id, SUM(is_new) AS episodes
              FROM (
                SELECT session_id,
                       CASE
                         WHEN prev_ts IS NOT NULL
                          AND TIMESTAMPDIFF(SECOND, prev_ts, occurred_at) <= " . EPISODE_GAP_SEC . "
                         THEN 0 ELSE 1
                       END AS is_new
                  FROM (
                    SELECT vl.session_id,
                           vl.occurred_at,
                           LAG(vl.occurred_at) OVER (
                             PARTITION BY vl.session_id, vl.type, {$patternExpr}
                             ORDER BY vl.occurred_at
                           ) AS prev_ts
                      FROM violation_logs vl
                     WHERE vl.company_id = ?
                       AND vl.session_id IS NOT NULL
                  ) w
              ) e
             GROUP BY session_id";

        $stmt = $pdo->prepare($sql);
        $stmt->execute([$companyId]);
        $counts = [];
        foreach ($stmt->fetchAll() as $row) {
            $counts[(int)$row['session_id']] = (int)$row['episodes'];
        }
        $stmt->closeCursor();
        return $counts;
    } catch (Throwable $e) {
        // Window functions need MySQL 8. If anything goes wrong, the caller falls back to the raw
        // count rather than showing nothing.
        return [];
    }
}

function finalize_stuck_recordings(PDO $pdo, int $companyId, string $examId, string $studentId, string $status = 'COMPLETED'): void {
    if (!in_array($status, ['COMPLETED', 'FAILED'], true)) {
        $status = 'COMPLETED';
    }
    try {
        if (!db_table_exists($pdo, 'recording_sessions')) return;
        $stmt = $pdo->prepare(
            "UPDATE recording_sessions
                SET status = ?,
                    ended_at = NOW(3),
                    duration_sec = CASE
                        WHEN duration_sec IS NULL OR duration_sec = 0
                        THEN GREATEST(0, TIMESTAMPDIFF(SECOND, started_at, NOW(3)))
                        ELSE duration_sec
                    END
              WHERE company_id = ? AND exam_id = ? AND student_id = ?
                AND status IN ('INIT', 'RECORDING')"
        );
        $stmt->execute([$status, $companyId, $examId, $studentId]);
        $stmt->closeCursor();
    } catch (Throwable $e) {
        // Recording close-out is best-effort; never block session completion on it.
    }
}

/**
 * SQL for the moment an attempt's time runs out: its start + the exam's duration, or the exam's end
 * time if that comes first and the exam ends every attempt there (exams.end_at_exam_close, set in the
 * exam editor; added by exams.php). $s / $e are the aliases of exam_sessions and exams in the query.
 */
function session_deadline_sql(PDO $pdo, string $s = 's', string $e = 'e'): string {
    $byDuration = "DATE_ADD({$s}.start_time, INTERVAL COALESCE({$e}.duration_minutes, 0) MINUTE)";
    if (!db_column_exists($pdo, 'exams', 'end_at_exam_close')) {
        return $byDuration;
    }
    return "(CASE WHEN {$e}.end_at_exam_close = 1 AND {$e}.end_time IS NOT NULL
                  THEN LEAST({$byDuration}, {$e}.end_time) ELSE {$byDuration} END)";
}

/**
 * Seconds (server clock) until the exam's end time when the exam ends every attempt there; null when
 * attempts run their full duration. Sent with the start/reconnect response so the page caps its timer.
 */
function exam_seconds_until_close(PDO $pdo, string $examId, int $companyId): ?int {
    if (!db_column_exists($pdo, 'exams', 'end_at_exam_close')) {
        return null;
    }
    $stmt = $pdo->prepare('SELECT end_at_exam_close, GREATEST(0, TIMESTAMPDIFF(SECOND, NOW(3), end_time)) AS seconds_left
                             FROM exams WHERE id = ? AND company_id = ? LIMIT 1');
    $stmt->execute([$examId, $companyId]);
    $row = $stmt->fetch();
    $stmt->closeCursor();
    if (!$row || (int)$row['end_at_exam_close'] !== 1 || $row['seconds_left'] === null) {
        return null;
    }
    return (int)$row['seconds_left'];
}

function db_add_column_if_missing(PDO $pdo, string $table, string $column, string $definition): void {
    try {
        if (!db_column_exists($pdo, $table, $column)) {
            $pdo->exec("ALTER TABLE {$table} ADD COLUMN {$column} {$definition}");
        }
    } catch (Throwable $e) {
        // Runtime migrations are best-effort; normal query errors will still surface.
        error_log("[proctor-schema] ALTER TABLE {$table} ADD COLUMN {$column} failed: " . $e->getMessage());
    }
}

function db_scalar_int(PDO $pdo, string $sql, array $params = []): int {
    $stmt = $pdo->prepare($sql);
    $stmt->execute($params);
    $value = (int)($stmt->fetchColumn() ?: 0);
    $stmt->closeCursor();
    return $value;
}

function db_now_ms(): int {
    return (int)(microtime(true) * 1000);
}

/**
 * Many-to-many student <-> batch enrollment. A student can belong to any number of
 * batches (e.g. cohort + retake batch). Replaces the legacy students.batch_id single
 * FK, which is left in place on disk (unused) rather than dropped, so no historical
 * data is lost. Idempotent — safe to call from every entry point that touches batch
 * membership; the backfill is a no-op after the first run because of the PK.
 */
function ensure_student_batches_schema(PDO $pdo): void {
    $pdo->exec("CREATE TABLE IF NOT EXISTS student_batches (
      student_id  VARCHAR(64) NOT NULL,
      batch_id    BIGINT UNSIGNED NOT NULL,
      created_at  TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (student_id, batch_id),
      INDEX idx_student_batches_batch (batch_id),
      CONSTRAINT fk_student_batches_student FOREIGN KEY (student_id) REFERENCES students(id) ON DELETE CASCADE,
      CONSTRAINT fk_student_batches_batch FOREIGN KEY (batch_id) REFERENCES batches(id) ON DELETE CASCADE
    ) ENGINE=InnoDB");

    if (db_column_exists($pdo, 'students', 'batch_id')) {
        $pdo->exec("INSERT IGNORE INTO student_batches (student_id, batch_id)
                    SELECT id, batch_id FROM students WHERE batch_id IS NOT NULL");
    }
}

/**
 * students.email / students.registration_id used to be UNIQUE globally, while every dedupe
 * lookup in the app (students.php, users.php, integrations.php) is scoped by company_id — the
 * same mismatch batches already avoid via uq_batches_company_name (company_id, name). That gap
 * meant a student could be added fine within one company, but adding the same person into a
 * batch that resolves to a DIFFERENT company fell through the company-scoped SELECT, hit
 * INSERT, and collided with the global unique index ("Duplicate student record for ..."), even
 * though the two rows should be allowed to coexist as separate per-company students. Replaces
 * the legacy single-column UNIQUE indexes with composite (company_id, column) ones. Safe/lossless:
 * a composite unique key is strictly looser than the single-column one it replaces, so any data
 * that satisfied the old constraint already satisfies the new one. Idempotent — cheap to run on
 * every request.
 */
function ensure_student_company_scoped_uniqueness(PDO $pdo): void {
    try {
        $stmt = $pdo->query('SHOW INDEX FROM students');
        $rows = $stmt ? $stmt->fetchAll() : [];
        if ($stmt) $stmt->closeCursor();
    } catch (Throwable $e) {
        return;
    }

    $columnsByKey = [];
    foreach ($rows as $row) {
        $keyName = (string)($row['Key_name'] ?? '');
        if ($keyName === '' || $keyName === 'PRIMARY') {
            continue;
        }
        $columnsByKey[$keyName][(int)($row['Seq_in_index'] ?? 0)] = (string)($row['Column_name'] ?? '');
    }

    $hasCompanyEmail = false;
    $hasCompanyRegId = false;
    foreach ($columnsByKey as $keyName => $columns) {
        ksort($columns);
        $columns = array_values($columns);
        if ($columns === ['company_id', 'email']) {
            $hasCompanyEmail = true;
        } elseif ($columns === ['company_id', 'registration_id']) {
            $hasCompanyRegId = true;
        } elseif ($columns === ['email'] || $columns === ['registration_id']) {
            // Legacy global-unique single-column index — drop it so per-company scoping can take over.
            try {
                $pdo->exec("ALTER TABLE students DROP INDEX `{$keyName}`");
            } catch (Throwable $e) {
                // Best effort; leave it in place rather than fail the request.
            }
        }
    }

    if (!$hasCompanyEmail) {
        try {
            $pdo->exec('ALTER TABLE students ADD UNIQUE KEY uq_students_company_email (company_id, email)');
        } catch (Throwable $e) {
            // Best effort; normal query errors still surface elsewhere.
        }
    }
    if (!$hasCompanyRegId) {
        try {
            $pdo->exec('ALTER TABLE students ADD UNIQUE KEY uq_students_company_regid (company_id, registration_id)');
        } catch (Throwable $e) {
            // Best effort; normal query errors still surface elsewhere.
        }
    }
}

/**
 * students.email used to be NOT NULL, so a student who only has a mobile number (reached on
 * WhatsApp) could not be uploaded at all. Makes the column nullable: NULL = no email on file. The
 * (company_id, email) unique key keeps working, because MySQL allows any number of NULLs in it,
 * whereas '' would collide for the second email-less student of a company. Called by the code
 * that saves students; returns false when the column could not be changed, and callers then keep
 * asking for an email.
 */
function ensure_student_email_optional(PDO $pdo): bool {
    static $ready = null;
    if ($ready !== null) {
        return $ready;
    }
    try {
        $stmt = $pdo->query("SELECT IS_NULLABLE AS is_nullable, COLUMN_TYPE AS column_type, CHARACTER_SET_NAME AS charset_name, COLLATION_NAME AS collation_name
                               FROM information_schema.COLUMNS
                              WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'students' AND COLUMN_NAME = 'email' LIMIT 1");
        $col = $stmt ? $stmt->fetch() : false;
        if ($stmt) $stmt->closeCursor();
        if (!$col) {
            return $ready = false;
        }
        if (strtoupper((string)$col['is_nullable']) === 'YES') {
            return $ready = true;
        }
        if ($pdo->inTransaction()) {
            // ALTER TABLE would commit the caller's transaction; leave it for the next request.
            return false;
        }
        // Same type, character set and collation as now; only NOT NULL is dropped.
        $type = preg_match('/^varchar\(\d+\)$/i', (string)$col['column_type']) === 1 ? (string)$col['column_type'] : 'varchar(255)';
        $charset = preg_match('/^[A-Za-z0-9_]+$/', (string)$col['charset_name']) === 1 ? ' CHARACTER SET ' . $col['charset_name'] : '';
        $collation = preg_match('/^[A-Za-z0-9_]+$/', (string)$col['collation_name']) === 1 ? ' COLLATE ' . $col['collation_name'] : '';
        $pdo->exec("ALTER TABLE students MODIFY email {$type}{$charset}{$collation} NULL DEFAULT NULL");
        return $ready = true;
    } catch (Throwable $e) {
        error_log('[students] could not make email optional: ' . $e->getMessage());
        return $ready = false;
    }
}

function get_student_batches(PDO $pdo, string $studentId): array {
    $stmt = $pdo->prepare("SELECT b.id, b.name
                           FROM student_batches sb
                           JOIN batches b ON b.id = sb.batch_id
                           WHERE sb.student_id = ?
                           ORDER BY b.name ASC");
    $stmt->execute([$studentId]);
    $rows = $stmt->fetchAll();
    $stmt->closeCursor();
    return array_map(static fn($row) => ['id' => (int)$row['id'], 'name' => (string)$row['name']], $rows);
}

// One query for a whole company's roster: studentId => [{id, name}, ...].
function fetch_student_batches_map(PDO $pdo, int $companyId): array {
    $stmt = $pdo->prepare("SELECT sb.student_id, b.id AS batch_id, b.name AS batch_name
                           FROM student_batches sb
                           JOIN batches b ON b.id = sb.batch_id
                           JOIN students s ON s.id = sb.student_id
                           WHERE s.company_id = ?
                           ORDER BY b.name ASC");
    $stmt->execute([$companyId]);
    $rows = $stmt->fetchAll();
    $stmt->closeCursor();

    $map = [];
    foreach ($rows as $row) {
        $studentId = (string)$row['student_id'];
        if (!isset($map[$studentId])) {
            $map[$studentId] = [];
        }
        $map[$studentId][] = ['id' => (int)$row['batch_id'], 'name' => (string)$row['batch_name']];
    }
    return $map;
}

function add_student_batch(PDO $pdo, string $studentId, int $batchId): void {
    $stmt = $pdo->prepare('INSERT IGNORE INTO student_batches (student_id, batch_id) VALUES (?, ?)');
    $stmt->execute([$studentId, $batchId]);
    $stmt->closeCursor();
}

function remove_student_batch(PDO $pdo, string $studentId, int $batchId): void {
    $stmt = $pdo->prepare('DELETE FROM student_batches WHERE student_id = ? AND batch_id = ?');
    $stmt->execute([$studentId, $batchId]);
    $stmt->closeCursor();
}

// Replaces the old `SELECT id FROM students WHERE batch_id IN (...)` expansion.
function expand_batch_ids_to_student_ids(PDO $pdo, array $batchIds): array {
    $batchIds = array_values(array_unique(array_map('intval', $batchIds)));
    if (count($batchIds) === 0) {
        return [];
    }
    $placeholders = implode(',', array_fill(0, count($batchIds), '?'));
    $stmt = $pdo->prepare("SELECT DISTINCT student_id FROM student_batches WHERE batch_id IN ($placeholders)");
    $stmt->execute($batchIds);
    $rows = $stmt->fetchAll();
    $stmt->closeCursor();
    return array_map(static fn($row) => (string)$row['student_id'], $rows);
}

function ensure_audit_role_enum(PDO $pdo): void {
    try {
        $stmt = $pdo->query("SHOW COLUMNS FROM audit_logs LIKE 'actor_role'");
        $column = $stmt ? $stmt->fetch() : null;
        if ($stmt) $stmt->closeCursor();
        $type = is_array($column) ? (string)($column['Type'] ?? '') : '';
        if (stripos($type, 'SUPER_ADMIN') !== false) {
            return;
        }
        $pdo->exec("ALTER TABLE audit_logs MODIFY actor_role ENUM('ADMIN','SUPER_ADMIN','PROCTOR','STUDENT','SYSTEM') NOT NULL DEFAULT 'SYSTEM'");
    } catch (Throwable $e) {
        // Best effort only; audit_log is also non-blocking.
    }
}

/**
 * Generalise the questions/session_answers schema so the full question-type bank
 * (MULTI_SELECT, TRUE_FALSE, YES_NO, SHORT_TEXT, LONG_TEXT, FILL_BLANK, NUMERIC, DATE,
 * TIME, MATCHING, ORDERING, DRAG_DROP) can be stored alongside the legacy MCQ/TEXT.
 *  - questions.type: ENUM('MCQ','TEXT') -> VARCHAR(32) (app validates the value).
 *  - questions.answer_key_json: structured correct-answer spec (see AnswerKey in types.ts).
 *  - questions.match_options_json: left/right/items/buckets for MATCHING/ORDERING/DRAG_DROP.
 *  - session_answers.answer_json: structured student response (arrays / maps).
 * Every endpoint includes this bootstrap, so the columns exist regardless of entry point.
 */
function ensure_question_type_schema(PDO $pdo): void {
    try {
        $stmt = $pdo->query("SHOW COLUMNS FROM questions LIKE 'type'");
        $column = $stmt ? $stmt->fetch() : null;
        if ($stmt) $stmt->closeCursor();
        $type = is_array($column) ? (string)($column['Type'] ?? '') : '';
        if ($type !== '' && stripos($type, 'varchar') === false) {
            $pdo->exec("ALTER TABLE questions MODIFY type VARCHAR(32) NOT NULL");
        }
    } catch (Throwable $e) {
        // Best effort; the ADD COLUMN calls below are independently guarded.
    }
    db_add_column_if_missing($pdo, 'questions', 'word_limit', 'INT NULL AFTER marks');
    // Per-question penalty for a wrong auto-graded answer. Defaults to 0, so every existing
    // question keeps its current all-or-nothing (never negative) grading until an admin opts in.
    // DECIMAL (not INT) so fractional penalties (0.25, 0.5) are storable — see
    // ensure_marks_decimal_schema() for the migration that widens a pre-existing INT column.
    db_add_column_if_missing($pdo, 'questions', 'negative_marks', 'DECIMAL(8,2) NOT NULL DEFAULT 0 AFTER marks');
    db_add_column_if_missing($pdo, 'questions', 'answer_key_json', 'JSON NULL AFTER correct_option_index');
    db_add_column_if_missing($pdo, 'questions', 'match_options_json', 'JSON NULL AFTER answer_key_json');
    db_add_column_if_missing($pdo, 'session_answers', 'answer_json', 'JSON NULL AFTER answer_option_index');
}

/**
 * Widen an existing INT column to DECIMAL(8,2) in place, if it isn't already decimal. Idempotent —
 * the type check makes repeat calls a no-op, so it's cheap to run from every request.
 */
function db_widen_to_decimal_if_needed(PDO $pdo, string $table, string $column, string $definition): void {
    try {
        $stmt = $pdo->prepare("SHOW COLUMNS FROM {$table} LIKE ?");
        $stmt->execute([$column]);
        $col = $stmt->fetch();
        $stmt->closeCursor();
        $type = is_array($col) ? (string)($col['Type'] ?? '') : '';
        if ($type !== '' && stripos($type, 'decimal') === false) {
            $pdo->exec("ALTER TABLE {$table} MODIFY {$column} {$definition}");
        }
    } catch (Throwable $e) {
        // Best effort; normal query errors still surface elsewhere.
    }
}

/**
 * questions.negative_marks was originally INT, so a penalty could only ever be a whole number —
 * an admin wanting to deduct half or a quarter mark for a wrong answer couldn't. Widens it (and
 * every column that carries a value derived from it: session_answers.awarded_marks,
 * exam_sessions.total_score/max_score, result_audit_logs' before/after snapshot) to DECIMAL(8,2)
 * on an existing database. No data loss — every value already stored is a whole number, which a
 * DECIMAL column represents exactly.
 */
function ensure_marks_decimal_schema(PDO $pdo): void {
    db_widen_to_decimal_if_needed($pdo, 'questions', 'negative_marks', 'DECIMAL(8,2) NOT NULL DEFAULT 0');
    db_widen_to_decimal_if_needed($pdo, 'session_answers', 'awarded_marks', 'DECIMAL(8,2) NULL');
    db_widen_to_decimal_if_needed($pdo, 'exam_sessions', 'total_score', 'DECIMAL(8,2) NULL');
    db_widen_to_decimal_if_needed($pdo, 'exam_sessions', 'max_score', 'DECIMAL(8,2) NULL');
    if (db_table_exists($pdo, 'result_audit_logs')) {
        db_widen_to_decimal_if_needed($pdo, 'result_audit_logs', 'previous_awarded_marks', 'DECIMAL(8,2) NULL');
        db_widen_to_decimal_if_needed($pdo, 'result_audit_logs', 'new_awarded_marks', 'DECIMAL(8,2) NULL');
    }
}

/**
 * Free-text types that are graded by a human, never auto-scored. An unanswered/ungraded
 * one leaves the whole attempt "pending manual grading" (mirrors legacy TEXT behaviour).
 */
function is_manual_question_type(string $type): bool {
    $t = strtoupper($type);
    return $t === 'SHORT_TEXT' || $t === 'LONG_TEXT' || $t === 'TEXT';
}

// ---------------------------------------------------------------------------------------------
// Candidate exam integrity: which questions count, and what a candidate's browser may see.
// ---------------------------------------------------------------------------------------------

/**
 * Serve candidates the key-free question view (exam_candidate_question_view) and accept their
 * structured answers in that view's order. Flipped on only once the frontend that understands it is
 * deployed: an older page would render fill-in-the-blank questions without blanks and grade its
 * result screen without keys.
 */
const PG_CANDIDATE_SAFE_VIEW = true;

/*
 * Exact port of ExamTake.tsx seedFromString / mulberry32 / shuffleWithSeed (32-bit integer maths
 * emulated on PHP's 64-bit ints). The candidate's page draws its questions with these, seeded by the
 * server-assigned session id, so the server can recompute the very same draw — see
 * exam_served_question_ids(). Keep the two in lock-step.
 */
function pg_imul32(int $a, int $b): int {
    $a &= 0xFFFFFFFF;
    $b &= 0xFFFFFFFF;
    $lo = ($a & 0xFFFF) * $b;
    $hi = (($a >> 16) * $b) & 0xFFFFFFFF;
    return ($lo + (($hi << 16) & 0xFFFFFFFF)) & 0xFFFFFFFF;
}
function pg_seed_from_string(string $value): int {
    $hash = 2166136261;
    $units = unpack('n*', (string)mb_convert_encoding($value, 'UTF-16BE', 'UTF-8')) ?: [];
    foreach ($units as $unit) {
        $hash = ($hash ^ $unit) & 0xFFFFFFFF;
        $hash = pg_imul32($hash, 16777619);
    }
    return $hash;
}
function pg_mulberry32(int $seed): Closure {
    $t = ($seed + 0x6D2B79F5) & 0xFFFFFFFF;
    return static function () use (&$t): float {
        $t = pg_imul32($t ^ ($t >> 15), $t | 1);
        $t = ($t ^ (($t + pg_imul32($t ^ ($t >> 7), $t | 61)) & 0xFFFFFFFF)) & 0xFFFFFFFF;
        return (($t ^ ($t >> 14)) & 0xFFFFFFFF) / 4294967296;
    };
}
function pg_shuffle_with_seed(array $items, int $seed): array {
    $items = array_values($items);
    $rng = pg_mulberry32($seed);
    for ($i = count($items) - 1; $i > 0; $i--) {
        $j = (int)floor($rng() * ($i + 1));
        [$items[$i], $items[$j]] = [$items[$j], $items[$i]];
    }
    return $items;
}

/**
 * The questions this attempt was served, in order — the server's own copy of the draw ExamTake.tsx
 * makes (sections ordered by display order; each section's questions shuffled with seed
 * "<sessionId>|<sectionId>" when its shuffle is on, then cut to its question limit; without sections
 * the exam's questions with seed "<sessionId>|GLOBAL" and the exam's question count). Grading uses
 * THIS list, never the question ids the browser sends: those let a candidate drop the questions they
 * got wrong from the marks total and score 100%.
 */
function exam_served_question_ids(PDO $pdo, string $examId, int $sessionId): array {
    $sections = [];
    try {
        $secStmt = $pdo->prepare('SELECT id, question_limit, shuffle_questions FROM exam_sections WHERE exam_id = ? ORDER BY display_order ASC');
        $secStmt->execute([$examId]);
        $sections = $secStmt->fetchAll();
        $secStmt->closeCursor();
    } catch (Throwable $e) {
        $sections = []; // no sections table yet = no sections
    }
    $served = [];
    if (count($sections) > 0) {
        $qStmt = $pdo->prepare('SELECT q.id FROM exam_section_questions esq JOIN questions q ON q.id = esq.question_id
                                 WHERE esq.section_id = ? ORDER BY esq.display_order ASC');
        foreach ($sections as $sec) {
            $qStmt->execute([(string)$sec['id']]);
            $ids = array_map(static fn($r) => (string)$r['id'], $qStmt->fetchAll());
            $qStmt->closeCursor();
            if ((bool)$sec['shuffle_questions']) {
                $ids = pg_shuffle_with_seed($ids, pg_seed_from_string($sessionId . '|' . (string)$sec['id']));
            }
            $limit = (int)($sec['question_limit'] ?? 0);
            if ($limit > 0 && $limit < count($ids)) {
                $ids = array_slice($ids, 0, $limit);
            }
            array_push($served, ...$ids);
        }
        return array_values(array_unique($served));
    }
    $examStmt = $pdo->prepare('SELECT shuffle_questions, question_count FROM exams WHERE id = ? LIMIT 1');
    $examStmt->execute([$examId]);
    $exam = $examStmt->fetch();
    $examStmt->closeCursor();
    if (!$exam) {
        return [];
    }
    $qStmt = $pdo->prepare('SELECT q.id FROM exam_questions eq JOIN questions q ON q.id = eq.question_id
                             WHERE eq.exam_id = ? ORDER BY eq.display_order ASC');
    $qStmt->execute([$examId]);
    $ids = array_map(static fn($r) => (string)$r['id'], $qStmt->fetchAll());
    $qStmt->closeCursor();
    if ((bool)$exam['shuffle_questions']) {
        $ids = pg_shuffle_with_seed($ids, pg_seed_from_string($sessionId . '|GLOBAL'));
    }
    $count = $exam['question_count'] !== null ? (int)$exam['question_count'] : 0;
    if ($count > 0 && $count < count($ids)) {
        $ids = array_slice($ids, 0, $count);
    }
    return array_values(array_unique($ids));
}

/** [score, maxScore] of the already-stored answers, over the served questions only (sessions.php, results.php). */
function stored_score_for_served(PDO $pdo, int $sessionId, array $servedIds): array {
    if (count($servedIds) === 0) {
        return [0, 0];
    }
    $ph = implode(',', array_fill(0, count($servedIds), '?'));
    $stmt = $pdo->prepare("SELECT q.id, q.marks, sa.awarded_marks
                             FROM questions q
                             LEFT JOIN session_answers sa ON sa.question_id = q.id AND sa.session_id = ?
                            WHERE q.id IN ($ph)");
    $stmt->execute(array_merge([$sessionId], $servedIds));
    $score = 0.0;
    $max = 0;
    foreach ($stmt->fetchAll() as $r) {
        $max += (int)$r['marks'];
        $score += $r['awarded_marks'] !== null ? (float)$r['awarded_marks'] : 0;
    }
    $stmt->closeCursor();
    return [$score, $max];
}

/**
 * How many questions a candidate of this exam is given — the size of the draw
 * exam_served_question_ids() makes (each section's question limit, or the exam's question count,
 * capped at what the pool holds). Shown in invitations and reminders.
 */
function exam_candidate_question_count(PDO $pdo, string $examId): int {
    try {
        $secStmt = $pdo->prepare('SELECT s.question_limit,
                                         (SELECT COUNT(*) FROM exam_section_questions esq JOIN questions q ON q.id = esq.question_id WHERE esq.section_id = s.id) AS pool
                                    FROM exam_sections s WHERE s.exam_id = ?');
        $secStmt->execute([$examId]);
        $sections = $secStmt->fetchAll();
        $secStmt->closeCursor();
    } catch (Throwable $e) {
        $sections = [];
    }
    if (count($sections) > 0) {
        $total = 0;
        foreach ($sections as $sec) {
            $pool = (int)$sec['pool'];
            $limit = (int)($sec['question_limit'] ?? 0);
            $total += ($limit > 0 && $limit < $pool) ? $limit : $pool;
        }
        return $total;
    }
    $stmt = $pdo->prepare('SELECT e.question_count,
                                  (SELECT COUNT(*) FROM exam_questions eq JOIN questions q ON q.id = eq.question_id WHERE eq.exam_id = e.id) AS pool
                             FROM exams e WHERE e.id = ? LIMIT 1');
    $stmt->execute([$examId]);
    $row = $stmt->fetch();
    $stmt->closeCursor();
    if (!$row) {
        return 0;
    }
    $pool = (int)$row['pool'];
    $count = $row['question_count'] !== null ? (int)$row['question_count'] : 0;
    return ($count > 0 && $count < $pool) ? $count : $pool;
}

/**
 * A per-candidate permutation of 0..n-1 (unpredictable without SESSION_SECRET, stable for the same
 * exam/student/question): the candidate is shown list[perm[0]], list[perm[1]], ... For matching and
 * ordering questions the stored list order IS the answer, so it is never sent in that order.
 */
function exam_candidate_permutation(string $examId, string $studentId, string $questionId, int $n): array {
    $perm = range(0, max(0, $n - 1));
    if ($n < 2) {
        return $n === 1 ? [0] : [];
    }
    $secret = (string)pg_env('SESSION_SECRET', '');
    $stream = '';
    $pos = 0;
    $counter = 0;
    $next = static function () use (&$stream, &$pos, &$counter, $secret, $examId, $studentId, $questionId): int {
        if ($pos + 4 > strlen($stream)) {
            $stream = hash_hmac('sha256', "candidate-perm|{$examId}|{$studentId}|{$questionId}|" . $counter++, $secret, true);
            $pos = 0;
        }
        $v = unpack('N', substr($stream, $pos, 4))[1];
        $pos += 4;
        return $v;
    };
    for ($i = $n - 1; $i > 0; $i--) {
        $j = $next() % ($i + 1);
        [$perm[$i], $perm[$j]] = [$perm[$j], $perm[$i]];
    }
    return $perm;
}

/** The permutation used for this question's candidate view (shared by the view and the grader). */
function exam_candidate_question_permutation(string $type, ?array $match, ?array $key, string $examId, string $studentId, string $questionId): ?array {
    $type = strtoupper($type);
    $list = $type === 'MATCHING' ? ($match['right'] ?? null) : (in_array($type, ['ORDERING', 'DRAG_DROP'], true) ? ($match['items'] ?? null) : null);
    if (!is_array($list)) {
        return null;
    }
    $n = count($list);
    $perm = exam_candidate_permutation($examId, $studentId, $questionId, $n);
    if ($n >= 2) {
        // Never serve the answer itself as the starting order: for matching that is the identity
        // (right item i pairs with left item i), for ordering the key's order.
        $answerOrder = $type === 'MATCHING' ? range(0, $n - 1)
            : ($type === 'ORDERING' && is_array($key['order'] ?? null) && count($key['order']) === $n ? array_map('intval', $key['order']) : null);
        if ($answerOrder !== null && $perm === $answerOrder) {
            $perm = array_merge(array_slice($perm, 1), [$perm[0]]);
        }
    }
    return $perm;
}

/**
 * What a candidate's browser receives for one question: no correctOptionIndex / answerKey at all,
 * fill-in-the-blank reduced to its blank count, and the order-revealing lists of matching / ordering
 * / drag-and-drop questions in a per-candidate order (answers come back in that order and are mapped
 * back by exam_candidate_answer_to_stored()).
 */
function exam_candidate_question_view(array $q, string $examId, string $studentId): array {
    $type = strtoupper((string)($q['type'] ?? ''));
    $key = is_array($q['answerKey'] ?? null) ? $q['answerKey'] : null;
    $match = is_array($q['matchOptions'] ?? null) ? $q['matchOptions'] : null;
    if ($type === 'FILL_BLANK') {
        $q['blankCount'] = is_array($key['blanks'] ?? null) ? count($key['blanks']) : 0;
    }
    $perm = exam_candidate_question_permutation($type, $match, $key, $examId, $studentId, (string)$q['id']);
    if ($perm !== null) {
        $field = $type === 'MATCHING' ? 'right' : 'items';
        $original = array_values($match[$field]);
        $match[$field] = array_map(static fn(int $i) => $original[$i], $perm);
        $q['matchOptions'] = $match;
    }
    unset($q['correctOptionIndex'], $q['answerKey']);
    return $q;
}

/**
 * Map a candidate's structured answer from their view's order back to the stored order (what the
 * grader, the stored answer and the admin screens use). Entries that don't fit the list are dropped.
 */
function exam_candidate_answer_to_stored(string $type, $answer, ?array $perm) {
    if ($perm === null || !is_array($answer)) {
        return $answer;
    }
    $type = strtoupper($type);
    $n = count($perm);
    $map = static fn($v): ?int => (is_numeric($v) && (int)$v >= 0 && (int)$v < $n) ? $perm[(int)$v] : null;
    if ($type === 'MATCHING') {
        // {leftIndex: rightIndex-in-view}
        $out = [];
        foreach ($answer as $left => $right) {
            $mapped = $map($right);
            if ($mapped !== null) $out[$left] = $mapped;
        }
        return $out;
    }
    if ($type === 'ORDERING') {
        // [itemIndex-in-view, ...] in the candidate's chosen order
        $out = [];
        foreach (array_values($answer) as $v) {
            $mapped = $map($v);
            if ($mapped !== null) $out[] = $mapped;
        }
        return $out;
    }
    if ($type === 'DRAG_DROP') {
        // {itemIndex-in-view: bucketIndex}
        $out = [];
        foreach ($answer as $item => $bucket) {
            $mapped = $map($item);
            if ($mapped !== null) $out[$mapped] = $bucket;
        }
        return $out;
    }
    return $answer;
}

/**
 * Normalise a free-text token for case/'whitespace-insensitive comparison
 * (FILL_BLANK accepted answers, etc.).
 */
function grade_norm_text(string $value): string {
    return function_exists('mb_strtolower')
        ? mb_strtolower(trim($value))
        : strtolower(trim($value));
}

/**
 * Authoritative auto-grader — the single source of truth used by both the session
 * autosave (api/sessions.php) and the results scorer/regrader (api/results.php).
 *
 * $q must contain: type, marks, negative_marks, correct_option_index, answer_key_json (raw JSON or null).
 * The student's answer is supplied in whichever form the type uses:
 *   - $answerOptionIndex: MCQ / TRUE_FALSE / YES_NO
 *   - $answerJson (array): MULTI_SELECT, FILL_BLANK, ORDERING (list); MATCHING, DRAG_DROP (map)
 *   - $answerText: NUMERIC, DATE, TIME (and the manual free-text types)
 *
 * Grading is all-or-nothing: full marks when the whole answer is correct, and (if the question
 * has negative_marks set) minus that many marks when it was ANSWERED but wrong — never for a
 * skipped question, which always returns null/null below and is never penalized.
 * Returns ['isCorrect' => 0|1|null, 'awarded' => int|float|null]. Manual (free-text) types
 * and unanswered questions return null/null so a human can grade them later.
 */
function grade_question(array $q, $answerText, $answerOptionIndex, $answerJson): array {
    $type = strtoupper((string)($q['type'] ?? ''));
    $marks = (int)($q['marks'] ?? 0);
    $negativeMarks = max(0.0, (float)($q['negative_marks'] ?? 0));
    $none = ['isCorrect' => null, 'awarded' => null];

    // Manual free-text types are never auto-scored.
    if ($type === 'SHORT_TEXT' || $type === 'LONG_TEXT' || $type === 'TEXT') {
        return $none;
    }

    $key = null;
    if (isset($q['answer_key_json']) && $q['answer_key_json'] !== null && $q['answer_key_json'] !== '') {
        $decoded = is_array($q['answer_key_json']) ? $q['answer_key_json'] : json_decode((string)$q['answer_key_json'], true);
        if (is_array($decoded)) $key = $decoded;
    }

    $correct = false;

    switch ($type) {
        case 'MCQ':
        case 'TRUE_FALSE':
        case 'YES_NO':
            if ($answerOptionIndex === null || $q['correct_option_index'] === null) return $none;
            $correct = ((int)$answerOptionIndex === (int)$q['correct_option_index']);
            break;

        case 'MULTI_SELECT': {
            if (!is_array($answerJson) || !is_array($key['correctIndices'] ?? null)) return $none;
            $picked = array_values(array_unique(array_map('intval', $answerJson)));
            $expected = array_values(array_unique(array_map('intval', $key['correctIndices'])));
            sort($picked); sort($expected);
            $correct = ($picked === $expected);
            break;
        }

        case 'FILL_BLANK': {
            $blanks = $key['blanks'] ?? null;
            if (!is_array($answerJson) || !is_array($blanks) || count($blanks) === 0) return $none;
            $correct = true;
            foreach ($blanks as $i => $blank) {
                $accepted = array_map('grade_norm_text', array_map('strval', $blank['accepted'] ?? []));
                $student = grade_norm_text((string)($answerJson[$i] ?? ''));
                if ($student === '' || !in_array($student, $accepted, true)) { $correct = false; break; }
            }
            break;
        }

        case 'NUMERIC': {
            if ($answerText === null || trim((string)$answerText) === '' || !isset($key['value'])) return $none;
            if (!is_numeric($answerText) || !is_numeric($key['value'])) { $correct = false; break; }
            $tol = isset($key['tolerance']) && is_numeric($key['tolerance']) ? abs((float)$key['tolerance']) : 0.0;
            $correct = (abs((float)$answerText - (float)$key['value']) <= $tol + 1e-9);
            break;
        }

        case 'DATE':
        case 'TIME': {
            if ($answerText === null || trim((string)$answerText) === '' || !isset($key['value'])) return $none;
            $correct = (trim((string)$answerText) === trim((string)$key['value']));
            break;
        }

        case 'MATCHING': {
            $pairs = $key['pairs'] ?? null;
            if (!is_array($answerJson) || !is_array($pairs)) return $none;
            $correct = true;
            foreach ($pairs as $leftIdx => $rightIdx) {
                if (!array_key_exists($leftIdx, $answerJson) || (int)$answerJson[$leftIdx] !== (int)$rightIdx) { $correct = false; break; }
            }
            // No extra/foreign pairs allowed.
            if ($correct && count($answerJson) !== count($pairs)) $correct = false;
            break;
        }

        case 'ORDERING': {
            $order = $key['order'] ?? null;
            if (!is_array($answerJson) || !is_array($order)) return $none;
            $correct = (array_map('intval', array_values($answerJson)) === array_map('intval', array_values($order)));
            break;
        }

        case 'DRAG_DROP': {
            $placements = $key['placements'] ?? null;
            if (!is_array($answerJson) || !is_array($placements)) return $none;
            $correct = true;
            foreach ($placements as $itemIdx => $bucketIdx) {
                if (!array_key_exists($itemIdx, $answerJson) || (int)$answerJson[$itemIdx] !== (int)$bucketIdx) { $correct = false; break; }
            }
            if ($correct && count($answerJson) !== count($placements)) $correct = false;
            break;
        }

        default:
            return $none;
    }

    return ['isCorrect' => $correct ? 1 : 0, 'awarded' => $correct ? $marks : -$negativeMarks];
}

function humanize_identifier(string $value): string {
    $normalized = trim(preg_replace('/[^A-Za-z0-9]+/', ' ', $value) ?? '');
    if ($normalized === '') {
        return 'User';
    }
    return ucwords(strtolower($normalized));
}

/**
 * Question banks: reusable, company-owned collections of questions. Bank questions are ordinary rows
 * in the shared `questions` table (global ids) and are linked into any number of exams through
 * exam_questions, so one upload serves many exams. Exams never copy a bank question; editing it in the
 * bank changes it everywhere it is used. Idempotent — call from every endpoint that touches banks.
 */
function ensure_question_bank_schema(PDO $pdo): void {
    $pdo->exec("CREATE TABLE IF NOT EXISTS question_banks (
      id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      company_id  INT UNSIGNED NOT NULL,
      name        VARCHAR(255) NOT NULL,
      description TEXT NULL,
      created_by  VARCHAR(255) NULL,
      created_at  TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at  TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      UNIQUE KEY uq_question_banks_company_name (company_id, name),
      INDEX idx_question_banks_company (company_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci");
    $pdo->exec("CREATE TABLE IF NOT EXISTS question_bank_items (
      bank_id       BIGINT UNSIGNED NOT NULL,
      question_id   VARCHAR(64) COLLATE utf8mb4_unicode_ci NOT NULL,
      display_order INT NOT NULL DEFAULT 0,
      added_at      TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (bank_id, question_id),
      INDEX idx_question_bank_items_question (question_id),
      CONSTRAINT fk_question_bank_items_bank FOREIGN KEY (bank_id) REFERENCES question_banks(id) ON DELETE CASCADE,
      CONSTRAINT fk_question_bank_items_question FOREIGN KEY (question_id) REFERENCES questions(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci");
}

/** Ids (subset of $questionIds) that belong to any question bank — the exam editor must not rewrite these. */
function question_bank_owned_ids(PDO $pdo, array $questionIds): array {
    $questionIds = array_values(array_unique(array_filter(array_map('strval', $questionIds), static fn($id) => $id !== '')));
    if (count($questionIds) === 0 || !db_table_exists($pdo, 'question_bank_items')) {
        return [];
    }
    $ph = implode(',', array_fill(0, count($questionIds), '?'));
    $stmt = $pdo->prepare("SELECT DISTINCT question_id FROM question_bank_items WHERE question_id IN ($ph)");
    $stmt->execute($questionIds);
    $ids = array_map(static fn($r) => (string)$r['question_id'], $stmt->fetchAll());
    $stmt->closeCursor();
    return $ids;
}

/**
 * Per-exam proctoring switches (Exam.proctoringConfig.mode / showAlerts / autoTerminate). The
 * defaults reproduce the behaviour every existing exam already has: proctored, alerts shown to the
 * candidate, and the attempt ended when a violation limit is reached.
 */
function ensure_exam_proctoring_mode_columns(PDO $pdo): void {
    db_add_column_if_missing($pdo, 'exams', 'proctoring_mode', "VARCHAR(16) NOT NULL DEFAULT 'PROCTORED'");
    db_add_column_if_missing($pdo, 'exams', 'show_violation_alerts', 'TINYINT(1) NOT NULL DEFAULT 1');
    db_add_column_if_missing($pdo, 'exams', 'auto_terminate', 'TINYINT(1) NOT NULL DEFAULT 1');
}

/**
 * Per-exam "late entry window" (Exam.lateEntryEnabled / lateEntryMinutes, set in the exam editor).
 * On = a candidate may begin a NEW attempt only until start_time + late_entry_minutes; sessions.php
 * start refuses later first entries with LATE_ENTRY_CLOSED. Off (the default, and what every existing
 * exam keeps) = entry stays open until the exam's end time, as before. The minutes are kept while the
 * switch is off so turning it back on restores the admin's last value.
 */
const LATE_ENTRY_DEFAULT_MINUTES = 10;
const LATE_ENTRY_MIN_MINUTES = 1;
const LATE_ENTRY_MAX_MINUTES = 240;

function ensure_exam_late_entry_columns(PDO $pdo): void {
    db_add_column_if_missing($pdo, 'exams', 'late_entry_enabled', 'TINYINT(1) NOT NULL DEFAULT 0');
    db_add_column_if_missing($pdo, 'exams', 'late_entry_minutes', 'INT NULL');
}

/**
 * Per-exam recording mode (Exam.recordingMode, set in the exam editor):
 *   CLIPS (default, every existing exam) = evidence clips around incidents + a camera/screen
 *         snapshot every 60 s — sized for 1,000 simultaneous candidates on one server.
 *   FULL  = one continuous combined (screen + camera) recording per attempt, for small,
 *         high-stakes groups. recordings.php INIT falls back to CLIPS when the server is low on disk.
 */
const RECORDING_MODES = ['CLIPS', 'FULL'];

function ensure_exam_recording_mode_column(PDO $pdo): void {
    db_add_column_if_missing($pdo, 'exams', 'recording_mode', "VARCHAR(16) NOT NULL DEFAULT 'CLIPS'");
}

function normalize_recording_mode($raw): string {
    $mode = strtoupper(trim((string)$raw));
    return in_array($mode, RECORDING_MODES, true) ? $mode : 'CLIPS';
}

function exam_late_entry_ready(PDO $pdo): bool {
    return db_column_exists($pdo, 'exams', 'late_entry_enabled') && db_column_exists($pdo, 'exams', 'late_entry_minutes');
}

/** Clamp a grace period to 1..240 minutes; anything unreadable becomes the default (10). */
function normalize_late_entry_minutes($raw): int {
    if ($raw === null || $raw === '' || !is_numeric($raw)) {
        return LATE_ENTRY_DEFAULT_MINUTES;
    }
    return max(LATE_ENTRY_MIN_MINUTES, min(LATE_ENTRY_MAX_MINUTES, (int)$raw));
}

/**
 * The exam's late-entry cut-off, or null when the window is off (or the exam has no start time).
 * Computed entirely in MySQL against NOW(3) — the same clock and the same UTC start_time the
 * existing entry window in sessions.php start uses (the connection is pinned to +00:00 above, and
 * PHP writes exams.start_time in UTC), so the cut-off can't drift by the server's timezone offset.
 *
 * @return array{closed: bool, cutoff: string, startTime: string, minutes: int, timezone: ?string}|null
 */
function exam_late_entry_state(PDO $pdo, string $examId, int $companyId): ?array {
    if (!exam_late_entry_ready($pdo)) {
        return null;
    }
    $minutesSql = 'GREATEST(' . LATE_ENTRY_MIN_MINUTES . ', LEAST(' . LATE_ENTRY_MAX_MINUTES
        . ', COALESCE(late_entry_minutes, ' . LATE_ENTRY_DEFAULT_MINUTES . ')))';
    $tzSql = db_column_exists($pdo, 'exams', 'timezone') ? 'timezone' : 'NULL AS timezone';
    $stmt = $pdo->prepare("SELECT start_time, {$minutesSql} AS minutes, {$tzSql},
                                  DATE_ADD(start_time, INTERVAL {$minutesSql} MINUTE) AS cutoff,
                                  (NOW(3) > DATE_ADD(start_time, INTERVAL {$minutesSql} MINUTE)) AS closed
                             FROM exams
                            WHERE id = ? AND company_id = ? AND late_entry_enabled = 1 AND start_time IS NOT NULL
                            LIMIT 1");
    $stmt->execute([$examId, $companyId]);
    $row = $stmt->fetch();
    $stmt->closeCursor();
    if (!$row) {
        return null;
    }
    return [
        'closed' => (int)$row['closed'] === 1,
        'cutoff' => (string)$row['cutoff'],
        'startTime' => (string)$row['start_time'],
        'minutes' => (int)$row['minutes'],
        'timezone' => isset($row['timezone']) && $row['timezone'] !== '' ? (string)$row['timezone'] : null,
    ];
}

/**
 * "HH:MM" of a UTC DATETIME in the exam's timezone. Exams with no stored zone use Asia/Kolkata — the
 * same default the editor and candidate page use (services/timezone.ts DEFAULT_EXAM_TIMEZONE).
 */
function exam_late_entry_clock(string $utcDatetime, ?string $timezone): string {
    try {
        $zone = new DateTimeZone($timezone !== null && $timezone !== '' ? $timezone : 'Asia/Kolkata');
    } catch (Throwable $e) {
        $zone = new DateTimeZone('Asia/Kolkata');
    }
    try {
        return (new DateTimeImmutable($utcDatetime, new DateTimeZone('UTC')))->setTimezone($zone)->format('H:i');
    } catch (Throwable $e) {
        return substr($utcDatetime, 11, 5);
    }
}

/**
 * Whether an admin has let this candidate in past the late-entry cut-off. Any one of:
 *  - an earlier attempt exists: they entered on time, and a NEW attempt only gets this far after the
 *    earlier gates in sessions.php start (COMPLETED blocks; TERMINATED / violation-blocked need an
 *    admin Renew or a granted reattempt request), so it is an admin-approved reattempt;
 *  - an admin Renew (action=reset, logged RESET/OK) made at or after the exam's start time;
 *  - a GRANTED REATTEMPT access request filed at or after the exam's start time (the late candidate's
 *    own "Request access", reviewed in Security Feed).
 * Renews and requests from before the exam started (an earlier schedule) do not count.
 *
 * @return array{waived: bool, requestStatus: ?string}
 */
function late_entry_override(PDO $pdo, int $companyId, string $examId, string $studentId, string $examStartTime): array {
    $prior = db_scalar_int($pdo, 'SELECT COUNT(*) FROM exam_sessions WHERE company_id = ? AND exam_id = ? AND student_id = ?',
        [$companyId, $examId, $studentId]);
    if ($prior > 0) {
        return ['waived' => true, 'requestStatus' => null];
    }
    $renewed = db_scalar_int($pdo, "SELECT COUNT(*) FROM exam_access_logs
                                     WHERE company_id = ? AND exam_id = ? AND student_id = ?
                                       AND action = 'RESET' AND status = 'OK' AND created_at >= ?",
        [$companyId, $examId, $studentId, $examStartTime]) > 0;
    if ($renewed) {
        return ['waived' => true, 'requestStatus' => null];
    }
    $requestStatus = null;
    try {
        $reqStmt = $pdo->prepare("SELECT status FROM exam_access_requests
                                  WHERE company_id = ? AND exam_id = ? AND student_id = ?
                                    AND request_type = 'REATTEMPT' AND requested_at >= ?
                                  ORDER BY requested_at DESC, id DESC LIMIT 1");
        $reqStmt->execute([$companyId, $examId, $studentId, $examStartTime]);
        $requestStatus = $reqStmt->fetchColumn() ?: null;
        $reqStmt->closeCursor();
    } catch (Throwable $e) {
        $requestStatus = null; // request table missing on an old database
    }
    return ['waived' => $requestStatus === 'GRANTED', 'requestStatus' => $requestStatus];
}

/**
 * Email-driven exam requests. An authorised employee (exam_requesters: one per email address, each
 * with its own security code, stored only as a password_hash) emails a filled-in template to the
 * platform mailbox; scripts/mail_intake.py hands each message to scripts/exam_request_intake.php,
 * which records it here as PENDING (or INVALID with reasons). A SUPER_ADMIN reviews, edits and
 * approves it in the Exam Requests tab, which creates the exam. Idempotent.
 */
function ensure_exam_request_schema(PDO $pdo): void {
    $pdo->exec("CREATE TABLE IF NOT EXISTS exam_requesters (
      id              BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      company_id      INT UNSIGNED NOT NULL,
      name            VARCHAR(255) NOT NULL,
      email           VARCHAR(255) NOT NULL,
      code_hash       VARCHAR(255) NOT NULL,
      code_hint       VARCHAR(16) NULL,
      status          ENUM('ACTIVE','DISABLED') NOT NULL DEFAULT 'ACTIVE',
      created_by      VARCHAR(255) NULL,
      created_at      TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at      TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      last_request_at TIMESTAMP NULL,
      PRIMARY KEY (id),
      UNIQUE KEY uq_exam_requesters_email (email),
      INDEX idx_exam_requesters_company (company_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci");
    $pdo->exec("CREATE TABLE IF NOT EXISTS exam_requests (
      id              BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      company_id      INT UNSIGNED NULL,
      requester_id    BIGINT UNSIGNED NULL,
      sender_email    VARCHAR(255) NOT NULL,
      sender_name     VARCHAR(255) NULL,
      subject         VARCHAR(512) NULL,
      message_hash    CHAR(64) NOT NULL,
      status          ENUM('PENDING','APPROVED','REJECTED','INVALID') NOT NULL DEFAULT 'PENDING',
      details_json    JSON NULL,
      students_json   JSON NULL,
      errors_json     JSON NULL,
      body_redacted   MEDIUMTEXT NULL,
      received_at     TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      reviewed_by     VARCHAR(255) NULL,
      reviewed_at     TIMESTAMP NULL,
      review_note     TEXT NULL,
      created_exam_id VARCHAR(64) NULL,
      PRIMARY KEY (id),
      UNIQUE KEY uq_exam_requests_message (message_hash),
      INDEX idx_exam_requests_status (status, received_at),
      INDEX idx_exam_requests_company (company_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci");
}

/**
 * Short exam links: "<origin>?<code>" instead of the ~170-character "<origin>/?token=<signed token>"
 * (the long link is unwieldy in WhatsApp/SMS and gets mangled by mail clients). The code is an opaque,
 * random, case-sensitive 10-char base62 handle on (exam, student, company); api/link.php swaps it for
 * the SAME signed token the long link carries (mint_exam_access_token() is deterministic), so the
 * student page then runs the unchanged ?token= flow and every server-side check still applies.
 * One code per (exam, student, company) — get-or-create, so every resend reuses the same link.
 */
function ensure_exam_short_link_schema(PDO $pdo): void {
    $pdo->exec("CREATE TABLE IF NOT EXISTS exam_short_links (
      code         VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      exam_id      VARCHAR(64) NOT NULL,
      student_id   VARCHAR(64) NOT NULL,
      company_id   INT UNSIGNED NOT NULL,
      created_at   TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      last_used_at TIMESTAMP NULL,
      use_count    INT NOT NULL DEFAULT 0,
      PRIMARY KEY (code),
      UNIQUE KEY uq_exam_short_links_target (exam_id, student_id, company_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci");
}

function exam_short_link_schema_once(PDO $pdo): void {
    static $done = false;
    if (!$done) {
        ensure_exam_short_link_schema($pdo);
        $done = true;
    }
}

function exam_short_random_code(int $length = 10): string {
    $alphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
    $code = '';
    for ($i = 0; $i < $length; $i++) {
        $code .= $alphabet[random_int(0, 61)];
    }
    return $code;
}

/**
 * Get-or-create the short code for one (exam, student, company). Race-safe: two concurrent callers
 * may both try to insert, the unique key lets exactly one win, and the loser re-reads the winner's
 * code. A (vanishingly rare) random collision on the code itself just retries with a new one.
 */
function exam_short_code(PDO $pdo, string $eid, string $sid, int $cid): string {
    exam_short_link_schema_once($pdo);
    $select = $pdo->prepare('SELECT code FROM exam_short_links WHERE exam_id = ? AND student_id = ? AND company_id = ? LIMIT 1');
    $find = static function () use ($select, $eid, $sid, $cid): ?string {
        $select->execute([$eid, $sid, $cid]);
        $code = $select->fetchColumn();
        $select->closeCursor();
        return $code !== false && $code !== null ? (string)$code : null;
    };
    $existing = $find();
    if ($existing !== null) {
        return $existing;
    }
    $insert = $pdo->prepare('INSERT INTO exam_short_links (code, exam_id, student_id, company_id) VALUES (?, ?, ?, ?)');
    for ($attempt = 0; $attempt < 6; $attempt++) {
        $code = exam_short_random_code();
        try {
            $insert->execute([$code, $eid, $sid, $cid]);
            $insert->closeCursor();
            return $code;
        } catch (PDOException $e) {
            $insert->closeCursor();
            if ((int)($e->errorInfo[1] ?? 0) !== 1062) {
                throw $e;
            }
            $existing = $find(); // someone else created this target's code first
            if ($existing !== null) {
                return $existing;
            }
            // otherwise the random code itself collided — try another
        }
    }
    throw new RuntimeException('Could not allocate a short exam link.');
}

/**
 * Bulk get-or-create for one exam: [studentId => companyId] in, [studentId => code] out. Two queries
 * per 500 students instead of two per student, for invitation batches and the Links CSV. Students
 * that still have no code after the retries are simply missing from the result (callers fall back to
 * the long ?token= link).
 */
function exam_short_codes(PDO $pdo, string $eid, array $studentCompanies): array {
    exam_short_link_schema_once($pdo);
    $codes = [];
    foreach (array_chunk($studentCompanies, 500, true) as $chunk) {
        for ($attempt = 0; $attempt < 4 && count($chunk) > 0; $attempt++) {
            $sids = array_map('strval', array_keys($chunk));
            $ph = implode(',', array_fill(0, count($sids), '?'));
            $stmt = $pdo->prepare("SELECT code, student_id, company_id FROM exam_short_links WHERE exam_id = ? AND student_id IN ($ph)");
            $stmt->execute(array_merge([$eid], $sids));
            foreach ($stmt->fetchAll() as $row) {
                $sid = (string)$row['student_id'];
                if (isset($chunk[$sid]) && (int)$chunk[$sid] === (int)$row['company_id']) {
                    $codes[$sid] = (string)$row['code'];
                    unset($chunk[$sid]);
                }
            }
            $stmt->closeCursor();
            if (count($chunk) === 0) {
                break;
            }
            // INSERT IGNORE: a row that loses a race (target already coded) or hits a code collision
            // is skipped silently, and the re-read on the next pass picks up whatever won.
            $values = [];
            $params = [];
            foreach ($chunk as $sid => $cid) {
                $values[] = '(?, ?, ?, ?)';
                array_push($params, exam_short_random_code(), $eid, (string)$sid, (int)$cid);
            }
            $ins = $pdo->prepare('INSERT IGNORE INTO exam_short_links (code, exam_id, student_id, company_id) VALUES ' . implode(',', $values));
            $ins->execute($params);
            $ins->closeCursor();
        }
    }
    return $codes;
}

/** The long, always-valid fallback link: "<origin>/?token=<signed token>". */
function exam_token_link(string $origin, string $eid, string $sid, int $cid): string {
    return rtrim($origin, '/') . '/?token=' . mint_exam_access_token($eid, $sid, $cid);
}

/**
 * The candidate's exam link: "<origin>?<code>", or — if the short code can't be created for any
 * reason — the long "<origin>/?token=..." link, so a link is always produced. Links sent in the
 * earlier "<origin>/x/<code>" form keep working (App.tsx accepts both).
 */
function exam_access_link(PDO $pdo, string $origin, string $eid, string $sid, int $cid): string {
    try {
        return rtrim($origin, '/') . '?' . exam_short_code($pdo, $eid, $sid, $cid);
    } catch (Throwable $e) {
        error_log('[short-link] falling back to token link: ' . $e->getMessage());
        return exam_token_link($origin, $eid, $sid, $cid);
    }
}

/**
 * Normalise a phone number for WhatsApp to bare international digits (e.g. "919876543210"), or null
 * when it can't be a valid number. Accepts the usual ways people type numbers: "+91 98765 43210",
 * "0091-98765-43210", "098765 43210" (national trunk 0) and a bare 10-digit number, which gets
 * $defaultCc prefixed. A number written with an explicit "+" or "00" is already international and is
 * never given the default country code. Letters (e.g. Excel's "9.18E+11") make it invalid.
 */
function normalize_mobile(?string $raw, string $defaultCc = '91'): ?string {
    if ($raw === null) {
        return null;
    }
    $value = trim($raw);
    if ($value === '' || preg_match('/^\+?[0-9\s\-().\/]+$/', $value) !== 1) {
        return null;
    }
    $international = $value[0] === '+';
    $digits = (string)preg_replace('/\D+/', '', $value);
    if (!$international && strncmp($digits, '00', 2) === 0) {
        $international = true;
        $digits = substr($digits, 2);
    } elseif (!$international && strncmp($digits, '0', 1) === 0) {
        $digits = substr($digits, 1); // a single national trunk prefix
    }
    $cc = (string)preg_replace('/\D+/', '', $defaultCc);
    if (!$international && strlen($digits) === 10 && $cc !== '') {
        $digits = $cc . $digits;
    }
    $len = strlen($digits);
    if ($len < 8 || $len > 15 || $digits[0] === '0') {
        return null;
    }
    return $digits;
}

/**
 * WhatsApp notifications (api/whatsapp.php). Adds the optional mobile columns and lets delivery_logs
 * record channel WHATSAPP. Returns which pieces are available, checked fresh (db_column_exists()
 * caches, so it can't be used to confirm a column added in this same request). Idempotent and cheap:
 * the enum is only altered when 'WHATSAPP' is missing, and appending an enum member is a
 * metadata-only change. sp_add_delivery_log still only takes EMAIL/SMS and is deliberately left
 * alone — WhatsApp rows are written with a direct INSERT (see whatsapp_log_delivery()).
 */
function ensure_whatsapp_schema(PDO $pdo): array {
    $hasColumn = static function (string $table, string $column) use ($pdo): bool {
        try {
            $stmt = $pdo->prepare("SHOW COLUMNS FROM {$table} LIKE ?");
            $stmt->execute([$column]);
            $exists = (bool)$stmt->fetch();
            $stmt->closeCursor();
            return $exists;
        } catch (Throwable $e) {
            return false;
        }
    };
    $state = ['studentsMobile' => false, 'requestersMobile' => false, 'deliveryChannel' => false];

    $state['studentsMobile'] = $hasColumn('students', 'mobile');
    if (!$state['studentsMobile']) {
        try {
            $pdo->exec('ALTER TABLE students ADD COLUMN mobile VARCHAR(20) NULL');
        } catch (Throwable $e) {
            // Best effort; re-checked below (a concurrent request may have added it first).
        }
        $state['studentsMobile'] = $hasColumn('students', 'mobile');
    }

    if (db_table_exists($pdo, 'exam_requesters')) {
        $state['requestersMobile'] = $hasColumn('exam_requesters', 'mobile');
        if (!$state['requestersMobile']) {
            try {
                $pdo->exec('ALTER TABLE exam_requesters ADD COLUMN mobile VARCHAR(20) NULL');
            } catch (Throwable $e) {
                // Best effort.
            }
            $state['requestersMobile'] = $hasColumn('exam_requesters', 'mobile');
        }
    }

    try {
        $stmt = $pdo->query("SHOW FULL COLUMNS FROM delivery_logs LIKE 'channel'");
        $col = $stmt ? $stmt->fetch() : null;
        if ($stmt) $stmt->closeCursor();
        $type = is_array($col) ? (string)($col['Type'] ?? '') : '';
        if (stripos($type, "'WHATSAPP'") !== false) {
            $state['deliveryChannel'] = true;
        } elseif (preg_match('/^enum\((.*)\)$/i', $type, $m) === 1) {
            // Keep every existing member (in order) and append WHATSAPP, with the same collation and
            // nullability, so the change stays metadata-only.
            preg_match_all("/'((?:[^']|'')*)'/", $m[1], $members);
            $list = array_map(static fn($v) => "'" . str_replace("'", "''", str_replace("''", "'", $v)) . "'", $members[1]);
            $list[] = "'WHATSAPP'";
            $collation = (string)($col['Collation'] ?? '');
            $collateSql = preg_match('/^[A-Za-z0-9_]+$/', $collation) === 1
                ? ' CHARACTER SET ' . explode('_', $collation)[0] . ' COLLATE ' . $collation
                : '';
            $nullSql = strtoupper((string)($col['Null'] ?? 'NO')) === 'YES' ? ' NULL' : ' NOT NULL';
            $sql = 'ALTER TABLE delivery_logs MODIFY channel ENUM(' . implode(',', $list) . ')' . $collateSql . $nullSql;
            try {
                $pdo->exec($sql . ', ALGORITHM=INSTANT');
            } catch (Throwable $e) {
                $pdo->exec($sql);
            }
            $state['deliveryChannel'] = true;
        }
    } catch (Throwable $e) {
        // Best effort: whatsapp_log_delivery() swallows its own failure if the enum is still missing.
    }
    return $state;
}

function ensure_company_directory_schema(PDO $pdo): void {
    try {
        $pdo->exec("CREATE TABLE IF NOT EXISTS companies (
            id            INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
            code          VARCHAR(64) NOT NULL,
            name          VARCHAR(255) NOT NULL,
            contact_name  VARCHAR(255) NULL,
            contact_email VARCHAR(255) NULL,
            status        ENUM('ACTIVE','INACTIVE') NOT NULL DEFAULT 'ACTIVE',
            notes         TEXT NULL,
            created_at    TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at    TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            UNIQUE KEY uq_companies_code (code)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci");

        $stmt = $pdo->query("SELECT COUNT(*) AS cnt FROM companies WHERE id = 1");
        $exists = $stmt ? (int)($stmt->fetch()['cnt'] ?? 0) : 0;
        if ($stmt) {
            $stmt->closeCursor();
        }
        if ($exists === 0) {
            $insert = $pdo->prepare("INSERT INTO companies (id, code, name, contact_name, contact_email, status)
                                     VALUES (1, 'default', 'Default Company', 'Platform Admin', NULL, 'ACTIVE')");
            $insert->execute();
            $insert->closeCursor();
        }
    } catch (Throwable $e) {
        // Best effort schema bootstrap.
    }
}

function list_seed_super_admin_emails(array $env): array {
    $raw = trim((string)($env['SUPER_ADMIN_EMAILS'] ?? $env['VITE_SUPER_ADMIN_EMAILS'] ?? ''));
    if ($raw === '') {
        return [];
    }
    $emails = array_filter(array_map(static fn($item) => strtolower(trim((string)$item)), explode(',', $raw)));
    return array_values(array_unique(array_filter($emails, static fn($item) => strpos($item, '@') !== false)));
}

function ensure_platform_user_schema(PDO $pdo, array $env): void {
    try {
        $pdo->exec("CREATE TABLE IF NOT EXISTS platform_users (
            id               BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
            company_id       INT UNSIGNED NULL,
            role             ENUM('SUPER_ADMIN','ADMIN','VIEWER','PROCTOR','STUDENT') NOT NULL,
            full_name        VARCHAR(255) NOT NULL,
            email            VARCHAR(255) NOT NULL,
            status           ENUM('ACTIVE','INVITED','DISABLED') NOT NULL DEFAULT 'ACTIVE',
            registration_id  VARCHAR(128) NULL,
            external_auth_id VARCHAR(128) NULL,
            password_hash    VARCHAR(255) NULL,
            password_updated_at TIMESTAMP NULL,
            notes            TEXT NULL,
            created_at       TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at       TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            UNIQUE KEY uq_platform_users_email (email),
            KEY idx_platform_users_company_role (company_id, role),
            KEY idx_platform_users_status (status)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci");

        db_add_column_if_missing($pdo, 'platform_users', 'registration_id', "VARCHAR(128) NULL AFTER status");
        db_add_column_if_missing($pdo, 'platform_users', 'external_auth_id', "VARCHAR(128) NULL AFTER registration_id");
        // Local credential store: non-super-admin staff authenticate against OUR database
        // (super admins continue to authenticate via the external LSC auth service).
        db_add_column_if_missing($pdo, 'platform_users', 'password_hash', "VARCHAR(255) NULL AFTER external_auth_id");
        db_add_column_if_missing($pdo, 'platform_users', 'password_updated_at', "TIMESTAMP NULL AFTER password_hash");
        db_add_column_if_missing($pdo, 'platform_users', 'notes', "TEXT NULL AFTER password_updated_at");

        // Ensure the role enum includes the read-only VIEWER role on already-provisioned databases.
        // Only ALTER when VIEWER is actually missing: this runs on EVERY API request, and an
        // unconditional ALTER TABLE (even a no-op one) takes an exclusive metadata lock on
        // platform_users, forces an implicit commit and is written to the binlog each time.
        $roleStmt = $pdo->query("SHOW COLUMNS FROM platform_users LIKE 'role'");
        $roleCol = $roleStmt ? $roleStmt->fetch() : null;
        if ($roleStmt) $roleStmt->closeCursor();
        $roleType = is_array($roleCol) ? (string)($roleCol['Type'] ?? '') : '';
        if ($roleType !== '' && stripos($roleType, 'VIEWER') === false) {
            $pdo->exec("ALTER TABLE platform_users MODIFY role ENUM('SUPER_ADMIN','ADMIN','VIEWER','PROCTOR','STUDENT') NOT NULL");
        }

        foreach (list_seed_super_admin_emails($env) as $email) {
            $seed = $pdo->prepare("INSERT INTO platform_users (company_id, role, full_name, email, status)
                                   SELECT NULL, 'SUPER_ADMIN', ?, ?, 'ACTIVE'
                                   FROM DUAL
                                   WHERE NOT EXISTS (SELECT 1 FROM platform_users WHERE email = ? LIMIT 1)");
            $seed->execute([
                humanize_identifier(strtok($email, '@') ?: 'Super Admin'),
                $email,
                $email,
            ]);
            $seed->closeCursor();
        }
    } catch (Throwable $e) {
        // Best effort schema bootstrap.
    }
}

set_error_handler(function (int $severity, string $message, string $file, int $line): void {
    if (!(error_reporting() & $severity)) {
        return;
    }
    throw new ErrorException($message, 0, $severity, $file, $line);
});

set_exception_handler(function (Throwable $e): void {
    // The raw message is logged server-side only. Echoing it leaked SQL/schema details and data
    // values (e.g. "SQLSTATE[23000] ... Duplicate entry 'x@y.com' for key ...") to the browser,
    // where several admin screens render the error body verbatim. The `ref` ties the generic
    // response to the log line.
    $ref = bin2hex(random_bytes(4));
    error_log(sprintf('[proctor-api %s] %s: %s in %s:%d', $ref, get_class($e), $e->getMessage(), $e->getFile(), $e->getLine()));
    if ($e instanceof PDOException && (string)$e->getCode() === '23000') {
        $driverCode = (int)($e->errorInfo[1] ?? 0);
        if ($driverCode === 1062) {
            json_response(['error' => 'A record with the same unique value already exists.', 'ref' => $ref], 409);
        }
        if ($driverCode === 1451 || $driverCode === 1452) {
            json_response(['error' => 'This change conflicts with related records.', 'ref' => $ref], 409);
        }
    }
    json_response([
        'error' => 'Server error.',
        'ref' => $ref,
    ], 500);
});

function audit_log(PDO $pdo, array $entry): void {
    try {
        $companyId = $entry['companyId'] ?? get_company_id($entry['payload'] ?? null);
        if ($companyId === null || $companyId <= 0) {
            return;
        }
        $actorRole = strtoupper((string)($entry['actorRole'] ?? 'SYSTEM'));
        if ($actorRole === 'SUPER_ADMIN') {
            // Keep audit writes compatible with older stored procedures that only accept ADMIN.
            $actorRole = 'ADMIN';
        }
        $actorId = $entry['actorId'] ?? null;
        $action = $entry['action'] ?? 'UNKNOWN';
        $targetType = $entry['targetType'] ?? null;
        $targetId = $entry['targetId'] ?? null;
        $message = $entry['message'] ?? null;
        $metadata = $entry['metadata'] ?? null;
        $ipAddress = $_SERVER['REMOTE_ADDR'] ?? null;
        $userAgent = $_SERVER['HTTP_USER_AGENT'] ?? null;

        $metadataJson = null;
        if (is_array($metadata) || is_object($metadata)) {
            $metadataJson = json_encode($metadata);
        } elseif (is_string($metadata)) {
            $metadataJson = $metadata;
        }

        // The routine's VARCHAR params are strict: an over-long value (e.g. a >512-char in-app
        // browser user agent, or a long email as actor id) made the whole CALL fail and the audit row
        // was silently dropped. Clip to the column widths instead.
        $clip = static function ($value, int $max) {
            if ($value === null) return null;
            $value = (string)$value;
            return function_exists('mb_substr') ? mb_substr($value, 0, $max) : substr($value, 0, $max);
        };
        $actorId = $clip($actorId, 64);
        $action = $clip($action, 64);
        $targetType = $clip($targetType, 64);
        $targetId = $clip($targetId, 64);
        $ipAddress = $clip($ipAddress, 64);
        $userAgent = $clip($userAgent, 512);

        // The live sp_add_audit's p_actor_role is ENUM('ADMIN','STUDENT','SYSTEM') (created under
        // STRICT_TRANS_TABLES), so every PROCTOR-attributed write (violation review, access-request
        // review, ...) errored inside the CALL and was swallowed below — audit_logs holds zero
        // PROCTOR rows. audit_logs.actor_role itself does accept PROCTOR, so roles the routine can't
        // take are written with the same INSERT the routine performs.
        if (!in_array($actorRole, ['ADMIN', 'STUDENT', 'SYSTEM'], true)) {
            $stmt = $pdo->prepare('INSERT INTO audit_logs (company_id, actor_role, actor_id, action, target_type, target_id, message, metadata, ip_address, user_agent)
                                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
            $stmt->execute([
                $companyId,
                $actorRole,
                $actorId,
                $action,
                $targetType,
                $targetId,
                $message,
                $metadataJson,
                $ipAddress,
                $userAgent
            ]);
            $stmt->closeCursor();
            return;
        }

        $stmt = $pdo->prepare('CALL sp_add_audit(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
        $stmt->execute([
            $companyId,
            $actorRole,
            $actorId,
            $action,
            $targetType,
            $targetId,
            $message,
            $metadataJson,
            $ipAddress,
            $userAgent
        ]);
        while ($stmt->nextRowset()) {}
        $stmt->closeCursor();
    } catch (Throwable $e) {
        // Best-effort audit logging; ignore failures.
    }
}

require_once __DIR__ . '/_schema.php';

$env = load_env_files(ENV_PATHS);
// Expose the loaded env to helper functions (pg_env / token signing) that run without $env in scope.
$GLOBALS['__pg_env'] = $env;
// Force a single, deterministic timezone for ALL server-side time handling.
// PHP and MySQL must agree: exam start/end windows are written by PHP (ms_to_datetime)
// while session start/end and audit timestamps are written by MySQL NOW()/NOW(3).
// If the two clocks disagree (e.g. PHP in UTC but MySQL SYSTEM tz = Asia/Kolkata),
// timestamps drift by the tz offset and exam windows appear to open/close at the wrong
// time. We standardise on UTC everywhere; the frontend localises for display.
date_default_timezone_set('UTC');
$dbHost = $env['MYSQL_HOST'] ?? '127.0.0.1';
$dbPort = $env['MYSQL_PORT'] ?? '3306';
$dbName = $env['MYSQL_DATABASE'] ?? 'proctorguard';
$dbUser = $env['MYSQL_USER'] ?? 'root';
$dbPass = $env['MYSQL_PASSWORD'] ?? '';

/**
 * Connect, retrying a transient failure (MySQL restarting, max_connections momentarily reached, a
 * socket hiccup). CLI workers/cron: 3 attempts with backoff (0.5 s, 1 s). Web: one quick retry after
 * 150 ms, so a request never holds a PHP-FPM worker for long. Every failed attempt is logged with the
 * driver's error code and message (never the password) — this used to be swallowed, which is why the
 * cron logs only ever said "Database connection failed". Clients get the same JSON error as before.
 */
function pg_db_connect(string $host, string $port, string $name, string $user, string $pass): ?PDO {
    $isCli = PHP_SAPI === 'cli';
    $attempts = $isCli ? 3 : 2;
    $dsn = "mysql:host={$host};port={$port};dbname={$name};charset=utf8mb4";
    for ($attempt = 1; $attempt <= $attempts; $attempt++) {
        try {
            $pdo = new PDO($dsn, $user, $pass, [
                PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
                PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
                // Connect timeout (seconds). The default is PHP's default_socket_timeout (60 s): a dead
                // database would park every PHP-FPM worker for a minute.
                PDO::ATTR_TIMEOUT => $isCli ? 10 : 5,
            ]);
            // One round trip for both session settings (was two statements). Pin the connection
            // timezone to UTC so NOW()/NOW(3) (used for exam_sessions start_time/end_time and audit
            // logs) line up with the UTC wall-clock that PHP writes for exam start_time/end_time.
            // Without this, MySQL would fall back to its SYSTEM timezone and diverge from PHP.
            $pdo->exec("SET NAMES utf8mb4 COLLATE utf8mb4_general_ci, time_zone = '+00:00'");
            if ($attempt > 1) {
                error_log(sprintf('[proctor-db] connected to %s:%s/%s on attempt %d/%d', $host, $port, $name, $attempt, $attempts));
            }
            return $pdo;
        } catch (Throwable $e) {
            $code = $e instanceof PDOException && isset($e->errorInfo[1]) ? (string)$e->errorInfo[1] : (string)$e->getCode();
            $message = $e->getMessage();
            if ($pass !== '') {
                $message = str_replace($pass, '***', $message);
            }
            error_log(sprintf('[proctor-db] connect attempt %d/%d to %s:%s/%s as %s failed: %s [%s] %s',
                $attempt, $attempts, $host, $port, $name, $user, get_class($e), $code, $message));
            if ($attempt < $attempts) {
                usleep($isCli ? 500000 * (2 ** ($attempt - 1)) : 150000);
            }
        }
    }
    return null;
}

// PG_BOOTSTRAP_NO_DB: set by an endpoint before including this file for a request that never touches
// the database (live.php mode=frame: a signed URL whose file path is derived from the URL itself).
// $pdo is then null and no connection is opened.
$pdo = defined('PG_BOOTSTRAP_NO_DB')
    ? null
    : pg_db_connect((string)$dbHost, (string)$dbPort, (string)$dbName, (string)$dbUser, (string)$dbPass);
if ($pdo === null && !defined('PG_BOOTSTRAP_NO_DB')) {
    if (PHP_SAPI === 'cli') {
        // Same body as the web response, but a non-zero exit so cron / deploy scripts see the failure.
        echo json_encode(['error' => 'Database connection failed.']), PHP_EOL;
        exit(1);
    }
    json_response(['error' => 'Database connection failed.'], 500);
}

// Schema checks run once per deploy (scripts/migrate.php), not per request — see api/_schema.php.
// scripts/migrate.php defines PG_SCHEMA_MIGRATE_CLI and runs everything itself.
if ($pdo instanceof PDO && !defined('PG_SCHEMA_MIGRATE_CLI')) {
    pg_schema_ensure_current($pdo, $env);
    if (!pg_schema_is_current()) {
        // Gate switched off (PG_SCHEMA_GATE=0) or the migration lock was busy: the pre-gating behaviour.
        pg_schema_core($pdo, $env);
    }
}
