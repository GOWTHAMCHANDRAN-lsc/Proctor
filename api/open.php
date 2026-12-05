<?php
declare(strict_types=1);

/**
 * Public email-open pixel: GET api/open.php?t=<token> → always a 43-byte transparent GIF.
 *
 * Embedded at the end of exam invitation / reminder emails (api/email_tracking.php). No auth, no
 * cookies, nothing about the recipient in the URL. The image is sent FIRST (and the connection closed
 * under PHP-FPM); only then, best effort, is the open stamped on the email_messages row — so a slow or
 * unavailable database can never delay or break the image, and the client never sees an error.
 *
 * Deliberately does NOT include _bootstrap.php: that runs a dozen schema checks per request, which
 * an image hit does not need. This reads only the MYSQL_* / SESSION_SECRET keys from .env and does
 * at most one indexed single-row UPDATE.
 *
 * Abuse limits, all per token and inside that one UPDATE (no rate-limit table): malformed or
 * badly-signed tokens never reach the database; repeat hits within 30 s are not counted; open_count
 * stops at 1000. Unknown tokens simply update nothing.
 */

require_once __DIR__ . '/email_tracking.php';

const OPEN_PIXEL_GIF_B64 = 'R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw=='; // 43 bytes, index 0 transparent
const OPEN_DEBOUNCE_SECONDS = 30;
const OPEN_MAX_COUNT = 1000;

ini_set('display_errors', '0');

$gif = base64_decode(OPEN_PIXEL_GIF_B64);
header('Content-Type: image/gif');
header('Content-Length: ' . strlen($gif));
header('Cache-Control: no-store, no-cache, must-revalidate, max-age=0, private');
header('Pragma: no-cache');
header('Expires: Thu, 01 Jan 1970 00:00:00 GMT');
header('X-Content-Type-Options: nosniff');
header('Referrer-Policy: no-referrer');
header('X-Robots-Tag: noindex, nofollow');
http_response_code(200);

$method = strtoupper((string)($_SERVER['REQUEST_METHOD'] ?? 'GET'));
if ($method !== 'HEAD') {
    echo $gif;
}
if (function_exists('fastcgi_finish_request')) {
    fastcgi_finish_request();
} else {
    while (ob_get_level() > 0) {
        @ob_end_flush();
    }
    flush();
}

// Only a real GET counts (HEAD / prefetch probes do not).
if ($method !== 'GET') {
    exit;
}
$token = isset($_GET['t']) && is_string($_GET['t']) ? $_GET['t'] : '';

/** The few .env keys this endpoint needs (same file and parsing as _bootstrap.php's load_env_file). */
function open_env(): array {
    $wanted = ['MYSQL_HOST' => 1, 'MYSQL_PORT' => 1, 'MYSQL_DATABASE' => 1, 'MYSQL_USER' => 1, 'MYSQL_PASSWORD' => 1, 'SESSION_SECRET' => 1];
    $env = [];
    $path = __DIR__ . '/../.env';
    if (!is_readable($path)) {
        return $env;
    }
    foreach (file($path, FILE_IGNORE_NEW_LINES | FILE_SKIP_EMPTY_LINES) ?: [] as $line) {
        $line = trim($line);
        if ($line === '' || $line[0] === '#') {
            continue;
        }
        $parts = explode('=', $line, 2);
        if (count($parts) !== 2 || !isset($wanted[trim($parts[0])])) {
            continue;
        }
        $value = trim($parts[1]);
        if ($value !== '' && $value[0] === '"' && substr($value, -1) === '"') {
            $value = substr($value, 1, -1);
        }
        $env[trim($parts[0])] = $value;
    }
    return $env;
}

try {
    if (preg_match('/^[A-Za-z0-9_-]{22}$/D', $token) !== 1) {
        exit;
    }
    $env = open_env();
    if (!email_track_token_valid($token, (string)($env['SESSION_SECRET'] ?? ''))) {
        exit;
    }
    $pdo = new PDO(
        sprintf('mysql:host=%s;port=%s;dbname=%s;charset=utf8mb4', $env['MYSQL_HOST'] ?? '127.0.0.1', $env['MYSQL_PORT'] ?? '3306', $env['MYSQL_DATABASE'] ?? 'proctorguard'),
        (string)($env['MYSQL_USER'] ?? 'root'),
        (string)($env['MYSQL_PASSWORD'] ?? ''),
        [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION, PDO::ATTR_TIMEOUT => 3]
    );
    $pdo->exec("SET time_zone = '+00:00'"); // same UTC clock as every other writer
    try {
        $stmt = $pdo->prepare('UPDATE email_messages
                                  SET first_opened_at = COALESCE(first_opened_at, NOW()),
                                      open_count = open_count + 1,
                                      last_opened_at = NOW()
                                WHERE token = ?
                                  AND open_count < ' . OPEN_MAX_COUNT . '
                                  AND (last_opened_at IS NULL OR last_opened_at < NOW() - INTERVAL ' . OPEN_DEBOUNCE_SECONDS . ' SECOND)');
        $stmt->execute([$token]);
    } catch (PDOException $e) {
        if ((string)$e->getCode() === '42S02') {
            ensure_email_tracking_schema($pdo); // table missing: create it; nothing to count yet
        } else {
            throw $e;
        }
    }
} catch (Throwable $e) {
    error_log('[open] ' . $e->getMessage());
}
exit;
