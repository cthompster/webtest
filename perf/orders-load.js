// K6 load test for the mock order management service (mock-oms/server.mjs).
//
// Each virtual user (VU) runs a realistic order flow: create a limit order, fill it in two
// parts, read it back, then create and cancel a second order. The run fails if the
// thresholds below are missed, so CI treats a slowdown like any other failing test.
//
//   node mock-oms/server.mjs &              # start the service
//   k6 run perf/orders-load.js              # default load profile
//   k6 run -e BASE_URL=http://host:3100 -e PEAK_VUS=50 perf/orders-load.js

import http from 'k6/http';
import { check, group, sleep } from 'k6';
import { Trend } from 'k6/metrics';

const BASE_URL = __ENV.BASE_URL || 'http://localhost:3100';
const PEAK_VUS = Number(__ENV.PEAK_VUS || 20);

// Time from creating an order to it being fully filled, across three requests.
const orderLifecycle = new Trend('order_lifecycle_duration', true);

export const options = {
  scenarios: {
    order_flow: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: '10s', target: PEAK_VUS }, // ramp up
        { duration: '20s', target: PEAK_VUS }, // hold at peak
        { duration: '5s', target: 0 }, // ramp down
      ],
    },
  },
  thresholds: {
    // Fewer than 1% of requests may fail.
    http_req_failed: ['rate<0.01'],
    // 95% of requests under 200 ms, 99% under 500 ms.
    http_req_duration: ['p(95)<200', 'p(99)<500'],
    // Creating an order is the critical path: hold it to a tighter limit.
    'http_req_duration{name:create order}': ['p(95)<150'],
    // Nearly every functional check in the flow must pass.
    checks: ['rate>0.99'],
    order_lifecycle_duration: ['p(95)<600'],
  },
};

const SYMBOLS = ['SCHW', 'AAPL', 'MSFT', 'NVDA', 'AMZN', 'SPY', 'QQQ'];
const JSON_HEADERS = { 'Content-Type': 'application/json' };

const pick = list => list[Math.floor(Math.random() * list.length)];
const post = (url, body, name) =>
  http.post(`${BASE_URL}${url}`, body === undefined ? null : JSON.stringify(body), {
    headers: JSON_HEADERS,
    tags: { name },
  });

export function setup() {
  const res = http.get(`${BASE_URL}/health`);
  if (res.status !== 200) throw new Error(`mock OMS is not reachable at ${BASE_URL} (status ${res.status})`);
  // A per-run prefix keeps clientOrderIds unique when the server outlives a run.
  return { runId: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}` };
}

export default function ({ runId }) {
  const symbol = pick(SYMBOLS);
  const limitPrice = Math.round((50 + Math.random() * 450) * 100) / 100;
  const quantity = 100 * (1 + Math.floor(Math.random() * 10));

  group('fill an order', () => {
    const started = Date.now();
    const created = post(
      '/orders',
      { symbol, side: 'BUY', type: 'LIMIT', quantity, limitPrice, clientOrderId: `k6-${runId}-${__VU}-${__ITER}` },
      'create order',
    );
    if (!check(created, { 'order created (201)': r => r.status === 201 })) return;
    const id = created.json('id');

    const half = quantity / 2;
    const partial = post(`/orders/${id}/fills`, { quantity: half, price: limitPrice }, 'fill order');
    check(partial, { 'partial fill -> PARTIALLY_FILLED': r => r.json('status') === 'PARTIALLY_FILLED' });

    const full = post(`/orders/${id}/fills`, { quantity: half, price: limitPrice - 0.01 }, 'fill order');
    check(full, {
      'second fill -> FILLED': r => r.json('status') === 'FILLED',
      'nothing left to fill': r => r.json('leavesQuantity') === 0,
    });
    orderLifecycle.add(Date.now() - started);

    const read = http.get(`${BASE_URL}/orders/${id}`, { tags: { name: 'get order' } });
    check(read, { 'read back shows 2 fills': r => r.status === 200 && r.json('fills').length === 2 });
  });

  group('cancel an order', () => {
    const created = post('/orders', { symbol, side: 'SELL', type: 'MARKET', quantity }, 'create order');
    if (!check(created, { 'order created (201)': r => r.status === 201 })) return;

    const canceled = post(`/orders/${created.json('id')}/cancel`, undefined, 'cancel order');
    check(canceled, { 'cancel -> CANCELED': r => r.status === 200 && r.json('status') === 'CANCELED' });
  });

  // Think time between flows, so each VU behaves like a trader rather than a tight loop.
  sleep(0.5 + Math.random() * 0.5);
}
