// k6 candidate scenario: one VU = one candidate sitting the exam once.
//   start -> load paper -> every 30 s save_progress (full first, then deltas, full every 6th)
//   -> live PUSH every 5 s -> a violation every 60-120 s -> complete.
//
//   k6 run -e BASE_URL=https://staging.example -e CANDIDATES=./candidates.json \
//          -e VUS=1000 -e RAMP_SECONDS=600 -e EXAM_SECONDS=1800 loadtest/candidate.js
//
// Only against a test exam on a test environment (see README.md). Not run as part of the build.
import http from 'k6/http';
import { check, sleep } from 'k6';
import { SharedArray } from 'k6/data';
import { Trend, Counter, Rate } from 'k6/metrics';
import encoding from 'k6/encoding';

const BASE = (__ENV.BASE_URL || 'http://localhost').replace(/\/+$/, '');
const API = `${BASE}/api`;
const VUS = Number(__ENV.VUS || 100);
const RAMP_SECONDS = Number(__ENV.RAMP_SECONDS || 300);   // candidates arrive spread over this window
const EXAM_SECONDS = Number(__ENV.EXAM_SECONDS || 1800);  // time each candidate spends in the exam
const SAVE_EVERY_S = Number(__ENV.SAVE_EVERY_S || 30);
const PUSH_EVERY_S = Number(__ENV.PUSH_EVERY_S || 5);
const VIOLATION_MIN_S = 60;
const VIOLATION_MAX_S = 120;
const SNAPSHOT_KB = Number(__ENV.SNAPSHOT_KB || 150);     // evidence image size (real ones: ~100-250 KB)
const FRAME_KB = Number(__ENV.FRAME_KB || 12);            // live wall frame size

const candidates = new SharedArray('candidates', () => JSON.parse(open(__ENV.CANDIDATES || './candidates.json')));

export const options = {
  scenarios: {
    candidates: {
      executor: 'per-vu-iterations',
      vus: Math.min(VUS, candidates.length),
      iterations: 1,
      maxDuration: `${RAMP_SECONDS + EXAM_SECONDS + 600}s`,
    },
  },
  thresholds: {
    'http_req_failed{kind:core}': ['rate<0.01'],
    'http_req_duration{name:start}': ['p(95)<2000'],
    'http_req_duration{name:save_progress}': ['p(95)<800', 'p(99)<2000'],
    'http_req_duration{name:push}': ['p(95)<500', 'p(99)<1500'],
    'http_req_duration{name:violation}': ['p(95)<1500'],
    'http_req_duration{name:complete}': ['p(95)<3000'],
    candidate_completed: ['rate>0.99'],
  },
};

const completed = new Rate('candidate_completed');
const saveSkipped = new Counter('save_progress_not_saved');
const deltaSaves = new Counter('save_progress_delta');
const pushWatched = new Counter('push_watched');
const saveBytes = new Trend('save_progress_body_bytes');

// Synthetic JPEG-looking payload: FF D8 FF E0 header + filler. The server only checks the magic and size.
function fakeJpeg(kb) {
  const bytes = new Uint8Array(kb * 1024);
  bytes.set([0xff, 0xd8, 0xff, 0xe0]);
  for (let i = 4; i < bytes.length; i++) bytes[i] = (i * 31) & 0xff;
  return 'data:image/jpeg;base64,' + encoding.b64encode(bytes.buffer, 'std');
}
const FRAME = fakeJpeg(FRAME_KB);
const SNAPSHOT = fakeJpeg(SNAPSHOT_KB);

function headers(c) {
  return {
    'Content-Type': 'application/json',
    'X-Company-Id': String(c.companyId),
    'X-Exam-Token': c.token,
  };
}

function post(c, path, body, name) {
  return http.post(`${API}/${path}`, JSON.stringify(body), { headers: headers(c), tags: { name, kind: 'core' } });
}

function collectQuestionIds(exam) {
  const ids = [];
  (exam.questions || []).forEach(q => ids.push(q.id));
  (exam.sections || []).forEach(s => (s.questions || []).forEach(q => ids.push(q.id)));
  return Array.from(new Set(ids));
}

