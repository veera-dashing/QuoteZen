import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { prisma } from '@quotezen/db';
import { buildApp } from '../../app.js';
import { loadConfig } from '../../config.js';

/**
 * Feedback 01/12 — #67 Clone a screen (live DB; the quote uses a job-ref prefix and is deleted after).
 *  - LED: the copy now also keeps the questionnaire answers, labour-hours override and shared-controller
 *    flag (they were dropped before);
 *  - LCD: new endpoint — the copy has the same display / items and price, named "(copy)".
 */
const JOB_PREFIX = `TESTFB2-${process.pid}-`;
let app: FastifyInstance;
let token: string;
const auth = () => ({ authorization: `Bearer ${token}` });

beforeAll(async () => {
  app = await buildApp(loadConfig());
  token = (
    await app.inject({ method: 'POST', url: '/auth/login', payload: { email: 'admin@quotezen.local', password: 'demo' } })
  ).json().token as string;
}, 300_000);

afterAll(async () => {
  await prisma.quote.deleteMany({ where: { jobReference: { startsWith: JOB_PREFIX } } });
  await app.close();
  await prisma.$disconnect();
});

const newQuote = async () =>
  (
    await app.inject({
      method: 'POST',
      url: '/quotes',
      headers: auth(),
      payload: { jobReference: `${JOB_PREFIX}${Math.floor(Math.random() * 1e9)}`, currencyCode: 'AUD' },
    })
  ).json().id as string;

describe('#67 clone a screen', () => {
  it('LED clone keeps the questionnaire answers and labour-hours override', { timeout: 600_000 }, async () => {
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
    const quoteId = await newQuote();
    const add = await app.inject({
      method: 'POST',
      url: `/quotes/${quoteId}/led-screens`,
      headers: auth(),
      payload: {
        ledProductId: Number(product.id),
        desiredWidthMm: 1500,
        desiredHeightMm: 1000,
        screenName: 'Lobby',
        intakeAnswers: { environment: 'Indoor', directSunlight: 'Yes' },
        labourHoursOverride: 7,
      },
    });
    expect(add.statusCode).toBe(201);
    const sourceId = add.json().id as string;

    const dup = await app.inject({ method: 'POST', url: `/quotes/${quoteId}/led-screens/${sourceId}/duplicate`, headers: auth(), payload: {} });
    expect(dup.statusCode).toBe(201);
    const copy = await prisma.quoteLedScreen.findUniqueOrThrow({ where: { id: BigInt(dup.json().id as string) } });
    expect(copy.screenName).toBe('Lobby (copy)');
    expect(copy.intakeAnswers).toMatchObject({ environment: 'Indoor', directSunlight: 'Yes' });
    expect(Number(copy.labourHoursOverride)).toBe(7);
  });

  it('LCD clone copies the screen and its items', { timeout: 600_000 }, async () => {
    const display = await prisma.displayCatalog.findFirstOrThrow({
      where: { deprecated: false, category: { contains: 'Indoor' }, sell: { gt: 0 } },
      orderBy: { id: 'asc' },
    });
    const quoteId = await newQuote();
    const add = await app.inject({
      method: 'POST',
      url: `/quotes/${quoteId}/lcd-screens`,
      headers: auth(),
      payload: {
        screenName: 'Menu board',
        displayId: Number(display.id),
        items: [
          { itemType: 'display', displayId: Number(display.id), qty: 1 },
          { itemType: 'labour', description: 'Extra labour', qty: 2, unitCost: 50, unitSell: 80 },
        ],
      },
    });
    expect(add.statusCode).toBe(201);
    const sourceId = add.json().id as string;

    const dup = await app.inject({ method: 'POST', url: `/quotes/${quoteId}/lcd-screens/${sourceId}/duplicate`, headers: auth(), payload: {} });
    expect(dup.statusCode).toBe(201);
    const [source, copy] = await Promise.all([
      prisma.quoteLcdScreen.findUniqueOrThrow({ where: { id: BigInt(sourceId) }, include: { items: true } }),
      prisma.quoteLcdScreen.findUniqueOrThrow({ where: { id: BigInt(dup.json().id as string) }, include: { items: true } }),
    ]);
    expect(copy.screenName).toBe('Menu board (copy)');
    expect(copy.displayId).toBe(source.displayId);
    expect(copy.priceTotal?.toString()).toBe(source.priceTotal?.toString());
    const shape = (items: typeof source.items) =>
      items.map((i) => `${i.itemType}|${i.displayId ?? ''}|${i.description ?? ''}|${i.qty}|${i.unitCost ?? ''}|${i.unitSell ?? ''}`).sort();
    expect(shape(copy.items)).toEqual(shape(source.items));
    expect(copy.items.length).toBeGreaterThan(0);

    // A viewer-safe 404 for a screen that isn't on this quote.
    const missing = await app.inject({ method: 'POST', url: `/quotes/${quoteId}/lcd-screens/999999999/duplicate`, headers: auth(), payload: {} });
    expect(missing.statusCode).toBe(404);
  });
});
