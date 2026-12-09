// k6 breaking-point test: how many requests per second can the OMS dashboard API take
// before it degrades? Load climbs in steps; k6 stops the run by itself as soon as
// errors pass 1% or the 95th-percentile response time passes 3 s, so the last step
// it completed is the answer.
//
// NEVER point this at the live UPCL server -- it is meant to push the system until it fails.
//
// Run (token = a real Keycloak bearer token for a test user, from the browser's Network tab):
//   k6 run --env BASE_URL=http://localhost:14000 --env TOKEN=<token> loadtest-breakpoint.js
// Optional: --env START=20 --env STEP=20 --env STEPS=15 --env HOLD=1m  (requests/s per step)
//
// Keycloak tokens expire (often after 5 minutes). Raise the access-token lifespan of the
// test realm before a long run, or the test will "fail" on 401s, not on load.

import http from 'k6/http';
import { check } from 'k6';
import { Trend, Counter } from 'k6/metrics';

const BASE_URL = __ENV.BASE_URL || 'http://localhost:14000';
const TOKEN = __ENV.TOKEN;
const START = Number(__ENV.START || 20);   // iterations/s at the first step (each = 3 requests)
const STEP = Number(__ENV.STEP || 20);     // added at every step
const STEPS = Number(__ENV.STEPS || 15);   // 20 -> 300 iterations/s = 60 -> 900 requests/s
const HOLD = __ENV.HOLD || '1m';           // how long each step is held

const latency = new Trend('api_latency', true);
const statusFails = new Counter('status_fails');

const stages = [];
for (let i = 0; i < STEPS; i++) {
  const rate = START + i * STEP;
  stages.push({ duration: '15s', target: rate }); // ramp to the step
  stages.push({ duration: HOLD, target: rate });  // hold it
}

export const options = {
  scenarios: {
    breakpoint: {
      // Arrival rate, not a fixed number of users: new requests keep arriving at the set
      // pace even when the server slows down -- which is what real traffic does.
      executor: 'ramping-arrival-rate',
      startRate: START,
      timeUnit: '1s',
      preAllocatedVUs: 200,
      maxVUs: 3000,
      stages,
    },
  },
  thresholds: {
    // abortOnFail ends the run at the breaking point; delayAbortEval avoids stopping on warm-up noise.
    http_req_failed: [{ threshold: 'rate<0.01', abortOnFail: true, delayAbortEval: '30s' }],
    api_latency: [{ threshold: 'p(95)<3000', abortOnFail: true, delayAbortEval: '30s' }],
  },
  summaryTrendStats: ['avg', 'med', 'p(95)', 'p(99)', 'max'],
};

export function setup() {
  if (!TOKEN) throw new Error('Pass a Keycloak bearer token: --env TOKEN=...');
  const r = http.get(`${BASE_URL}/api/incidents`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  if (r.status !== 200) throw new Error(`Pre-check failed: GET /api/incidents returned ${r.status}`);
}

// One iteration = the three calls the dashboard makes when it loads.
// Accept-Encoding as a browser sends it (k6 asks for no compression unless told; it decompresses
// gzip itself). Set --env GZIP=0 to measure uncompressed answers.
const GZIP = __ENV.GZIP !== '0';
export default function () {
  const headers = { Authorization: `Bearer ${TOKEN}`, ...(GZIP ? { 'Accept-Encoding': 'gzip, deflate' } : {}) };
  for (const path of ['/api/incidents', '/api/indicators', '/api/alarms']) {
    const res = http.get(`${BASE_URL}${path}`, { headers, tags: { endpoint: path } });
    latency.add(res.timings.duration, { endpoint: path });
    if (!check(res, { [`${path} 200`]: (r) => r.status === 200 })) statusFails.add(1, { status: String(res.status) });
  }
}
