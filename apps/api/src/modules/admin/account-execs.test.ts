import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { prisma } from '@quotezen/db';
import { buildApp } from '../../app.js';
import { loadConfig } from '../../config.js';

/**
 * Feedback #5 — GET /users/account-execs: every ACTIVE portal user with their role, for the quote's
 * Account Exec drop-down. Readable by any signed-in role (not only admin); no auth → 401.
 */
let app: FastifyInstance;
const tokens: Record<string, string> = {};

beforeAll(async () => {
  app = await buildApp(loadConfig());
  for (const who of ['sales', 'viewer']) {
    tokens[who] = (
      await app.inject({ method: 'POST', url: '/auth/login', payload: { email: `${who}@quotezen.local`, password: 'demo' } })
    ).json().token as string;
  }
}, 300_000);

afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
});

describe('GET /users/account-execs', () => {
  it('lists exactly the active users, each with name and role, for a non-admin', { timeout: 300_000 }, async () => {
    const res = await app.inject({ method: 'GET', url: '/users/account-execs', headers: { authorization: `Bearer ${tokens.sales}` } });
    expect(res.statusCode).toBe(200);
    const list = res.json() as Array<{ id: string; name: string; role: string }>;
    const active = await prisma.user.findMany({ where: { isActive: true }, select: { id: true } });
    expect(list.map((u) => String(u.id)).sort()).toEqual(active.map((u) => u.id.toString()).sort());
    for (const u of list) {
      expect(u.name).toBeTruthy();
      expect(['admin', 'sales', 'viewer', 'director', 'manager']).toContain(u.role);
      expect(u).not.toHaveProperty('email');
    }
  });

  it('a viewer can read it; no token is 401', { timeout: 300_000 }, async () => {
    const viewer = await app.inject({ method: 'GET', url: '/users/account-execs', headers: { authorization: `Bearer ${tokens.viewer}` } });
    expect(viewer.statusCode).toBe(200);
    const anon = await app.inject({ method: 'GET', url: '/users/account-execs' });
    expect(anon.statusCode).toBe(401);
  });
});
