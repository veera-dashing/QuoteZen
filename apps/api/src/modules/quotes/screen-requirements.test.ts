import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { prisma } from '@quotezen/db';
import { moduleTypeOf, ratioWithin, serviceAccessKind } from '@quotezen/calc';
import { buildApp } from '../../app.js';
import { loadConfig } from '../../config.js';

/**
 * New-flow screen requirements on the screen finder (feedback #16, #22/#34, #26/#50, #46): every option
 * returned honours the requested service type, module type, cut-cabinet rule and ±3% aspect ratio.
 */
const JOB_PREFIX = `TESTSR-${process.pid}-`;
let app: FastifyInstance;
let sales = '';
let quoteId = '';
const bearer = (t: string) => ({ authorization: `Bearer ${t}` });
const OPENING = { desiredWidthMm: 2000, desiredHeightMm: 1125, allowRotation: false };

type Opt = { productId: string; widthMm: number; heightMm: number; cutCabinetSuggested: boolean };
const configure = async (extra: Record<string, unknown>) => {
  const res = await app.inject({
    method: 'POST',
    url: `/quotes/${quoteId}/screens/configure`,
    headers: bearer(sales),
    payload: { ...OPENING, ...extra },
  });
  expect(res.statusCode).toBe(200);
  return res.json() as { options: Opt[]; reasons: string[] };
};
const productsOf = async (opts: Opt[]) =>
  prisma.ledProduct.findMany({ where: { id: { in: [...new Set(opts.map((o) => BigInt(o.productId)))] } } });

beforeAll(async () => {
  app = await buildApp(loadConfig());
  sales = (await app.inject({ method: 'POST', url: '/auth/login', payload: { email: 'sales@quotezen.local', password: 'demo' } })).json()
    .token as string;
  const create = await app.inject({
    method: 'POST',
    url: '/quotes',
    headers: bearer(sales),
    payload: { jobReference: `${JOB_PREFIX}${Math.floor(Math.random() * 1e9)}`, currencyCode: 'AUD', resellerMarkup: 0 },
  });
  expect(create.statusCode).toBe(201);
  quoteId = create.json().id as string;
}, 300_000);

afterAll(async () => {
  await prisma.quote.deleteMany({ where: { jobReference: { startsWith: JOB_PREFIX } } });
  await app.close();
  await prisma.$disconnect();
});

describe('screen requirements filter the screen finder', () => {
  it('no requirements → unchanged (options exist)', { timeout: 300_000 }, async () => {
    const r = await configure({});
    expect(r.options.length).toBeGreaterThan(0);
  });

  it('service type: rear keeps only rear or dual-service products', { timeout: 300_000 }, async () => {
    const r = await configure({ serviceType: 'rear' });
    for (const p of await productsOf(r.options)) {
      expect(['rear', 'both', null]).toContain(serviceAccessKind(p.serviceAccess));
    }
  });

  it('module type: COB keeps only COB panels; SMD excludes COB and GOB-included', { timeout: 300_000 }, async () => {
    const cob = await configure({ moduleType: 'cob' });
    for (const p of await productsOf(cob.options)) expect(moduleTypeOf(p)).toBe('cob');
    const smd = await configure({ moduleType: 'smd' });
    for (const p of await productsOf(smd.options)) expect(moduleTypeOf(p)).toBe('smd');
  });

  it('cut cabinets excluded → whole-cabinet builds only, and the smaller / larger builds are kept (#50)', { timeout: 300_000 }, async () => {
    const r = await configure({ allowCutCabinets: false });
    expect(r.options.every((o) => !o.cutCabinetSuggested)).toBe(true);
    // Every build is whole cabinets already, so nothing is removed — only the "cut to fit" suggestion.
    const all = await configure({});
    expect(r.options.length).toBe(all.options.length);
  });

  it('module type GOB also offers SMD panels (GOB added as coating), never COB (#22)', { timeout: 300_000 }, async () => {
    const gob = await configure({ moduleType: 'gob' });
    for (const p of await productsOf(gob.options)) expect(moduleTypeOf(p)).not.toBe('cob');
  });

  it('required ratio → every build is within ±3% of it', { timeout: 300_000 }, async () => {
    const r = await configure({ requiredRatio: 16 / 9 });
    expect(r.options.length).toBeGreaterThan(0);
    expect(r.options.every((o) => ratioWithin(o.widthMm, o.heightMm, 16 / 9))).toBe(true);
  });
});
