import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { prisma } from '@quotezen/db';
import { buildApp } from '../../app.js';
import { loadConfig } from '../../config.js';

/**
 * Feedback #44 — change the price of ONE element of a screen (e.g. metalwork −$500) and keep it.
 * The adjustment is a fixed $ amount added after pricing: it moves the screen total, the matching
 * breakdown column and the quote total by exactly that amount, and it survives a re-price and a
 * pinned screen price.
 */
const JOB_PREFIX = `TESTEA-${process.pid}-`;
let app: FastifyInstance;
let admin = '';
let viewer = '';
let quoteId = '';
let ledId = '';
const bearer = (t: string) => ({ authorization: `Bearer ${t}` });

type Price = {
  sections: Array<{ type: string; screenId?: string; total: string; adjustments?: Record<string, number> }>;
  breakdown: { screens: Array<{ screenId: string; type: string; groups: Record<string, { sell: number }>; total: number }> };
  totals: { grandTotal: string };
};
const price = async (): Promise<Price> => {
  const res = await app.inject({ method: 'POST', url: `/quotes/${quoteId}/price`, headers: bearer(admin) });
  expect(res.statusCode).toBe(200);
  return res.json() as Price;
};
const ledSection = (p: Price) => p.sections.find((s) => s.type === 'led' && s.screenId === ledId)!;
const ledGroups = (p: Price) => p.breakdown.screens.find((s) => s.type === 'led' && s.screenId === ledId)!.groups;
const adjust = (token: string, adjustments: Record<string, number | null>) =>
  app.inject({
    method: 'PUT',
    url: `/quotes/${quoteId}/led-screens/${ledId}/adjustments`,
    headers: bearer(token),
    payload: { adjustments },
  });

beforeAll(async () => {
  app = await buildApp(loadConfig());
  const login = async (who: string) =>
    (await app.inject({ method: 'POST', url: '/auth/login', payload: { email: `${who}@quotezen.local`, password: 'demo' } })).json()
      .token as string;
  admin = await login('admin');
  viewer = await login('viewer');

  const product = await prisma.ledProduct.findFirst({
    where: {
      deprecated: false,
      minCabinetWMm: { not: null },
      minCabinetHMm: { not: null },
      pixelPitchH: { not: null },
      pixelPitchV: { not: null },
      costPerSqmUsd: { gt: 0 },
    },
    orderBy: { id: 'asc' },
    select: { id: true },
  });
  if (!product) throw new Error('need a priceable LED product');
  const location = await prisma.location.findFirstOrThrow({ orderBy: { id: 'asc' } });
  const create = await app.inject({
    method: 'POST',
    url: '/quotes',
    headers: bearer(admin),
    payload: {
      jobReference: `${JOB_PREFIX}${Math.floor(Math.random() * 1e9)}`,
      currencyCode: 'AUD',
      resellerMarkup: 0,
      discountPct: 0,
      locationId: Number(location.id),
    },
  });
  expect(create.statusCode).toBe(201);
  quoteId = create.json().id as string;
  const led = await app.inject({
    method: 'POST',
    url: `/quotes/${quoteId}/led-screens`,
    headers: bearer(admin),
    payload: { ledProductId: Number(product.id), desiredWidthMm: 1500, desiredHeightMm: 1000 },
  });
  expect(led.statusCode).toBe(201);
  ledId = led.json().id as string;
}, 300_000);

afterAll(async () => {
  await prisma.quote.deleteMany({ where: { jobReference: { startsWith: JOB_PREFIX } } });
  await app.close();
  await prisma.$disconnect();
});

describe('element price adjustments (#44)', () => {
  it('moves the screen, its column and the quote total by exactly the amount, and survives a re-price', async () => {
    const before = await price();
    const res = await adjust(admin, { frame: -500 });
    expect(res.statusCode).toBe(200);

    const after = await price();
    expect(ledSection(after).adjustments).toEqual({ frame: -500 });
    expect(Number(ledSection(after).total)).toBeCloseTo(Number(ledSection(before).total) - 500, 2);
    expect(ledGroups(after).frame!.sell).toBeCloseTo(ledGroups(before).frame!.sell - 500, 2);
    expect(ledGroups(after).screen!.sell).toBeCloseTo(ledGroups(before).screen!.sell, 2);
    expect(Number(after.totals.grandTotal)).toBeCloseTo(Number(before.totals.grandTotal) - 500, 2);

    // A re-price (recompute) keeps it.
    await app.inject({ method: 'POST', url: `/quotes/${quoteId}/recompute`, headers: bearer(admin) });
    expect(Number(ledSection(await price()).total)).toBeCloseTo(Number(ledSection(before).total) - 500, 2);
  }, 300_000);

  it('applies on top of a pinned screen price, and clears back to the original', async () => {
    const pin = await app.inject({
      method: 'POST',
      url: `/quotes/${quoteId}/overrides`,
      headers: bearer(admin),
      payload: { targetId: ledId, value: 10000, reason: 'test pin' },
    });
    expect(pin.statusCode).toBeLessThan(300);
    expect(Number(ledSection(await price()).total)).toBeCloseTo(9500, 2);

    for (const o of (await app.inject({ method: 'GET', url: `/quotes/${quoteId}/overrides`, headers: bearer(admin) })).json() as Array<{ id: string }>) {
      await app.inject({ method: 'DELETE', url: `/quotes/${quoteId}/overrides/${o.id}`, headers: bearer(admin) });
    }
    const cleared = await adjust(admin, { frame: null });
    expect(cleared.statusCode).toBe(200);
    expect(ledSection(await price()).adjustments).toEqual({});
  }, 300_000);

  it('rejects viewers and unknown elements', async () => {
    expect((await adjust(viewer, { frame: -1 })).statusCode).toBe(403);
    expect((await adjust(admin, { bogus: -1 })).statusCode).toBe(422);
  }, 300_000);

  it('will not take a screen below $0, and shows adjustments on the BOM and solution summary', async () => {
    const total = Number(ledSection(await price()).total);
    const tooBig = await adjust(admin, { other: -(total + 1000) });
    expect(tooBig.statusCode).toBe(422);
    expect(ledSection(await price()).adjustments).toEqual({}); // nothing saved

    expect((await adjust(admin, { frame: -100 })).statusCode).toBe(200);
    const bom = (await app.inject({ method: 'GET', url: `/quotes/${quoteId}/bom`, headers: bearer(admin) })).json() as Array<{ screenId: string; adjustments: Record<string, number> }>;
    expect(bom.find((b) => b.screenId === ledId)?.adjustments).toEqual({ frame: -100 });
    const summary = (await app.inject({ method: 'GET', url: `/quotes/${quoteId}/solution-summary`, headers: bearer(admin) })).json() as { screens: Array<{ priceAdjustments: Record<string, number> }> };
    expect(summary.screens[0]?.priceAdjustments).toEqual({ frame: -100 });
    expect((await adjust(admin, { frame: null })).statusCode).toBe(200);
  }, 300_000);
});
