import { test as base, expect, type APIRequestContext, type APIResponse } from '@playwright/test';
import { randomUUID } from 'node:crypto';

export type Side = 'BUY' | 'SELL';
export type OrderType = 'MARKET' | 'LIMIT';
export type OrderStatus = 'NEW' | 'PARTIALLY_FILLED' | 'FILLED' | 'CANCELED';

export type NewOrder = {
  symbol: string;
  side: Side;
  quantity: number;
  type: OrderType;
  limitPrice?: number;
  clientOrderId?: string;
};

export type Order = Required<Omit<NewOrder, 'limitPrice' | 'clientOrderId'>> & {
  id: string;
  clientOrderId: string | null;
  limitPrice: number | null;
  status: OrderStatus;
  filledQuantity: number;
  leavesQuantity: number;
  avgFillPrice: number | null;
  fills: { quantity: number; price: number; at: string }[];
  createdAt: string;
  updatedAt: string;
};

/** A unique client order ID, so parallel tests never collide on the shared server. */
export const clientOrderId = () => `test-${randomUUID()}`;

/** A typed client for the mock OMS. Raw methods return the response; `*Ok` methods also assert success. */
export class OrderApi {
  constructor(private readonly request: APIRequestContext) {}

  create(order: Partial<NewOrder> | string) {
    return typeof order === 'string'
      ? this.request.post('/orders', { data: Buffer.from(order), headers: { 'content-type': 'application/json' } })
      : this.request.post('/orders', { data: order });
  }

  get(id: string) {
    return this.request.get(`/orders/${id}`);
  }

  list(filter: { status?: OrderStatus; symbol?: string } = {}) {
    return this.request.get('/orders', { params: filter });
  }

  fill(id: string, quantity: number, price: number) {
    return this.request.post(`/orders/${id}/fills`, { data: { quantity, price } });
  }

  cancel(id: string) {
    return this.request.post(`/orders/${id}/cancel`);
  }

  async createOk(order: Partial<NewOrder>): Promise<Order> {
    return expectJson<Order>(await this.create({ clientOrderId: clientOrderId(), ...order }), 201);
  }

  async fillOk(id: string, quantity: number, price: number): Promise<Order> {
    return expectJson<Order>(await this.fill(id, quantity, price), 200);
  }
}

/** Assert the status code (showing the body if it's wrong) and return the parsed JSON body. */
export async function expectJson<T = any>(response: APIResponse, status: number): Promise<T> {
  const body = await response.json();
  expect(response.status(), `unexpected status, body: ${JSON.stringify(body)}`).toBe(status);
  return body as T;
}

export const test = base.extend<{ oms: OrderApi }>({
  oms: async ({ request }, use) => {
    await use(new OrderApi(request));
  },
});

export { expect };