export default function () {
  const c = candidates[(__VU - 1) % candidates.length];
  // Spread arrivals over the ramp window (VU 1 first, the last VU at RAMP_SECONDS).
  sleep(((__VU - 1) / Math.max(1, VUS - 1)) * RAMP_SECONDS);

  const start = post(c, 'sessions.php', {
    action: 'start', examId: c.examId, studentId: c.studentId, companyId: c.companyId,
    accessToken: c.token,
    deviceFingerprint: `k6-${c.studentId}`,
    deviceMetadata: { userAgent: 'k6', platform: 'loadtest' },
    geoLocation: { label: 'Load test', lat: 12.97, lng: 77.59, accuracy: 50 },
  }, 'start');
  const sessionId = start.json('sessionId');
  if (!check(start, { 'start ok': r => r.status === 200 && !!sessionId })) {
    completed.add(false);
    return;
  }

  const examRes = http.get(`${API}/exams.php`, { headers: headers(c), tags: { name: 'exam_load', kind: 'core' } });
  check(examRes, { 'exam loaded': r => r.status === 200 });
  const exam = (examRes.json('exams') || [])[0] || {};
  const questionIds = collectQuestionIds(exam);

  const answers = {};
  const times = {};
  let ackAnswers = null;
  let ackTimes = {};
  let serverDelta = false;
  let saveCount = 0;
  let nextSave = SAVE_EVERY_S;
  let nextPush = 0;
  let nextViolation = VIOLATION_MIN_S + Math.random() * (VIOLATION_MAX_S - VIOLATION_MIN_S);
  let watched = false;

  for (let t = 0; t < EXAM_SECONDS; ) {
    // The candidate answers roughly one question every ~45 s and the timer ticks on the current one.
    if (questionIds.length > 0) {
      const q = questionIds[Math.floor(t / 45) % questionIds.length];
      times[q] = (times[q] || 0) + 1;
      if (Math.random() < 1 / 45) answers[q] = Math.floor(Math.random() * 4);
    }

    if (t >= nextPush) {
      const r = post(c, 'live.php', {
        action: 'PUSH', companyId: c.companyId, sessionId, examId: c.examId, studentId: c.studentId,
        image: FRAME,
        status: { faceCount: 1, gazeAway: false, eyesClosed: false, mouthOpen: false, phone: false, multipleFaces: false, riskScore: 5, riskLevel: 'low' },
      }, 'push');
      check(r, { 'push ok': x => x.status === 200 });
      watched = r.status === 200 && r.json('watched') === true;
      if (watched) pushWatched.add(1);
      const idle = r.status === 200 && typeof r.json('idleMs') === 'number' ? r.json('idleMs') / 1000 : PUSH_EVERY_S;
      nextPush = t + (watched ? 0.4 : idle);
    }

    if (t >= nextSave) {
      saveCount += 1;
      const full = !serverDelta || ackAnswers === null || saveCount % 6 === 0;
      const snap = JSON.parse(JSON.stringify(answers));
      const timesSnap = Object.assign({}, times);
      let body;
      if (full) {
        body = { answers: snap, questionIds, questionTimes: timesSnap };
      } else {
        const changed = {};
        Object.keys(snap).forEach(k => { if (JSON.stringify(snap[k]) !== JSON.stringify(ackAnswers[k])) changed[k] = snap[k]; });
        const changedTimes = {};
        Object.keys(timesSnap).forEach(k => { if (ackTimes[k] !== timesSnap[k]) changedTimes[k] = timesSnap[k]; });
        body = { answers: changed, questionTimes: changedTimes, answersMode: 'delta' };
        deltaSaves.add(1);
      }
      const payload = Object.assign({ action: 'save_progress', examId: c.examId, studentId: c.studentId, companyId: c.companyId }, body);
      if (exam.candidateView) payload.answerSpace = 'candidate-v1';
      saveBytes.add(JSON.stringify(payload).length);
      const r = post(c, 'sessions.php', payload, 'save_progress');
      check(r, { 'save ok': x => x.status === 200 });
      if (r.status === 200 && r.json('saved') === true) {
        ackAnswers = snap;
        ackTimes = timesSnap;
        serverDelta = r.json('delta') === true;
      } else {
        saveSkipped.add(1);
      }
      nextSave = t + SAVE_EVERY_S;
    }

    if (t >= nextViolation) {
      const r = post(c, 'violations.php', {
        examId: c.examId, studentId: c.studentId, companyId: c.companyId, sessionId,
        violation: {
          type: 'TAB_SWITCH', category: 'browser', confidence: 0.9,
          description: 'k6 load test event',
          timestamp: Date.now(),
          snapshot: SNAPSHOT,
          // Never counts toward a violation limit, so the load test can't terminate an attempt.
          metadata: { countsTowardLimit: false, loadTest: true },
        },
      }, 'violation');
      check(r, { 'violation saved': x => x.status === 200 && x.json('saved') === 1 });
      nextViolation = t + VIOLATION_MIN_S + Math.random() * (VIOLATION_MAX_S - VIOLATION_MIN_S);
    }

    const step = watched ? 0.4 : 1;
    sleep(step);
    t += step;
  }

  const completeBody = {
    action: 'complete', examId: c.examId, studentId: c.studentId, companyId: c.companyId,
    answers: answers, questionIds: questionIds, questionTimes: times,
  };
  if (exam.candidateView) completeBody.answerSpace = 'candidate-v1';
  const done = post(c, 'sessions.php', completeBody, 'complete');
  const ok = check(done, { 'complete ok': r => r.status === 200 && r.json('ok') === true });
  completed.add(ok);
  post(c, 'live.php', { action: 'STOP', companyId: c.companyId, sessionId }, 'live_stop');
}
