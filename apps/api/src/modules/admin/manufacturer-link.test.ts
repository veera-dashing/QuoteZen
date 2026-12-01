import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { prisma } from '@quotezen/db';
import { buildApp } from '../../app.js';
import { loadConfig } from '../../config.js';

/**
 * LED products are linked to their manufacturer from the vendor name when no manufacturerId is given —
 * on add, edit and CSV/JSON import. Created rows use the `ZZ-MFR-` model prefix and are deleted after.
 */
const PREFIX = `ZZ-MFR-${process.pid}-`;
let app: FastifyInstance;
let token: string;
const auth = () => ({ authorization: `Bearer ${token}` });
const model = (s: string) => `${PREFIX}${s}-${Math.floor(Math.random() * 1e9)}`;
let zonePro: bigint;
let muxwave: bigint;

beforeAll(async () => {
  app = await buildApp(loadConfig());
  token = (
    await app.inject({ method: 'POST', url: '/auth/login', payload: { email: 'admin@quotezen.local', password: 'demo' } })
  ).json().token as string;
  zonePro = (await prisma.manufacturer.findFirstOrThrow({ where: { name: 'ZonePro' } })).id;
  muxwave = (await prisma.manufacturer.findFirstOrThrow({ where: { name: 'Muxwave' } })).id;
});

afterAll(async () => {
  await prisma.ledProduct.deleteMany({ where: { model: { startsWith: PREFIX } } });
  await app.close();
  await prisma.$disconnect();
});

const create = (payload: Record<string, unknown>) =>
  app.inject({ method: 'POST', url: '/admin/led-products', headers: auth(), payload });
const linkOf = async (id: string) =>
  (await prisma.ledProduct.findUniqueOrThrow({ where: { id: BigInt(id) } })).manufacturerId;

describe('LED product ↔ manufacturer link from vendor', () => {
  it('add: links by vendor name, ignoring case and spaces', { timeout: 300_000 }, async () => {
    const res = await create({ model: model('add'), vendor: '  zonepro ' });
    expect(res.statusCode).toBe(201);
    expect(await linkOf(res.json().id)).toBe(zonePro);
  });

  it('edit: changing the vendor re-links; an explicit manufacturerId wins; unknown vendor leaves it', { timeout: 300_000 }, async () => {
    const id = (await create({ model: model('edit'), vendor: 'ZonePro' })).json().id as string;
    const patch = (payload: Record<string, unknown>) =>
      app.inject({ method: 'PATCH', url: `/admin/led-products/${id}`, headers: auth(), payload });

    expect((await patch({ vendor: 'Muxwave', manufacturerId: null })).statusCode).toBe(200);
    expect(await linkOf(id)).toBe(muxwave);

    expect((await patch({ vendor: 'Muxwave', manufacturerId: Number(zonePro) })).statusCode).toBe(200);
    expect(await linkOf(id)).toBe(zonePro);

    const unknown = (await create({ model: model('unknown'), vendor: 'NoSuchBrand' })).json().id as string;
    expect(await linkOf(unknown)).toBeNull();
  });

  it('import: rows with only a vendor are linked', { timeout: 300_000 }, async () => {
    const m = model('import');
    const res = await app.inject({
      method: 'POST',
      url: '/admin/led-products/import',
      headers: auth(),
      payload: { rows: [{ model: m, vendor: 'Muxwave' }] },
    });
    expect(res.statusCode).toBe(200);
    const row = await prisma.ledProduct.findFirstOrThrow({ where: { model: m } });
    expect(row.manufacturerId).toBe(muxwave);
  });
});
