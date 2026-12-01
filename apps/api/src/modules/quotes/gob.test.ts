import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { prisma } from '@quotezen/db';
import { buildApp } from '../../app.js';
import { loadConfig } from '../../config.js';
import { gobOptionProtects, isNoGobOption } from './gob.js';

/**
 * "No GOB" is not GOB: it takes the no-GOB spares rate (15%) and leaves the fine-pitch "GOB required"
 * check in force — like choosing nothing. Every other GOB option (paid GOB, LOB, "GOB Included in
 * Base Price") counts as GOB-protected (10% spares, requirement met).
 */
describe('GOB option rule (pure)', () => {
  it.each(['No GOB', 'no gob', '  NO GOB  ', 'NoGOB'])('"%s" is not GOB protection', (name) => {
    expect(isNoGobOption(name)).toBe(true);
    expect(gobOptionProtects({ name })).toBe(false);
  });
  it.each(['LEDful GOB', 'ZonePro GOB', 'LEDful LOB', 'GOB Included in Base Price'])('"%s" is GOB protection', (name) => {
    expect(gobOptionProtects({ name })).toBe(true);
  });
  it('no option chosen is not GOB protection', () => {
    expect(gobOptionProtects(null)).toBe(false);
    expect(gobOptionProtects(undefined)).toBe(false);
  });
});

const JOB_PREFIX = `TESTNOGOB-${process.pid}-`;
let app: FastifyInstance;
let token: string;
const auth = () => ({ authorization: `Bearer ${token}` });
let productId: bigint;
let originalGobIncluded: boolean | null = null;

describe('No GOB in pricing and validation (live DB)', () => {
  beforeAll(async () => {
    app = await buildApp(loadConfig());
    token = (
      await app.inject({ method: 'POST', url: '/auth/login', payload: { email: 'admin@quotezen.local', password: 'demo' } })
    ).json().token as string;
    // A fine-pitch (< 2.5mm, so GOB is required) product, temporarily NOT GOB-included.
    const product = await prisma.ledProduct.findFirstOrThrow({
      where: {
        deprecated: false,
        minCabinetWMm: { not: null },
        minCabinetHMm: { not: null },
        pixelPitchV: { not: null },
        costPerSqmUsd: { gt: 0 },
        pixelPitchH: { lt: 2.5 },
      },
      orderBy: { id: 'asc' },
    });
    productId = product.id;
    originalGobIncluded = product.gobIncluded;
    await prisma.ledProduct.update({ where: { id: productId }, data: { gobIncluded: false } });
  }, 300_000);

  afterAll(async () => {
    await prisma.ledProduct.update({ where: { id: productId }, data: { gobIncluded: originalGobIncluded } }).catch(() => undefined);
    await prisma.quote.deleteMany({ where: { jobReference: { startsWith: JOB_PREFIX } } });
    await app.close();
    await prisma.$disconnect();
  });

  /** Add the screen with the given GOB option; return its spares/supply ratio and validation rules. */
  const screenWith = async (gobId: bigint) => {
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
      payload: { ledProductId: Number(productId), desiredWidthMm: 1500, desiredHeightMm: 1000, gobId: Number(gobId) },
    });
    expect(add.statusCode).toBe(201);
    const lines = add.json().costBreakdown as Array<{ lineLabel: string; cost: string | null }>;
    const cost = (re: RegExp) => lines.filter((l) => re.test(l.lineLabel)).reduce((a, l) => a + Number(l.cost ?? 0), 0);
    const validation = (await app.inject({ method: 'GET', url: `/quotes/${quoteId}/validate`, headers: auth() })).json();
    const rules = validation.screens.flatMap((s: { findings: Array<{ rule: string }> }) => s.findings.map((f) => f.rule));
    return { sparesShare: cost(/^Spares$/) / cost(/^LED supply/), rules: rules as string[] };
  };

  it('"No GOB" → 15% spares and GOB still required; a real GOB → 10% spares, requirement met', { timeout: 600_000 }, async () => {
    const noGob = await prisma.gobOption.findFirstOrThrow({ where: { name: { equals: 'No GOB', mode: 'insensitive' } } });
    const realGob = await prisma.gobOption.findFirstOrThrow({ where: { price: { gt: 0 } } });

    const withNoGob = await screenWith(noGob.id);
    expect(withNoGob.sparesShare).toBeGreaterThan(0.14); // no-GOB rate (15%)
    expect(withNoGob.rules).toContain('GOB_REQUIRED');

    const withGob = await screenWith(realGob.id);
    expect(withGob.sparesShare).toBeLessThan(0.14); // GOB rate (10%, on supply + GOB)
    expect(withGob.rules).not.toContain('GOB_REQUIRED');
  });
});
