# Load test: 1,000 simultaneous candidates

k6 scripts for the exam-day load on the single VPS (8 cores, 31 GB, PHP-FPM + MySQL 8 + nginx).
They are not part of the build and must never be pointed at production data.

| File | What it does |
| --- | --- |
| `make_candidates.php` | Lists the students assigned to a test exam and mints their signed exam tokens into `candidates.json` (read-only on the DB). |
| `candidate.js` | One VU = one candidate: `start` → load the paper → `save_progress` every 30 s (full first, then deltas, full every 6th) → live `PUSH` every 5 s (or the server's `idleMs`; 400 ms while a proctor watches) → one violation (150 KB evidence image, `countsTowardLimit: false`) every 60-120 s → `complete` → `STOP`. |
| `proctor.js` | Staff load: live wall (paged roster every 3 s, changed tile frames, a focused candidate for 10 s every 20-40 s with WATCH pings and 400 ms frames) + Monitoring (`view=recent` every 30 s) + violations feed without images every 15 s. |

## Setup (test environment only)

1. A staging copy of the app with `scripts/migrate.php` run (marker current, indexes present).
   Check: `php scripts/migrate.php --status` exits 0.
2. A test company with a test exam: 30-40 MCQ questions, duration ≥ 60 min, window open for the
   whole run, `reconnectLimit` ≥ 1, assigned to 1,000 test students (a batch is easiest).
3. `php loadtest/make_candidates.php <examId> <companyId> 1000 > loadtest/candidates.json`
4. A PROCTOR test account; copy its token (`pg_admin_auth.token` in the browser's localStorage after
   signing in on the test site) into `AUTH_TOKEN`.
5. Run k6 from a separate machine (not the VPS) with enough bandwidth: 1,000 candidates push
   ~1,000 × 12 KB / 5 s ≈ 2.4 MB/s of frames plus evidence uploads.
6. Every run creates real attempts, violations and files under `storage/evidence` and `storage/live`
   for the test students. Reset between runs: a fresh test exam (or Renew via Monitoring).

## Ramp plan

Run each step, stop at the first one that fails the criteria below, fix, repeat.

| Step | Candidates (`VUS`) | `RAMP_SECONDS` | `EXAM_SECONDS` | Proctors | Purpose |
| --- | --- | --- | --- | --- | --- |
| 1 smoke | 20 | 60 | 300 | 1 | Scripts and data work end to end; every attempt completes. |
| 2 | 250 | 300 | 1200 | 3 | Baseline latencies; DB/CPU headroom. |
| 3 | 500 | 300 | 1800 | 5 | Half load. |
| 4 | 1000 | 600 | 1800 | 10 | Target load, staggered arrival (realistic). |
| 5 spike | 1000 | 60 | 1200 | 10 | Everyone starts within a minute (exam start bell). |
| 6 soak | 1000 | 600 | 3600 | 10 | 1 h at target: memory, disk growth, connection leaks. |

```
k6 run -e BASE_URL=https://staging.example -e CANDIDATES=loadtest/candidates.json \
       -e VUS=1000 -e RAMP_SECONDS=600 -e EXAM_SECONDS=1800 loadtest/candidate.js
k6 run -e BASE_URL=https://staging.example -e AUTH_TOKEN=... -e COMPANY_ID=7 \
       -e PROCTORS=10 -e DURATION=40m loadtest/proctor.js
```

Start the proctor run at the same time as the candidate run.

## Pass criteria (step 4-6)

k6 thresholds (built into the scripts; the run exits non-zero when one fails):

- HTTP errors < 1 % on every candidate and staff call (`http_req_failed`).
- p95: `start` < 2 s, `save_progress` < 800 ms (p99 < 2 s), `push` < 500 ms (p99 < 1.5 s),
  `violation` < 1.5 s, `complete` < 3 s; wall < 700 ms, frame < 150 ms, WATCH < 300 ms,
  Monitoring recent < 1.5 s, violations feed < 1.5 s.
- ≥ 99 % of candidates complete (`candidate_completed`).

On the server, sampled every 10 s during the run:

- CPU < 75 % average, load average < 8; no swap use.
- PHP-FPM: `listen queue` stays 0 (status page), `max children reached` does not increase.
- MySQL: `Threads_running` < 32 most of the time; `Threads_connected` < 80 % of `max_connections`;
  no `Aborted_connects` growth; slow query log (long_query_time = 1) has no entries from the hot
  endpoints; `SHOW ENGINE INNODB STATUS` shows no lock waits on `exam_sessions`/`session_answers`.
- The PHP error log has no `[proctor-db]` connect failures and no `[proctor-schema]` lines
  (a `[proctor-schema]` line during the run means the schema marker was stale — run migrate.php).
- After the run: every test attempt is `COMPLETED` with a score equal to a re-grade of its stored
  answers (`results.php` totals match), no attempt was terminated, and the evidence count equals the
  number of violations sent.

Useful while it runs:

```
mysql -e "SHOW GLOBAL STATUS WHERE Variable_name IN ('Threads_running','Threads_connected','Questions','Slow_queries')"
curl -s http://127.0.0.1/fpm-status   # if pm.status_path is enabled
```

`Questions` per second divided by requests per second is the statements-per-request figure; with the
schema marker current it should be ≈ 5-12 (save_progress) and ≈ 3 (PUSH).
