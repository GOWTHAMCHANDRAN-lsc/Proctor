// k6 proctor scenario: staff screens open during a big exam.
//   Live wall: paged roster every 3 s + the visible tiles' frames when they change; every ~30 s one
//   candidate is opened for 10 s (WATCH ping every 2 s, frame every 400 ms).
//   Monitoring: sessions.php?view=recent every 30 s. Dashboard/Security feed: violations (no images)
//   every 15 s.
//
//   k6 run -e BASE_URL=https://staging.example -e AUTH_TOKEN=<staff token> -e COMPANY_ID=7 \
//          -e PROCTORS=10 -e DURATION=40m loadtest/proctor.js
//
// AUTH_TOKEN: the X-Auth-Token of a PROCTOR/ADMIN test account (sign in on the test site and copy
// pg_admin_auth.token from localStorage). The script never handles passwords.
import http from 'k6/http';
import { check, sleep } from 'k6';

const BASE = (__ENV.BASE_URL || 'http://localhost').replace(/\/+$/, '');
const API = `${BASE}/api`;
const PROCTORS = Number(__ENV.PROCTORS || 5);
const DURATION = __ENV.DURATION || '30m';

export const options = {
  scenarios: {
    wall: { executor: 'constant-vus', vus: PROCTORS, duration: DURATION, exec: 'wall' },
    monitoring: { executor: 'constant-vus', vus: Math.max(1, Math.ceil(PROCTORS / 2)), duration: DURATION, exec: 'monitoring' },
  },
  thresholds: {
    'http_req_failed{kind:staff}': ['rate<0.01'],
    'http_req_duration{name:wall}': ['p(95)<700'],
    'http_req_duration{name:frame}': ['p(95)<150'],
    'http_req_duration{name:watch}': ['p(95)<300'],
    'http_req_duration{name:monitoring_recent}': ['p(95)<1500'],
    'http_req_duration{name:violations_feed}': ['p(95)<1500'],
  },
};

const headers = {
  'Content-Type': 'application/json',
  'X-Auth-Token': __ENV.AUTH_TOKEN || '',
  'X-Company-Id': String(__ENV.COMPANY_ID || ''),
};

const abs = url => (url.startsWith('http') ? url : `${BASE}${url.startsWith('/') ? '' : '/api/'}${url}`);

export function wall() {
  const seen = {}; // sessionId -> updatedAt of the frame already fetched
  let focus = null;
  let focusUntil = 0;
  let nextFocusAt = Date.now() + 10000 + Math.random() * 20000;
  let nextRoster = 0;
  let nextWatch = 0;
  const page = 1 + Math.floor(Math.random() * 3); // proctors look at different pages

  const end = Date.now() + 300000; // one iteration = 5 minutes of a wall left open
  while (Date.now() < end) {
    const now = Date.now();
    if (now >= nextRoster) {
      const q = `mode=wall&paged=1&page=${page}&pageSize=12&examId=ALL&flagged=0&q=${focus ? `&focus=${focus.sessionId}` : ''}`;
      const r = http.get(`${API}/live.php?${q}`, { headers, tags: { name: 'wall', kind: 'staff' } });
      check(r, { 'wall ok': x => x.status === 200 });
      const live = r.status === 200 ? (r.json('live') || []) : [];
      live.forEach(item => {
        if (seen[item.sessionId] === item.updatedAt) return; // unchanged tile: browser cache
        seen[item.sessionId] = item.updatedAt;
        const f = http.get(`${abs(item.frameUrl)}&_t=${item.updatedAt}`, { tags: { name: 'frame', kind: 'staff' } });
        check(f, { 'frame ok': x => x.status === 200 || x.status === 404 });
      });
      if (!focus && now >= nextFocusAt && live.length > 0) {
        focus = live[Math.floor(Math.random() * live.length)];
        focusUntil = now + 10000;
      }
      nextRoster = now + 3000;
    }

    if (focus) {
      if (now >= nextWatch) {
        const w = http.post(`${API}/live.php`, JSON.stringify({ action: 'WATCH', sessionId: focus.sessionId }), { headers, tags: { name: 'watch', kind: 'staff' } });
        check(w, { 'watch ok': x => x.status === 200 });
        nextWatch = now + 2000;
      }
      http.get(`${abs(focus.frameUrl)}&_t=${now}`, { tags: { name: 'frame', kind: 'staff' } });
      if (now >= focusUntil) {
        focus = null;
        nextFocusAt = now + 20000 + Math.random() * 20000;
      }
      sleep(0.4);
    } else {
      sleep(0.5);
    }
  }
}

export function monitoring() {
  const r = http.get(`${API}/sessions.php?view=recent&limit=500`, { headers, tags: { name: 'monitoring_recent', kind: 'staff' } });
  check(r, { 'recent ok': x => x.status === 200 });
  for (let i = 0; i < 2; i++) {
    const v = http.get(`${API}/violations.php?limit=200&noSnapshots=1`, { headers, tags: { name: 'violations_feed', kind: 'staff' } });
    check(v, { 'feed ok': x => x.status === 200 });
    sleep(15);
  }
}
