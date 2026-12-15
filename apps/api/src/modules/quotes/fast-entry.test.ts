import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { prisma } from '@quotezen/db';
import { buildApp } from '../../app.js';
import { loadConfig } from '../../config.js';

/**
 * Feedback #71 — drop-down lists come from Reference data (option_lists), readable by every role.
 * Feedback #72 — Fast Entry narrows the screen finder by pixel pitch, brightness, manufacturer and
 * transparent; a named service type ("Hanging front") filters as front and is saved as written.
 */
const JOB_PREFIX = `TESTFE-${process.pid}-`;
let app: FastifyInstance;
let admin = '';
let sales = '';
let quoteId = '';
const bearer = (t: string) => ({ authorization: `Bearer ${t}` });
type Opt = { productId: string; pixelPitchMm: number; manufacturerName: string | null };
const configure = async (extra: Record<string, unknown>) => {
  const res = await app.inject({
    method: 'POST',
    url: `/quotes/${quoteId}/screens/configure`,
    headers: bearer(admin),
    payload: { desiredWidthMm: 3000, desiredHeightMm: 1700, allowRotation: true, ...extra },
  });
  expect(res.statusCode).toBe(200);
  return (res.json() as { options: Opt[] }).options;
};

beforeAll(async () => {
  app = await buildApp(loadConfig());
  const login = async (who: string) =>
    (await app.inject({ method: 'POST', url: '/auth/login', payload: { email: `${who}@quotezen.local`, password: 'demo' } })).json()
      .token as string;
  admin = await login('admin');
  sales = await login('sales');
  const create = await app.inject({
    method: 'POST',
    url: '/quotes',
    headers: bearer(admin),
    payload: { jobReference: `${JOB_PREFIX}${Math.floor(Math.random() * 1e9)}`, currencyCode: 'AUD' },
  });
  expect(create.statusCode).toBe(201);
  quoteId = create.json().id as string;
}, 300_000);

afterAll(async () => {
  await prisma.quote.deleteMany({ where: { jobReference: { startsWith: JOB_PREFIX } } });
  await app.close();
  await prisma.$disconnect();
});

describe('drop-down lists (#71)', () => {
  it('serves the lists, grouped and ordered, to a sales user', async () => {
    const res = await app.inject({ method: 'GET', url: '/catalog/option-lists', headers: bearer(sales) });
    expect(res.statusCode).toBe(200);
    const lists = res.json() as Record<string, Array<{ value: string; label: string }>>;
    expect(lists.account_exec?.map((o) => o.value)).toEqual(
      expect.arrayContaining(['Renee Petale', 'Travis Woods', 'Paula Campbell', 'Michael Jayaranjan']),
    );
    expect(lists.service_type?.[0]?.value).toBe('either');
    expect(lists.service_type?.some((o) => o.value === 'Hanging front')).toBe(true);
  });
});

describe('Fast Entry filters (#72)', () => {
  it('pixel pitch range keeps only pitches inside it', async () => {
    const all = await configure({});
    expect(all.length).toBeGreaterThan(0);
    const ranged = await configure({ pitchMinMm: 2, pitchMaxMm: 4 });
    expect(ranged.length).toBeLessThanOrEqual(all.length);
    for (const o of ranged) {
      expect(o.pixelPitchMm).toBeGreaterThanOrEqual(2);
      expect(o.pixelPitchMm).toBeLessThanOrEqual(4);
    }
  }, 300_000);

  it('manufacturer keeps only that manufacturer', async () => {
    const m = await prisma.manufacturer.findFirst({ where: { ledProducts: { some: { deprecated: false } } }, orderBy: { id: 'asc' } });
    if (!m) return;
    const opts = await configure({ manufacturerId: Number(m.id) });
    for (const o of opts) expect(o.manufacturerName).toBe(m.name);
  }, 300_000);

  it('a named service type filters as front and is saved as written', async () => {
    const front = await configure({ serviceType: 'front' });
    const hanging = await configure({ serviceType: 'Hanging front' });
    expect(hanging.map((o) => o.productId)).toEqual(front.map((o) => o.productId));

    const pick = hanging[0];
    if (!pick) return;
    const add = await app.inject({
      method: 'POST',
      url: `/quotes/${quoteId}/led-screens`,
      headers: bearer(admin),
      payload: { ledProductId: Number(pick.productId), desiredWidthMm: 3000, desiredHeightMm: 1700, serviceType: 'Hanging front' },
    });
    expect(add.statusCode).toBe(201);
    const row = await prisma.quoteLedScreen.findUniqueOrThrow({ where: { id: BigInt(add.json().id as string) } });
    expect(row.serviceType).toBe('Hanging front');
  }, 300_000);
});
