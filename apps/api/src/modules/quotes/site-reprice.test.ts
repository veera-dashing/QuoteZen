import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { prisma } from '@quotezen/db';
import { buildApp } from '../../app.js';
import { loadConfig } from '../../config.js';

/**
 * Feedback #2 — changing the site postcode re-prices the screens already on the quote, so a regional
 * labour uplift applies without re-saving each screen.
 * Feedback #22 — with Module type "GOB", a standard SMD candidate is priced WITH the protective
 * coating (as picking it adds), so the price doesn't jump on Select.
 */
const JOB_PREFIX = `TESTSR-${process.pid}-`;
const POSTCODE = `T${process.pid % 100000}`;
let app: FastifyInstance;
let admin = '';
let quoteId = '';
let ledId = '';
let smdProductId = 0;
const bearer = (t: string) => ({ authorization: `Bearer ${t}` });

beforeAll(async () => {
  app = await buildApp(loadConfig());
  admin = (await app.inject({ method: 'POST', url: '/auth/login', payload: { email: 'admin@quotezen.local', password: 'demo' } })).json()
    .token as string;
  const product = await prisma.ledProduct.findFirst({
    where: {
      deprecated: false,
      isCob: false,
      OR: [{ gobIncluded: false }, { gobIncluded: null }],
      minCabinetWMm: { not: null },
      minCabinetHMm: { not: null },
      pixelPitchH: { not: null },
      pixelPitchV: { not: null },
      costPerSqmUsd: { gt: 0 },
    },
    orderBy: { id: 'asc' },
    select: { id: true },
  });
  if (!product) throw new Error('need a priceable SMD LED product');
  smdProductId = Number(product.id);
  const location = await prisma.location.findFirstOrThrow({ orderBy: { id: 'asc' } });
  await prisma.regionalUplift.create({ data: { postcode: POSTCODE, locality: 'Test town', hourlyUplift: '80' } });
  const create = await app.inject({
    method: 'POST',
    url: '/quotes',
    headers: bearer(admin),
    payload: { jobReference: `${JOB_PREFIX}${Math.floor(Math.random() * 1e9)}`, currencyCode: 'AUD', locationId: Number(location.id) },
  });
  expect(create.statusCode).toBe(201);
  quoteId = create.json().id as string;
  const led = await app.inject({
    method: 'POST',
    url: `/quotes/${quoteId}/led-screens`,
    headers: bearer(admin),
    payload: { ledProductId: smdProductId, desiredWidthMm: 1500, desiredHeightMm: 1000 },
  });
  expect(led.statusCode).toBe(201);
  ledId = led.json().id as string;
}, 300_000);

afterAll(async () => {
  await prisma.quote.deleteMany({ where: { jobReference: { startsWith: JOB_PREFIX } } });
  await prisma.regionalUplift.deleteMany({ where: { postcode: POSTCODE } });
  await app.close();
  await prisma.$disconnect();
});

describe('site postcode re-prices the screens (#2)', () => {
  it('adds the regional uplift line to an existing screen when the postcode is set', async () => {
    const before = await prisma.quoteLedScreen.findUniqueOrThrow({ where: { id: BigInt(ledId) }, include: { costBreakdown: true } });
    expect(before.costBreakdown.some((l) => /Regional hourly uplift/.test(l.lineLabel))).toBe(false);

    const q = (await app.inject({ method: 'GET', url: `/quotes/${quoteId}`, headers: bearer(admin) })).json() as { lockVersion: number };
    const patch = await app.inject({
      method: 'PATCH',
      url: `/quotes/${quoteId}`,
      headers: bearer(admin),
      payload: { expectedVersion: q.lockVersion, sitePostcode: POSTCODE },
    });
    expect(patch.statusCode).toBe(200);

    const after = await prisma.quoteLedScreen.findUniqueOrThrow({ where: { id: BigInt(ledId) }, include: { costBreakdown: true } });
    expect(after.costBreakdown.some((l) => /Regional hourly uplift/.test(l.lineLabel))).toBe(true);
    expect(Number(after.priceTotal)).toBeGreaterThan(Number(before.priceTotal));
  }, 300_000);
});

describe('GOB module type prices the coating into SMD candidates (#22)', () => {
  it('a GOB search prices an SMD candidate higher than an any-module search', async () => {
    const coating = await prisma.coatingOption.findFirst({ where: { name: { equals: 'Protective coating', mode: 'insensitive' }, deprecated: false } });
    if (!coating || !(Number(coating.costPerSqm) > 0)) return; // no priced protective coating in this schema
    const priceWith = async (moduleType: 'any' | 'gob') => {
      const res = await app.inject({
        method: 'POST',
        url: `/quotes/${quoteId}/screens/candidate-prices`,
        headers: bearer(admin),
        payload: {
          screen: { ledProductId: smdProductId, desiredWidthMm: 1500, desiredHeightMm: 1000, moduleType },
          candidates: [{ productId: smdProductId, rotated: false }],
        },
      });
      expect(res.statusCode).toBe(200);
      return Number((res.json() as { prices: Array<{ unitSell: string | null }> }).prices[0]!.unitSell);
    };
    expect(await priceWith('gob')).toBeGreaterThan(await priceWith('any'));
  }, 300_000);
});
