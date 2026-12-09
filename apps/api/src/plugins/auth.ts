import fp from 'fastify-plugin';
import fastifyJwt from '@fastify/jwt';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { prisma } from '@quotezen/db';
import type { UserRole } from '@quotezen/shared';
import type { AppConfig } from '../config.js';

/** Shape of the signed JWT payload / the authenticated user on the request. */
export interface AuthUser {
  id: string;
  email: string;
  role: UserRole;
}

declare module 'fastify' {
  interface FastifyInstance {
    /** preHandler that rejects unauthenticated requests (401). */
    authenticate: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
    /** preHandler factory that requires one of the given roles (403 otherwise). */
    requireRole: (
      ...roles: UserRole[]
    ) => (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  }
}

declare module '@fastify/jwt' {
  interface FastifyJWT {
    payload: AuthUser;
    user: AuthUser;
  }
}

/** Response header carrying a renewed token (exposed to the browser via CORS). */
export const REFRESH_TOKEN_HEADER = 'x-refresh-token';

export const authPlugin = fp(
  async (app, opts: { config: AppConfig }) => {
    await app.register(fastifyJwt, {
      secret: opts.config.JWT_SECRET,
      sign: { expiresIn: opts.config.JWT_EXPIRES_IN },
    });

    /**
     * Sliding session: once a valid token is past half its life, send a fresh one back in the
     * X-Refresh-Token header so someone working all day is never logged out mid-quote. Renewal
     * re-reads the user, so a deactivated user is not renewed and a changed role takes effect.
     * An idle token still expires on schedule.
     */
    const maybeRenew = async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
      const { iat, exp } = request.user as AuthUser & { iat?: number; exp?: number };
      if (!iat || !exp) return;
      const now = Math.floor(Date.now() / 1000);
      if (now - iat < (exp - iat) / 2) return;
      const user = await prisma.user.findUnique({
        where: { id: BigInt(request.user.id) },
        include: { role: true },
      });
      if (!user || !user.isActive) return;
      const token = app.jwt.sign({ id: user.id.toString(), email: user.email, role: user.role.name as UserRole });
      void reply.header(REFRESH_TOKEN_HEADER, token);
    };

    app.decorate('authenticate', async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        await request.jwtVerify();
      } catch {
        await reply.code(401).send({ error: { code: 'unauthorized', message: 'Authentication required' } });
        return;
      }
      await maybeRenew(request, reply);
    });

    app.decorate('requireRole', (...roles: UserRole[]) => {
      return async (request: FastifyRequest, reply: FastifyReply) => {
        try {
          await request.jwtVerify();
        } catch {
          await reply.code(401).send({ error: { code: 'unauthorized', message: 'Authentication required' } });
          return;
        }
        if (!roles.includes(request.user.role)) {
          await reply.code(403).send({ error: { code: 'forbidden', message: 'Insufficient role' } });
          return;
        }
        await maybeRenew(request, reply);
      };
    });
  },
  { name: 'auth' },
);
