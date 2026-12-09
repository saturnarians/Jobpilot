// Load test (docs/operations/security-checks.md#load-test): k6, open source. Signed-in users browsing and
// searching jobs, opening pages and their queue, the traffic JobPilot sees most. Writes are left out on purpose:
// they're rate-limited per user and touch outside services (AI, email), so they don't measure the server.
//
//   docker run --rm --network host -v "$PWD/scripts/load:/s:ro" -e BASE_URL=http://localhost:3000 \
//     -e EMAIL=… -e PASSWORD=… grafana/k6:1.4.2 run /s/k6-browse.js
//
// Tune with -e VUS=50 -e DURATION=2m. Against a real server, run it from another machine and only off-peak.
import http from 'k6/http';
import { check, sleep } from 'k6';

const BASE = (__ENV.BASE_URL || 'http://localhost:3000').replace(/\/$/, '');
const VUS = Number(__ENV.VUS || 30);
const DURATION = __ENV.DURATION || '1m';

export const options = {
  scenarios: {
    browse: { executor: 'ramping-vus', startVUs: 1, stages: [{ duration: '15s', target: VUS }, { duration: DURATION, target: VUS }, { duration: '10s', target: 0 }] },
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],                       // under 1% errors
    'http_req_duration{kind:api}': ['p(95)<500'],          // API reads: 95% under 500 ms
    'http_req_duration{kind:page}': ['p(95)<300'],         // HTML pages: 95% under 300 ms
    checks: ['rate>0.99'],
  },
};

export function setup() {
  // One sign-in for everyone: logins are rate-limited per address (10 per 15 minutes), as they should be.
  const login = http.post(`${BASE}/api/v1/auth/login`, JSON.stringify({ email: __ENV.EMAIL, password: __ENV.PASSWORD }),
    { headers: { 'content-type': 'application/json', origin: BASE } });
  if (login.status !== 200) throw new Error(`sign-in failed: ${login.status} ${login.body}`);
  return { cookie: `jobpilot_session=${login.cookies.jobpilot_session[0].value}` };
}

const TERMS = ['engineer', 'backend', 'designer', 'data', 'devops', 'product', 'mobile', 'senior', 'remote', ''];
const PLACES = ['', 'Lagos', 'London', 'Remote', 'Berlin'];
const pick = (list) => list[Math.floor(Math.random() * list.length)];

export default function (data) {
  const params = (kind) => ({ headers: { cookie: data.cookie }, tags: { kind } });
  const roll = Math.random();
  let response;
  if (roll < 0.40) {
    response = http.get(`${BASE}/api/v1/jobs?query=${pick(TERMS)}&location=${pick(PLACES)}&limit=20&offset=${Math.floor(Math.random() * 5) * 20}`, params('api'));
  } else if (roll < 0.50) {
    response = http.get(`${BASE}/api/v1/jobs?query=${pick(TERMS)}&minPay=80000&payCurrency=USD&exclude=crypto&limit=20`, params('api'));
  } else if (roll < 0.60) {
    response = http.get(`${BASE}/api/v1/recommendations`, params('api'));
  } else if (roll < 0.68) {
    response = http.get(`${BASE}/api/v1/queue`, params('api'));
  } else if (roll < 0.75) {
    response = http.get(`${BASE}/api/v1/jobs/saved`, params('api'));
  } else if (roll < 0.90) {
    response = http.get(`${BASE}${pick(['/jobs', '/dashboard', '/jobs/chat', '/resume'])}`, params('page'));
  } else {
    response = http.get(`${BASE}/health`, params('page'));
  }
  check(response, { 'status 200': (r) => r.status === 200 });
  sleep(Math.random() * 2 + 0.5); // a person reading, not a tight loop
}
