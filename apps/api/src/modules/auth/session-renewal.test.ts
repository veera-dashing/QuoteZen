import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { prisma } from '@quotezen/db';
import { buildApp } from '../../app.js';
import { loadConfig } from '../../config.js';

/**
 * Sliding session. A token past half its life gets a fresh one back in X-Refresh-Token, so an
 * active user is never logged out mid-quote; a fresh token gets none; an expired token is still a
 * 401; a user who no longer exists / is inactive is not renewed.
 */
let app: FastifyInstance;
let sales: { id: string; email: string };
let admin: { id: string; email: string };

const HOUR = 3600;
const now = () => Math.floor(Date.now() / 1000);
/** Sign a token as if it had been issued `ageSec` ago (lifetime comes from JWT_EXPIRES_IN, 12h). */
const tokenAged = (user: { id: string; email: string }, role: string, ageSec: number) =>
  app.jwt.sign({ id: user.id, email: user.email, role, iat: now() - ageSec } as never);
const get = (url: string, token: string) =>
  app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } });

beforeAll(async () => {
  app = await buildApp(loadConfig());
  const find = async (email: string) => {
    const u = await prisma.user.findUniqueOrThrow({ where: { email } });
    return { id: u.id.toString(), email: u.email };
  };
  sales = await find('sales@quotezen.local');
  admin = await find('admin@quotezen.local');
});

afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
});

describe('session renewal', () => {
  it('a fresh token is not renewed', async () => {
    const res = await get('/catalog/currencies', tokenAged(sales, 'sales', 60));
    expect(res.statusCode).toBe(200);
    expect(res.headers['x-refresh-token']).toBeUndefined();
  });

  it('a token past half its life is renewed, and the new token works', async () => {
    const res = await get('/catalog/currencies', tokenAged(sales, 'sales', 7 * HOUR));
    expect(res.statusCode).toBe(200);
    const fresh = res.headers['x-refresh-token'];
    expect(typeof fresh).toBe('string');

    const payload = app.jwt.decode<{ id: string; role: string; iat: number; exp: number }>(fresh as string)!;
    expect(payload.id).toBe(sales.id);
    expect(payload.role).toBe('sales');
    expect(payload.iat).toBeGreaterThanOrEqual(now() - 5);
    expect(payload.exp - payload.iat).toBe(12 * HOUR);

    const again = await get('/auth/me', fresh as string);
    expect(again.statusCode).toBe(200);
  });

  it('role-gated routes renew too', async () => {
    const res = await get('/admin/audit', tokenAged(admin, 'admin', 7 * HOUR));
    expect(res.statusCode).toBe(200);
    expect(res.headers['x-refresh-token']).toBeDefined();
  });

  it('an expired token is still rejected', async () => {
    const res = await get('/catalog/currencies', tokenAged(sales, 'sales', 13 * HOUR));
    expect(res.statusCode).toBe(401);
    expect(res.headers['x-refresh-token']).toBeUndefined();
  });

  it('a user who no longer exists is not renewed', async () => {
    const ghost = { id: '999999999', email: 'ghost@quotezen.local' };
    const res = await get('/catalog/currencies', tokenAged(ghost, 'sales', 7 * HOUR));
    expect(res.headers['x-refresh-token']).toBeUndefined();
  });

  it('the header is exposed to the browser via CORS', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/catalog/currencies',
      headers: { authorization: `Bearer ${tokenAged(sales, 'sales', 60)}`, origin: 'http://localhost:3000' },
    });
    expect(String(res.headers['access-control-expose-headers'])).toContain('x-refresh-token');
  });
});
