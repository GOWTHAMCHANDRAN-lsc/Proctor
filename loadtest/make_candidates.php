<?php
declare(strict_types=1);

/**
 * Build loadtest/candidates.json for k6: one entry per student assigned to a TEST exam, with the
 * candidate's signed exam token (the same token the invitation link carries). Read-only on the DB.
 *
 *   php loadtest/make_candidates.php <examId> <companyId> [limit] > loadtest/candidates.json
 *
 * Use a dedicated test company / exam with dedicated test students — every run creates real attempts,
 * violations and evidence files for them. Never point this at a live exam.
 */

if (PHP_SAPI !== 'cli') {
    http_response_code(404);
    exit;
}
if (!isset($_SERVER['REQUEST_METHOD'])) {
    $_SERVER['REQUEST_METHOD'] = 'CLI';
}
require __DIR__ . '/../api/_bootstrap.php';

$examId = (string)($argv[1] ?? '');
$companyId = (int)($argv[2] ?? 0);
$limit = max(1, (int)($argv[3] ?? 1000));
if ($examId === '' || $companyId <= 0) {
    fwrite(STDERR, "usage: php loadtest/make_candidates.php <examId> <companyId> [limit]\n");
    exit(1);
}

$stmt = $pdo->prepare("SELECT DISTINCT s.id
                         FROM students s
                         LEFT JOIN exam_assignments ea ON ea.student_id = s.id AND ea.exam_id = ?
                         LEFT JOIN student_batches sb ON sb.student_id = s.id
                         LEFT JOIN exam_batch_assignments eba ON eba.batch_id = sb.batch_id AND eba.exam_id = ?
                        WHERE s.company_id = ? AND (ea.student_id IS NOT NULL OR eba.batch_id IS NOT NULL)
                        ORDER BY s.id
                        LIMIT {$limit}");
$stmt->execute([$examId, $examId, $companyId]);
$out = [];
foreach ($stmt->fetchAll() as $row) {
    $sid = (string)$row['id'];
    $out[] = [
        'examId' => $examId,
        'studentId' => $sid,
        'companyId' => $companyId,
        'token' => mint_exam_access_token($examId, $sid, $companyId),
    ];
}
fwrite(STDERR, count($out) . " candidates\n");
echo json_encode($out, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES), "\n";
