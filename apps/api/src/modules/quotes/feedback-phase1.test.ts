import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { prisma } from '@quotezen/db';
import { buildApp } from '../../app.js';
import { loadConfig } from '../../config.js';
import { ledMetalworkSummary } from './outputs.js';
import type { QuoteWithChildren } from './repository.js';

/**
 * Feedback 01/12 — Phase 1 API changes:
 *  #45 each priced screen section carries its own margin (admin only, cost-derived);
 *  #59 the quote PDF lists an LED screen's metalwork (frame / back cover / trim + frame note).
 */

type LedScreen = QuoteWithChildren['ledScreens'][number];
const screenWith = (lines: Array<{ lineLabel: string; category: string; sell: number }>, frameNote: string | null = null) =>
  ({ costBreakdown: lines.map((l) => ({ ...l, sell: String(l.sell) })), frameNote }) as unknown as LedScreen;

describe('#59 ledMetalworkSummary (pure)', () => {
  it('lists the priced frame / back cover / trim lines and the frame note', () => {
    const s = screenWith(
      [
        { lineLabel: 'Frame — Box frame', category: 'frame_trim', sell: 500 },
        { lineLabel: 'Back cover', category: 'frame_trim', sell: 120 },
        { lineLabel: 'Trim (none)', category: 'frame_trim', sell: 0 },
        { lineLabel: 'GOB — LEDful GOB', category: 'frame_trim', sell: 900 },
        { lineLabel: 'LED supply', category: 'supply', sell: 20000 },
      ],
      'Powder-coat black',
    );
    expect(ledMetalworkSummary(s)).toBe('Frame — Box frame, Back cover; Powder-coat black');
  });
  it('is null when the screen has no metalwork', () => {
    expect(ledMetalworkSummary(screenWith([{ lineLabel: 'Frame (none)', category: 'frame_trim', sell: 0 }]))).toBeNull();
  });
});

const JOB_PREFIX = `TESTFB1-${process.pid}-`;
let app: FastifyInstance;
const tokens: Record<string, string> = {};
const bearer = (t: string) => ({ authorization: `Bearer ${t}` });

type Section = { type: string; screenId?: string; margin?: string | null };
type Price = { sections: Section[]; totals: { margin: string | null } };

describe('#45 margin per screen (live DB)', () => {
  beforeAll(async () => {
    app = await buildApp(loadConfig());
    for (const who of ['admin', 'sales']) {
      tokens[who] = (
        await app.inject({ method: 'POST', url: '/auth/login', payload: { email: `${who}@quotezen.local`, password: 'demo' } })
      ).json().token as string;
    }
  }, 300_000);

  afterAll(async () => {
    await prisma.quote.deleteMany({ where: { jobReference: { startsWith: JOB_PREFIX } } });
    await app.close();
    await prisma.$disconnect();
  });

  it('each LED section has its own margin for admin (= the quote margin with one screen); hidden for sales', { timeout: 600_000 }, async () => {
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
        headers: bearer(tokens.sales!),
        payload: { jobReference: `${JOB_PREFIX}${Math.floor(Math.random() * 1e9)}`, currencyCode: 'AUD', resellerMarkup: 0 },
      })
    ).json().id as string;
    const add = await app.inject({
      method: 'POST',
      url: `/quotes/${quoteId}/led-screens`,
      headers: bearer(tokens.sales!),
      payload: { ledProductId: Number(product.id), desiredWidthMm: 1500, desiredHeightMm: 1000 },
    });
    expect(add.statusCode).toBe(201);
    // Any client/system default discount would lower the QUOTE margin but not the screen's own, so
    // pin the quote discount to 0 for a like-for-like comparison.
    await app.inject({ method: 'PATCH', url: `/quotes/${quoteId}`, headers: bearer(tokens.admin!), payload: { discountPct: 0 } });

    const price = async (who: string): Promise<Price> =>
      (await app.inject({ method: 'POST', url: `/quotes/${quoteId}/price`, headers: bearer(tokens[who]!) })).json() as Price;

    const admin = await price('admin');
    const led = admin.sections.find((s) => s.type === 'led')!;
    expect(led.margin).not.toBeNull();
    expect(Number(led.margin)).toBeCloseTo(Number(admin.totals.margin), 3);

    const sales = await price('sales');
    for (const s of sales.sections) expect(s.margin ?? null).toBeNull();
  });
});
