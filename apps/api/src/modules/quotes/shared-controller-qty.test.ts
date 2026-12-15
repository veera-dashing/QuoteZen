import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { prisma } from '@quotezen/db';
import { buildApp } from '../../app.js';
import { loadConfig } from '../../config.js';

/**
 * Feedback #30 — a shared controller is charged once for the whole row. Changing the screen Qty must
 * re-price the screen, so raising Qty after ticking "Shared controller" does not charge one controller
 * per screen. Also: the options-only PATCH must not clear "Shared controller" when it omits it.
 */
const JOB_PREFIX = `TESTSCQ-${process.pid}-`;
let app: FastifyInstance;
let admin = '';
const bearer = (t: string) => ({ authorization: `Bearer ${t}` });

beforeAll(async () => {
  app = await buildApp(loadConfig());
  admin = (await app.inject({ method: 'POST', url: '/auth/login', payload: { email: 'admin@quotezen.local', password: 'demo' } })).json()
    .token as string;
}, 120_000);

afterAll(async () => {
  await prisma.quote.deleteMany({ where: { jobReference: { startsWith: JOB_PREFIX } } });
  await app.close();
  await prisma.$disconnect();
});

const controllerLine = async (screenId: string) =>
  prisma.quoteLedCostBreakdown.findFirst({
    where: { quoteLedScreenId: BigInt(screenId), lineLabel: { contains: 'shared across' } },
  });

describe('shared controller + qty (#30)', () => {
  it('re-prices on a qty change so the controller is split across the screens', async () => {
    const product = await prisma.ledProduct.findFirstOrThrow({
      where: { deprecated: false, minCabinetWMm: { not: null }, minCabinetHMm: { not: null }, pixelPitchH: { not: null }, pixelPitchV: { not: null }, costPerSqmUsd: { gt: 0 } },
      orderBy: { id: 'asc' },
    });
    const controller = await prisma.controller.findFirstOrThrow({ where: { deprecated: false, price: { gt: 0 } }, orderBy: { id: 'asc' } });
    const created = await app.inject({
      method: 'POST',
      url: '/quotes',
      headers: bearer(admin),
      payload: { jobReference: `${JOB_PREFIX}${Math.floor(Math.random() * 1e9)}`, currencyCode: 'AUD', resellerMarkup: 0 },
    });
    const quoteId = created.json().id as string;
    const led = await app.inject({
      method: 'POST',
      url: `/quotes/${quoteId}/led-screens`,
      headers: bearer(admin),
      payload: {
        ledProductId: Number(product.id),
        desiredWidthMm: 1500,
        desiredHeightMm: 1000,
        sharedController: true,
        components: [{ componentType: 'controller', controllerId: Number(controller.id), qty: 1 }],
      },
    });
    expect(led.statusCode).toBe(201);
    const screenId = led.json().id as string;
    // Qty 1: nothing to share yet.
    expect(await controllerLine(screenId)).toBeNull();

    const qty = await app.inject({
      method: 'PATCH',
      url: `/quotes/${quoteId}/led-screens/${screenId}/qty`,
      headers: bearer(admin),
      payload: { qty: 3 },
    });
    expect(qty.statusCode).toBe(200);
    const shared = await controllerLine(screenId);
    expect(shared?.lineLabel).toContain('shared across 3 screens');

    // An options-only PATCH that does not mention it keeps "Shared controller" on.
    const patch = await app.inject({
      method: 'PATCH',
      url: `/quotes/${quoteId}/led-screens/${screenId}`,
      headers: bearer(admin),
      payload: { backCover: true },
    });
    expect(patch.statusCode).toBe(200);
    const after = await prisma.quoteLedScreen.findUniqueOrThrow({ where: { id: BigInt(screenId) } });
    expect(after.sharedController).toBe(true);
    expect((await controllerLine(screenId))?.lineLabel).toContain('shared across 3 screens');
  }, 600_000);
});
