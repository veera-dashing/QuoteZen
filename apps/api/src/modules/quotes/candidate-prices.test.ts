import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { prisma } from '@quotezen/db';
import { buildApp } from '../../app.js';
import { loadConfig } from '../../config.js';

/**
 * New flow, "Choose the screen" (#27): each candidate build shows its full installed price, worked out
 * with the screen's chosen freight / installation / extras, without saving anything. The price shown
 * must be exactly what the screen costs once it is added.
 */
const JOB_PREFIX = `TESTCP-${process.pid}-`;
let app: FastifyInstance;
let sales = '';
let viewer = '';
let quoteId = '';
let products: Array<{ id: bigint }> = [];
let screenOpts: Record<string, number> = {};
const bearer = (t: string) => ({ authorization: `Bearer ${t}` });
const SIZE = { desiredWidthMm: 1500, desiredHeightMm: 1000 };

beforeAll(async () => {
  app = await buildApp(loadConfig());
  const login = async (who: string) =>
    (await app.inject({ method: 'POST', url: '/auth/login', payload: { email: `${who}@quotezen.local`, password: 'demo' } })).json()
      .token as string;
  sales = await login('sales');
  viewer = await login('viewer');

  products = await prisma.ledProduct.findMany({
    where: {
      deprecated: false,
      minCabinetWMm: { not: null },
      minCabinetHMm: { not: null },
      pixelPitchH: { not: null },
      pixelPitchV: { not: null },
      costPerSqmUsd: { gt: 0 },
    },
    orderBy: { id: 'asc' },
    take: 2,
    select: { id: true },
  });
  if (products.length < 2) throw new Error('need two priceable LED products');

  // Options chosen BEFORE the screen (the new flow): an install method and a freight option.
  const install = await prisma.installMethod.findFirst({ where: { deprecated: false }, orderBy: { id: 'asc' } });
  const freight = await prisma.freightOption.findFirst({ where: { deprecated: false }, orderBy: { id: 'asc' } });
  screenOpts = {
    ...(install ? { installMethodId: Number(install.id) } : {}),
    ...(freight ? { freightOptionId: Number(freight.id) } : {}),
  };

  const location = await prisma.location.findFirstOrThrow({ orderBy: { id: 'asc' } });
  const create = await app.inject({
    method: 'POST',
    url: '/quotes',
    headers: bearer(sales),
    payload: {
      jobReference: `${JOB_PREFIX}${Math.floor(Math.random() * 1e9)}`,
      currencyCode: 'AUD',
      resellerMarkup: 0,
      locationId: Number(location.id),
    },
  });
  expect(create.statusCode).toBe(201);
  quoteId = create.json().id as string;
}, 300_000);

afterAll(async () => {
  await prisma.quote.deleteMany({ where: { jobReference: { startsWith: JOB_PREFIX } } });
  await app.close();
  await prisma.$disconnect();
});

const priceCandidates = (token: string, screen: Record<string, unknown>) =>
  app.inject({
    method: 'POST',
    url: `/quotes/${quoteId}/screens/candidate-prices`,
    headers: bearer(token),
    payload: {
      screen,
      candidates: products.map((p) => ({ productId: Number(p.id), rotated: false })),
    },
  });

describe('candidate installed prices', () => {
  it('prices every candidate, and the price equals the screen once added', { timeout: 600_000 }, async () => {
    const screen = { ...SIZE, qty: 2, ...screenOpts };
    const res = await priceCandidates(sales, screen);
    expect(res.statusCode).toBe(200);
    const { prices } = res.json() as { prices: Array<{ productId: string; unitSell: string; totalSell: string; error: string | null }> };
    expect(prices).toHaveLength(2);
    for (const p of prices) {
      expect(p.error).toBeNull();
      expect(Number(p.unitSell)).toBeGreaterThan(0);
      expect(Number(p.totalSell)).toBeCloseTo(Number(p.unitSell) * 2, 2);
    }

    // Nothing was saved by pricing.
    expect(await prisma.quoteLedScreen.count({ where: { quoteId: BigInt(quoteId) } })).toBe(0);

    // Add the first candidate with the same inputs: its stored price matches what the list showed.
    const add = await app.inject({
      method: 'POST',
      url: `/quotes/${quoteId}/led-screens`,
      headers: bearer(sales),
      payload: { ...screen, ledProductId: Number(products[0]!.id) },
    });
    expect(add.statusCode).toBe(201);
    const saved = await prisma.quoteLedScreen.findFirstOrThrow({ where: { quoteId: BigInt(quoteId) } });
    expect(Number(saved.priceTotal)).toBe(Number(prices[0]!.unitSell));
  });

  it('the chosen options are included (an install method changes the price)', { timeout: 600_000 }, async () => {
    if (!screenOpts.installMethodId) return; // no install methods in this catalogue
    const bare = (await priceCandidates(sales, { ...SIZE })).json().prices[0].unitSell;
    const withOpts = (await priceCandidates(sales, { ...SIZE, ...screenOpts })).json().prices[0].unitSell;
    expect(Number(withOpts)).not.toBe(Number(bare));
  });

  it('a viewer cannot use it', { timeout: 300_000 }, async () => {
    const res = await priceCandidates(viewer, { ...SIZE });
    expect(res.statusCode).toBe(403);
  });
});
