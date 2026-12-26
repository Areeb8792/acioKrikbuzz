import crypto from 'node:crypto';
import { Router, type RequestHandler } from 'express';
import type { Pool } from 'pg';
import {
  LoginRequestSchema,
  SignupRequestSchema,
  type UserPublic,
} from '@krikbuzz/contracts';
import { hashPassword, verifyPassword } from '../auth/password.js';
import { signAccessToken } from '../auth/jwt.js';
import type { AuthenticatedRequest } from '../auth/middleware.js';
import { RollingRateLimiter } from './chatRoutes.js';

export function createAuthRouter(
  pool: Pool,
  jwtSecret: string,
  jwtExpiresIn: string,
  requireAuth: RequestHandler,
  authLimiter = new RollingRateLimiter(30, 60000),
): Router {
  const router = Router();

  router.post('/signup', async (req, res) => {
    const rate = authLimiter.consume(`auth:${req.ip || 'unknown'}`);
    if (!rate.allowed) {
      res.setHeader('Retry-After', String(rate.retryAfterSec));
      res.status(429).json({ error: 'Too many auth requests; please retry shortly.' });
      return;
    }
    const rawBody = req.body as Record<string, unknown> | undefined;
    if (rawBody && typeof rawBody === 'object' && 'role' in rawBody && rawBody.role !== undefined && rawBody.role !== 'fan') {
      res.status(403).json({ error: 'Cannot assign elevated role during signup' });
      return;
    }

    const parsed = SignupRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid signup payload', details: parsed.error.flatten() });
      return;
    }

    const email = parsed.data.email.toLowerCase();
    const passwordHash = await hashPassword(parsed.data.password);
    const id = crypto.randomUUID();

    try {
      const insertRes = await pool.query<UserPublic>(
        `INSERT INTO users (id, email, name, password_hash, role)
         VALUES ($1, $2, $3, $4, 'fan')
         RETURNING id, email, name, role`,
        [id, email, parsed.data.name, passwordHash],
      );
      const user = insertRes.rows[0]!;
      const token = await signAccessToken(user, jwtSecret, jwtExpiresIn);
      res.status(201).json({ token, user });
    } catch (err: unknown) {
      const pgErr = err as { code?: string };
      if (pgErr.code === '23505') {
        res.status(409).json({ error: 'An account with this email already exists' });
        return;
      }
      throw err;
    }
  });

  router.post('/login', async (req, res) => {
    const rate = authLimiter.consume(`auth:${req.ip || 'unknown'}`);
    if (!rate.allowed) {
      res.setHeader('Retry-After', String(rate.retryAfterSec));
      res.status(429).json({ error: 'Too many login attempts; please retry shortly.' });
      return;
    }

    const parsed = LoginRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid login payload', details: parsed.error.flatten() });
      return;
    }

    const email = parsed.data.email.toLowerCase();
    const userRes = await pool.query<UserPublic & { password_hash: string }>(
      'SELECT id, email, name, role, password_hash FROM users WHERE email = $1',
      [email],
    );

    const row = userRes.rows[0];
    if (!row || !(await verifyPassword(parsed.data.password, row.password_hash))) {
      res.status(401).json({ error: 'Invalid email or password' });
      return;
    }

    const user: UserPublic = {
      id: row.id,
      email: row.email,
      name: row.name,
      role: row.role,
    };
    const token = await signAccessToken(user, jwtSecret, jwtExpiresIn);
    res.status(200).json({ token, user });
  });

  router.get('/me', requireAuth, (req: AuthenticatedRequest, res) => {
    res.status(200).json({ user: req.user });
  });

  return router;
}
