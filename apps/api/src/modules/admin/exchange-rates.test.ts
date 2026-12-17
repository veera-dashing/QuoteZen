import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { prisma } from '@quotezen/db';
import { buildApp } from '../../app.js';
import { loadConfig } from '../../config.js';
import { loadPricingConfig } from '../../lib/pricing-config.js';

/**
 * Exchange rates are admin-editable, and the budget rate an admin saves is the rate pricing uses
 * (the old `aud_usd_rate` setting never reached pricing).
 */
let app: FastifyInstance;
let token: string;
let usdId: bigint;
let original: string;
const auth = () => ({ authorization: `Bearer ${token}` });

beforeAll(async () => {
  app = await buildApp(loadConfig());
  const res = await app.inject({
    method: 'POST',
    url: '/auth/login',
    payload: { email: 'admin@quotezen.local', password: 'demo' },
  });
  token = res.json().token as string;
  const usd = await prisma.exchangeRate.findFirst({ where: { currency: { code: 'USD' } } });
  if (!usd) throw new Error('USD exchange rate row missing');
  usdId = usd.id;
  original = usd.budgetRate.toString();
});

afterAll(async () => {
  await prisma.exchangeRate.update({ where: { id: usdId }, data: { budgetRate: original } }).catch(() => undefined);
  await app.close();
  await prisma.$disconnect();
});

describe('admin exchange rates', () => {
  it('lists the rates and an edited USD budget rate is used by pricing', async () => {
    const list = await app.inject({ method: 'GET', url: '/admin/exchange-rates', headers: auth() });
    expect(list.statusCode).toBe(200);
    expect(JSON.stringify(list.json())).toContain('AUD/USD');

    const upd = await app.inject({
      method: 'PATCH',
      url: `/admin/exchange-rates/${usdId}`,
      headers: auth(),
      payload: { budgetRate: 0.63 },
    });
    expect(upd.statusCode).toBe(200);
    expect((await loadPricingConfig()).rates.USD).toBe(0.63);
  });

  it('rejects a zero rate (would break currency conversion)', async () => {
    const bad = await app.inject({
      method: 'PATCH',
      url: `/admin/exchange-rates/${usdId}`,
      headers: auth(),
      payload: { budgetRate: 0 },
    });
    expect(bad.statusCode).toBeGreaterThanOrEqual(400);
    expect(bad.statusCode).toBeLessThan(500);
  });
});
