import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { prisma } from '@quotezen/db';
import { buildApp } from '../../app.js';
import { loadConfig } from '../../config.js';

/**
 * Margin must not change with a LED screen's quantity: its cost-breakdown lines are per unit, so cost
 * and sell both scale by qty. (Cost used to be summed per unit while sell was × qty, so a qty-3 screen
 * showed a far higher margin than the same screen at qty 1 — and could slip past the approval gates.)
 * Live-DB integration; the quote uses the job-ref prefix and is deleted afterwards.
 */
const JOB_PREFIX = `TESTMQTY-${process.pid}-`;
let app: FastifyInstance;
let token: string;
const auth = () => ({ authorization: `Bearer ${token}` });

type Price = { totals: { margin: string | null; marginBasis: { cost: string; sellBeforeDiscount: string } | null } };

beforeAll(async () => {
  app = await buildApp(loadConfig());
  token = (
    await app.inject({ method: 'POST', url: '/auth/login', payload: { email: 'admin@quotezen.local', password: 'demo' } })
  ).json().token as string;
});

afterAll(async () => {
  await prisma.quote.deleteMany({ where: { jobReference: { startsWith: JOB_PREFIX } } });
  await app.close();
  await prisma.$disconnect();
});

describe('margin with LED screen quantity', () => {
  it('is the same at qty 1 and qty 3 (cost and sell both scale by qty)', { timeout: 600_000 }, async () => {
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
    const quoteId = (
      await app.inject({
        method: 'POST',
        url: '/quotes',
        headers: auth(),
        payload: { jobReference: `${JOB_PREFIX}${Math.floor(Math.random() * 1e9)}`, currencyCode: 'AUD' },
      })
    ).json().id as string;
    const add = await app.inject({
      method: 'POST',
      url: `/quotes/${quoteId}/led-screens`,
      headers: auth(),
      payload: { ledProductId: Number(product.id), desiredWidthMm: 1500, desiredHeightMm: 1000 },
    });
    expect(add.statusCode).toBe(201);
    const screenId = add.json().id as string;

    const price = async (): Promise<Price> =>
      (await app.inject({ method: 'POST', url: `/quotes/${quoteId}/price`, headers: auth() })).json() as Price;

    const one = await price();
    const qty = await app.inject({
      method: 'PATCH',
      url: `/quotes/${quoteId}/led-screens/${screenId}/qty`,
      headers: auth(),
      payload: { qty: 3 },
    });
    expect(qty.statusCode).toBe(200);
    const three = await price();

    // Cost and sell both triple…
    expect(Number(three.totals.marginBasis!.cost)).toBeCloseTo(Number(one.totals.marginBasis!.cost) * 3, 1);
    expect(Number(three.totals.marginBasis!.sellBeforeDiscount)).toBeCloseTo(
      Number(one.totals.marginBasis!.sellBeforeDiscount) * 3,
      1,
    );
    // …so the margin is unchanged.
    expect(Number(three.totals.margin)).toBeCloseTo(Number(one.totals.margin), 3);
  });
});
