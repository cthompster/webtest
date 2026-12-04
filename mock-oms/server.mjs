// A small in-memory order management service (OMS) for API and load tests.
// It is a stand-in for a real trading back end: orders are created, filled
// (fully or in parts), and cancelled, with the validation and state rules a
// real OMS enforces. No dependencies; state is lost when the process stops.
//
//   node mock-oms/server.mjs            listens on port 3100 (or $PORT)

import http from 'node:http';
import { randomUUID } from 'node:crypto';

const PORT = Number(process.env.PORT ?? 3100);

const SIDES = ['BUY', 'SELL'];
const TYPES = ['MARKET', 'LIMIT'];
const OPEN_STATES = ['NEW', 'PARTIALLY_FILLED'];

/** @type {Map<string, any>} */
const orders = new Map();
/** clientOrderId -> order id, so a resent order is rejected instead of doubled */
const clientIds = new Map();

const isPositiveInt = v => Number.isInteger(v) && v > 0;
const isPositivePrice = v => typeof v === 'number' && Number.isFinite(v) && v > 0;

function validateNewOrder(body) {
  const errors = [];
  if (typeof body.symbol !== 'string' || !/^[A-Z]{1,5}$/.test(body.symbol))
    errors.push('symbol must be 1-5 uppercase letters');
  if (!SIDES.includes(body.side)) errors.push(`side must be one of ${SIDES.join(', ')}`);
  if (!isPositiveInt(body.quantity)) errors.push('quantity must be a positive whole number');
  if (!TYPES.includes(body.type)) errors.push(`type must be one of ${TYPES.join(', ')}`);
  if (body.type === 'LIMIT' && !isPositivePrice(body.limitPrice))
    errors.push('limitPrice is required for LIMIT orders and must be positive');
  if (body.type === 'MARKET' && body.limitPrice !== undefined)
    errors.push('limitPrice is not allowed on MARKET orders');
  if (body.clientOrderId !== undefined && (typeof body.clientOrderId !== 'string' || !body.clientOrderId))
    errors.push('clientOrderId must be a non-empty string');
  return errors;
}

function createOrder(body) {
  const now = new Date().toISOString();
  const order = {
    id: randomUUID(),
    clientOrderId: body.clientOrderId ?? null,
    symbol: body.symbol,
    side: body.side,
    type: body.type,
    quantity: body.quantity,
    limitPrice: body.type === 'LIMIT' ? body.limitPrice : null,
    status: 'NEW',
    filledQuantity: 0,
    leavesQuantity: body.quantity,
    avgFillPrice: null,
    fills: [],
    createdAt: now,
    updatedAt: now,
  };
  orders.set(order.id, order);
  if (order.clientOrderId) clientIds.set(order.clientOrderId, order.id);
  return order;
}

function applyFill(order, body) {
  if (!OPEN_STATES.includes(order.status))
    return [409, { error: `cannot fill an order that is ${order.status}` }];
  const errors = [];
  if (!isPositiveInt(body.quantity)) errors.push('quantity must be a positive whole number');
  if (!isPositivePrice(body.price)) errors.push('price must be positive');
  if (errors.length) return [400, { error: 'invalid fill', details: errors }];
  if (body.quantity > order.leavesQuantity)
    return [409, { error: `fill of ${body.quantity} exceeds the ${order.leavesQuantity} left on the order` }];
  if (order.type === 'LIMIT') {
    const worse = order.side === 'BUY' ? body.price > order.limitPrice : body.price < order.limitPrice;
    if (worse)
      return [422, { error: `fill price ${body.price} is worse than the limit price ${order.limitPrice}` }];
  }

  order.filledQuantity += body.quantity;
  order.leavesQuantity -= body.quantity;
  // Sum the exact fill notionals rather than reusing the rounded average, so rounding doesn't drift.
  const notional = [...order.fills, body].reduce((sum, f) => sum + f.price * f.quantity, 0);
  order.avgFillPrice = Math.round((notional / order.filledQuantity) * 10000) / 10000;
  order.fills.push({ quantity: body.quantity, price: body.price, at: new Date().toISOString() });
  order.status = order.leavesQuantity === 0 ? 'FILLED' : 'PARTIALLY_FILLED';
  order.updatedAt = new Date().toISOString();
  return [200, order];
}

function cancelOrder(order) {
  if (!OPEN_STATES.includes(order.status))
    return [409, { error: `cannot cancel an order that is ${order.status}` }];
  order.status = 'CANCELED';
  order.leavesQuantity = 0;
  order.updatedAt = new Date().toISOString();
  return [200, order];
}

class BadBody extends Error {}

/** Parses the body as a JSON object. Throws BadBody for invalid JSON or any other JSON value. */
async function readJson(req) {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  if (!raw) return {};
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    throw new BadBody('body must be valid JSON');
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body))
    throw new BadBody('body must be a JSON object');
  return body;
}

function send(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
  res.end(payload);
}

async function route(req, res) {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const parts = url.pathname.split('/').filter(Boolean);

  if (req.method === 'GET' && url.pathname === '/health') return send(res, 200, { status: 'ok' });

  if (parts[0] !== 'orders') return send(res, 404, { error: 'not found' });

  // /orders
  if (parts.length === 1) {
    if (req.method === 'GET') {
      const { status, symbol } = Object.fromEntries(url.searchParams);
      const list = [...orders.values()].filter(
        o => (!status || o.status === status) && (!symbol || o.symbol === symbol),
      );
      return send(res, 200, list);
    }
    if (req.method === 'POST') {
      const body = await readJson(req);
      const errors = validateNewOrder(body);
      if (errors.length) return send(res, 400, { error: 'invalid order', details: errors });
      if (body.clientOrderId && clientIds.has(body.clientOrderId))
        return send(res, 409, {
          error: `duplicate clientOrderId ${body.clientOrderId}`,
          orderId: clientIds.get(body.clientOrderId),
        });
      return send(res, 201, createOrder(body));
    }
    return send(res, 405, { error: 'method not allowed' });
  }

  const order = orders.get(parts[1]);
  if (!order) return send(res, 404, { error: `order ${parts[1]} not found` });

  // /orders/:id
  if (parts.length === 2 && req.method === 'GET') return send(res, 200, order);

  // /orders/:id/fills, /orders/:id/cancel
  if (parts.length === 3 && req.method === 'POST') {
    if (parts[2] === 'cancel') return send(res, ...cancelOrder(order));
    if (parts[2] === 'fills') return send(res, ...applyFill(order, await readJson(req)));
  }

  // A known path with the wrong method is a 405, not a 404, so it isn't mistaken for a missing order.
  if (parts.length === 2 || (parts.length === 3 && ['fills', 'cancel'].includes(parts[2])))
    return send(res, 405, { error: 'method not allowed' });

  return send(res, 404, { error: 'not found' });
}

const server = http.createServer((req, res) => {
  route(req, res).catch(err =>
    err instanceof BadBody ? send(res, 400, { error: err.message }) : send(res, 500, { error: String(err) }),
  );
});

server.listen(PORT, () => console.log(`mock OMS listening on http://localhost:${PORT}`));

for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close(() => process.exit(0)));
