import { test, expect, expectJson, clientOrderId, type NewOrder, type Order } from './fixtures';

const LIMIT_BUY: NewOrder = { symbol: 'SCHW', side: 'BUY', quantity: 100, type: 'LIMIT', limitPrice: 75.5 };
const MARKET_SELL: NewOrder = { symbol: 'AAPL', side: 'SELL', quantity: 50, type: 'MARKET' };

test('health check reports ok', async ({ request }) => {
  expect(await expectJson(await request.get('/health'), 200)).toEqual({ status: 'ok' });
});

test.describe('Create order', () => {
  test('accepts a limit order and returns it as NEW', async ({ oms }) => {
    const id = clientOrderId();
    const order = await expectJson<Order>(await oms.create({ ...LIMIT_BUY, clientOrderId: id }), 201);

    expect(order).toMatchObject({
      ...LIMIT_BUY,
      clientOrderId: id,
      status: 'NEW',
      filledQuantity: 0,
      leavesQuantity: 100,
      avgFillPrice: null,
      fills: [],
    });
    expect(order.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(Date.parse(order.createdAt)).not.toBeNaN();
  });

  test('accepts a market order with no limit price', async ({ oms }) => {
    const order = await oms.createOk(MARKET_SELL);

    expect(order).toMatchObject({ ...MARKET_SELL, limitPrice: null, status: 'NEW', leavesQuantity: 50 });
  });

  test('can be read back by ID', async ({ oms }) => {
    const created = await oms.createOk(LIMIT_BUY);

    expect(await expectJson(await oms.get(created.id), 200)).toEqual(created);
  });

  for (const { name, order, message } of [
    { name: 'a missing symbol', order: { ...LIMIT_BUY, symbol: undefined }, message: 'symbol' },
    { name: 'a lowercase symbol', order: { ...LIMIT_BUY, symbol: 'schw' }, message: 'symbol' },
    { name: 'a symbol over 5 letters', order: { ...LIMIT_BUY, symbol: 'TOOLONG' }, message: 'symbol' },
    { name: 'an unknown side', order: { ...LIMIT_BUY, side: 'HOLD' }, message: 'side' },
    { name: 'zero quantity', order: { ...LIMIT_BUY, quantity: 0 }, message: 'quantity' },
    { name: 'a fractional quantity', order: { ...LIMIT_BUY, quantity: 1.5 }, message: 'quantity' },
    { name: 'an unknown order type', order: { ...LIMIT_BUY, type: 'STOP' }, message: 'type' },
    { name: 'a limit order with no price', order: { ...LIMIT_BUY, limitPrice: undefined }, message: 'limitPrice' },
    { name: 'a negative limit price', order: { ...LIMIT_BUY, limitPrice: -1 }, message: 'limitPrice' },
    { name: 'a market order with a limit price', order: { ...MARKET_SELL, limitPrice: 10 }, message: 'limitPrice' },
  ]) {
    test(`rejects ${name} with 400`, async ({ oms }) => {
      const body = await expectJson(await oms.create(order as Partial<NewOrder>), 400);

      expect(body.error).toBe('invalid order');
      expect(body.details).toContainEqual(expect.stringContaining(message));
    });
  }

  test('lists every problem with an order at once', async ({ oms }) => {
    const body = await expectJson(await oms.create({ symbol: 'x', side: 'HOLD' as never, quantity: -5 }), 400);

    expect(body.details).toHaveLength(4); // symbol, side, quantity, type
  });

  test('rejects a body that is not JSON', async ({ oms }) => {
    const body = await expectJson(await oms.create('{not json'), 400);

    expect(body.error).toMatch(/valid JSON/);
  });

  for (const raw of ['null', '[1, 2]', '42', '"BUY 100 SCHW"']) {
    test(`rejects a JSON body that is not an object: ${raw}`, async ({ oms }) => {
      const body = await expectJson(await oms.create(raw), 400);

      expect(body.error).toBe('body must be a JSON object');
    });
  }

  test('rejects a resent clientOrderId instead of creating a second order', async ({ oms }) => {
    const id = clientOrderId();
    const first = await expectJson<Order>(await oms.create({ ...LIMIT_BUY, clientOrderId: id }), 201);

    const body = await expectJson(await oms.create({ ...LIMIT_BUY, clientOrderId: id }), 409);

    expect(body.orderId).toBe(first.id);
    const sameId = (await expectJson<Order[]>(await oms.list(), 200)).filter(o => o.clientOrderId === id);
    expect(sameId).toHaveLength(1);
  });
});

test.describe('Look up orders', () => {
  test('returns 405, not 404, for a known path with the wrong method', async ({ oms, request }) => {
    const order = await oms.createOk(LIMIT_BUY);

    for (const response of [
      await request.put(`/orders/${order.id}`),
      await request.get(`/orders/${order.id}/fills`),
      await request.get(`/orders/${order.id}/cancel`),
    ]) {
      expect((await expectJson(response, 405)).error).toBe('method not allowed');
    }
  });

  test('returns 404 for an unknown order ID', async ({ oms }) => {
    const body = await expectJson(await oms.get('does-not-exist'), 404);

    expect(body.error).toMatch(/not found/);
  });

  test('filters the list by status and symbol', async ({ oms }) => {
    const filled = await oms.createOk({ ...MARKET_SELL, symbol: 'MSFT' });
    await oms.fillOk(filled.id, filled.quantity, 410.25);
    const open = await oms.createOk({ ...MARKET_SELL, symbol: 'MSFT' });

    const filledList = await expectJson<Order[]>(await oms.list({ status: 'FILLED', symbol: 'MSFT' }), 200);

    expect(filledList.map(o => o.id)).toContain(filled.id);
    expect(filledList.map(o => o.id)).not.toContain(open.id);
    for (const o of filledList) expect(o).toMatchObject({ status: 'FILLED', symbol: 'MSFT' });
  });
});

test.describe('Fills', () => {
  test('a partial fill then the rest moves NEW -> PARTIALLY_FILLED -> FILLED', async ({ oms }) => {
    const order = await oms.createOk(LIMIT_BUY);

    const partial = await oms.fillOk(order.id, 40, 75.0);
    expect(partial).toMatchObject({ status: 'PARTIALLY_FILLED', filledQuantity: 40, leavesQuantity: 60 });

    const full = await oms.fillOk(order.id, 60, 75.5);
    expect(full).toMatchObject({ status: 'FILLED', filledQuantity: 100, leavesQuantity: 0 });
    expect(full.fills).toHaveLength(2);
  });

  test('reports the volume-weighted average fill price', async ({ oms }) => {
    const order = await oms.createOk({ ...MARKET_SELL, quantity: 300 });

    await oms.fillOk(order.id, 100, 10);
    const filled = await oms.fillOk(order.id, 200, 11.5);

    // (100 * 10 + 200 * 11.5) / 300 = 11
    expect(filled.avgFillPrice).toBe(11);
  });

  test('rejects a fill larger than what is left on the order', async ({ oms }) => {
    const order = await oms.createOk(LIMIT_BUY);
    await oms.fillOk(order.id, 90, 75);

    const body = await expectJson(await oms.fill(order.id, 20, 75), 409);

    expect(body.error).toMatch(/exceeds the 10 left/);
    expect(await expectJson<Order>(await oms.get(order.id), 200)).toMatchObject({ filledQuantity: 90 });
  });

  test('rejects a fill on an order that is already filled', async ({ oms }) => {
    const order = await oms.createOk(MARKET_SELL);
    await oms.fillOk(order.id, order.quantity, 200);

    expect((await expectJson(await oms.fill(order.id, 1, 200), 409)).error).toMatch(/FILLED/);
  });

  for (const { side, price } of [
    { side: 'BUY', price: 75.51 },
    { side: 'SELL', price: 75.49 },
  ] as const) {
    test(`rejects a ${side} limit fill at a worse price than the limit`, async ({ oms }) => {
      const order = await oms.createOk({ ...LIMIT_BUY, side });

      const body = await expectJson(await oms.fill(order.id, 10, price), 422);

      expect(body.error).toMatch(/worse than the limit price 75.5/);
    });
  }

  test('allows a limit fill at a better price than the limit', async ({ oms }) => {
    const order = await oms.createOk(LIMIT_BUY);

    expect(await oms.fillOk(order.id, 100, 74.9)).toMatchObject({ status: 'FILLED', avgFillPrice: 74.9 });
  });

  test('rejects a fill whose body is not a JSON object', async ({ oms, request }) => {
    const order = await oms.createOk(MARKET_SELL);

    const response = await request.post(`/orders/${order.id}/fills`, {
      data: Buffer.from('null'),
      headers: { 'content-type': 'application/json' },
    });

    expect((await expectJson(response, 400)).error).toBe('body must be a JSON object');
  });

  test('computes the average from exact fills, not from the rounded average', async ({ oms }) => {
    const order = await oms.createOk({ ...MARKET_SELL, quantity: 40 });

    await oms.fillOk(order.id, 10, 10);
    let filled!: Order;
    for (let i = 0; i < 3; i++) filled = await oms.fillOk(order.id, 10, 10.00009);

    // Exact average: (10 + 3 * 10.00009) / 4 = 10.0000675, which rounds to 10.0001. Rebuilding the
    // total from the rounded average after each fill would stay stuck at 10.
    expect(filled.avgFillPrice).toBe(10.0001);
  });

  for (const { name, quantity, price } of [
    { name: 'zero quantity', quantity: 0, price: 10 },
    { name: 'a zero price', quantity: 10, price: 0 },
  ]) {
    test(`rejects a fill with ${name}`, async ({ oms }) => {
      const order = await oms.createOk(MARKET_SELL);

      expect((await expectJson(await oms.fill(order.id, quantity, price), 400)).error).toBe('invalid fill');
    });
  }
});

test.describe('Cancel', () => {
  test('cancels a NEW order and leaves nothing open', async ({ oms }) => {
    const order = await oms.createOk(LIMIT_BUY);

    const canceled = await expectJson<Order>(await oms.cancel(order.id), 200);

    expect(canceled).toMatchObject({ status: 'CANCELED', filledQuantity: 0, leavesQuantity: 0 });
  });

  test('cancelling a partly filled order keeps what was already filled', async ({ oms }) => {
    const order = await oms.createOk(LIMIT_BUY);
    await oms.fillOk(order.id, 30, 75);

    const canceled = await expectJson<Order>(await oms.cancel(order.id), 200);

    expect(canceled).toMatchObject({ status: 'CANCELED', filledQuantity: 30, leavesQuantity: 0, avgFillPrice: 75 });
  });

  test('rejects cancelling a filled order', async ({ oms }) => {
    const order = await oms.createOk(MARKET_SELL);
    await oms.fillOk(order.id, order.quantity, 200);

    expect((await expectJson(await oms.cancel(order.id), 409)).error).toMatch(/FILLED/);
  });

  test('rejects cancelling twice, and fills after a cancel', async ({ oms }) => {
    const order = await oms.createOk(LIMIT_BUY);
    await expectJson(await oms.cancel(order.id), 200);

    expect((await expectJson(await oms.cancel(order.id), 409)).error).toMatch(/CANCELED/);
    expect((await expectJson(await oms.fill(order.id, 1, 75), 409)).error).toMatch(/CANCELED/);
  });

  test('returns 404 when cancelling an unknown order', async ({ oms }) => {
    await expectJson(await oms.cancel('does-not-exist'), 404);
  });
});
