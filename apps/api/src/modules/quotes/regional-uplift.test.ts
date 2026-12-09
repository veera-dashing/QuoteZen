import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { prisma } from '@quotezen/db';
import { buildApp } from '../../app.js';
import { loadConfig } from '../../config.js';
import { resolveHourlyUplift } from './screens.js';

/**
 * Regional (postcode) uplift: Seen import a CSV of postcode → hourly uplift via the generic admin
 * import (matched on postcode, so a re-import updates). A quote whose site postcode matches an active
 * row uses that uplift INSTEAD of its location's; otherwise the location's uplift is unchanged.
 */
const TAG = `T${process.pid % 100000}`; // test-only "postcodes" (≤ 10 chars), never real ones
const PC_A = `${TAG}A`;
const PC_B = `${TAG}B`;
const JOB_PREFIX = `TESTRU-${process.pid}-`;
let app: FastifyInstance;
let admin = '';
let sales = '';
const bearer = (t: string) => ({ authorization: `Bearer ${t}` });

beforeAll(async () => {
  app = await buildApp(loadConfig());
  const login = async (who: string) =>
    (await app.inject({ method: 'POST', url: '/auth/login', payload: { email: `${who}@quotezen.local`, password: 'demo' } })).json()
      .token as string;
  admin = await login('admin');
  sales = await login('sales');
}, 300_000);

afterAll(async () => {
  await prisma.quote.deleteMany({ where: { jobReference: { startsWith: JOB_PREFIX } } });
  await prisma.regionalUplift.deleteMany({ where: { postcode: { startsWith: TAG } } });
  await app.close();
  await prisma.$disconnect();
});

describe('regional uplift import', () => {
  it('creates rows, then a re-import of the same postcode updates instead of duplicating', { timeout: 300_000 }, async () => {
    const first = await app.inject({
      method: 'POST',
      url: '/admin/regional-uplifts/import',
      headers: bearer(admin),
      payload: { rows: [
        { postcode: PC_A, locality: 'Werribee', state: 'VIC', hourlyUplift: '40' },
        { postcode: PC_B, locality: 'Geelong', state: 'VIC', hourlyUplift: '30' },
      ] },
    });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ created: 2, updated: 0 });

    const again = await app.inject({
      method: 'POST',
      url: '/admin/regional-uplifts/import',
      headers: bearer(admin),
      payload: { rows: [{ postcode: PC_A, locality: 'Werribee', state: 'VIC', hourlyUplift: '45' }] },
    });
    expect(again.json()).toEqual({ created: 0, updated: 1 });
    const rows = await prisma.regionalUplift.findMany({ where: { postcode: PC_A } });
    expect(rows).toHaveLength(1);
    expect(Number(rows[0]!.hourlyUplift)).toBe(45);
  });

  it('rejects a file that lists the same postcode twice, writing nothing', { timeout: 300_000 }, async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/admin/regional-uplifts/import/preview',
      headers: bearer(admin),
      payload: { rows: [
        { postcode: `${TAG}C`, hourlyUplift: '10' },
        { postcode: `${TAG}C`, hourlyUplift: '20' },
      ] },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().invalid).toBe(1);
    expect(await prisma.regionalUplift.count({ where: { postcode: `${TAG}C` } })).toBe(0);
  });

  it('sales cannot import', { timeout: 300_000 }, async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/admin/regional-uplifts/import',
      headers: bearer(sales),
      payload: { rows: [{ postcode: `${TAG}D`, hourlyUplift: '10' }] },
    });
    expect(res.statusCode).toBe(403);
  });
});

describe('uplift used in pricing', () => {
  it('a matching postcode replaces the location uplift; deprecated / unknown / blank fall back', { timeout: 300_000 }, async () => {
    const location = { hourlyUplift: '25' };
    expect(await resolveHourlyUplift({ sitePostcode: PC_A, location })).toEqual({ rate: 45, regionLabel: `Werribee VIC ${PC_A}` });
    expect(await resolveHourlyUplift({ sitePostcode: `${TAG}ZZ`, location })).toEqual({ rate: 25, regionLabel: null });
    expect(await resolveHourlyUplift({ sitePostcode: null, location })).toEqual({ rate: 25, regionLabel: null });
    expect(await resolveHourlyUplift({ sitePostcode: null, location: null })).toEqual({ rate: 0, regionLabel: null });

    await prisma.regionalUplift.update({ where: { postcode: PC_B }, data: { deprecated: true } });
    expect(await resolveHourlyUplift({ sitePostcode: PC_B, location })).toEqual({ rate: 25, regionLabel: null });
  });

  it('a LED screen on a quote with a listed postcode is charged the regional uplift', { timeout: 600_000 }, async () => {
    const product = await prisma.ledProduct.findFirstOrThrow({
      where: {
        deprecated: false,
        minCabinetWMm: { not: null },
        minCabinetHMm: { not: null },
        pixelPitchH: { not: null },
        pixelPitchV: { not: null },
        costPerSqmUsd: { gt: 0 },
      },
      orderBy: { id: 'asc' },
    });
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
        sitePostcode: PC_A,
      },
    });
    expect(create.statusCode).toBe(201);
    const quoteId = create.json().id as string;
    expect((await prisma.quote.findUniqueOrThrow({ where: { id: BigInt(quoteId) } })).sitePostcode).toBe(PC_A);

    const add = await app.inject({
      method: 'POST',
      url: `/quotes/${quoteId}/led-screens`,
      headers: bearer(sales),
      payload: { ledProductId: Number(product.id), desiredWidthMm: 1500, desiredHeightMm: 1000 },
    });
    expect(add.statusCode).toBe(201);
    const lines = await prisma.quoteLedCostBreakdown.findMany({ where: { screen: { quoteId: BigInt(quoteId) } } });
    const uplift = lines.find((l) => l.lineLabel.includes('hourly uplift'));
    expect(uplift?.lineLabel).toContain(`Regional hourly uplift — Werribee VIC ${PC_A}`);
    expect(uplift?.lineLabel).toContain('× $45)');

    // Clearing the postcode on the quote is allowed (null) and stored as null.
    const clear = await app.inject({
      method: 'PATCH',
      url: `/quotes/${quoteId}`,
      headers: bearer(sales),
      payload: { sitePostcode: null },
    });
    expect(clear.statusCode).toBe(200);
    expect((await prisma.quote.findUniqueOrThrow({ where: { id: BigInt(quoteId) } })).sitePostcode).toBeNull();
  });
});
