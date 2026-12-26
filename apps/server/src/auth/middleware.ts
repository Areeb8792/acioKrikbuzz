import type { NextFunction, Request, Response } from 'express';
import type { Pool } from 'pg';
import type { UserPublic } from '@krikbuzz/contracts';
import { verifyAccessToken } from './jwt.js';

export interface AuthenticatedRequest extends Request {
  user?: UserPublic;
}

export function createAuthMiddleware(pool: Pool, jwtSecret: string) {
  const authenticateOptional = async (
    req: AuthenticatedRequest,
    _res: Response,
    next: NextFunction,
  ) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return next();
    }
    const token = authHeader.slice('Bearer '.length).trim();
    if (!token) return next();

    try {
      const claims = await verifyAccessToken(token, jwtSecret);
      const userRes = await pool.query<UserPublic>(
        'SELECT id, email, name, role FROM users WHERE id = $1',
        [claims.sub],
      );
      if (userRes.rows[0]) {
        req.user = userRes.rows[0];
      }
    } catch {
      // Invalid token in optional auth simply leaves req.user undefined
    }
    return next();
  };

  const requireAuth = async (
    req: AuthenticatedRequest,
    res: Response,
    next: NextFunction,
  ) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const token = authHeader.slice('Bearer '.length).trim();
    if (!token) {
      res.status(401).json({ error: 'Missing bearer token' });
      return;
    }

    try {
      const claims = await verifyAccessToken(token, jwtSecret);
      const userRes = await pool.query<UserPublic>(
        'SELECT id, email, name, role FROM users WHERE id = $1',
        [claims.sub],
      );
      const user = userRes.rows[0];
      if (!user) {
        res.status(401).json({ error: 'User account not found' });
        return;
      }
      req.user = user;
      next();
    } catch {
      res.status(401).json({ error: 'Invalid or expired token' });
    }
  };

  const requireAdmin = async (
    req: AuthenticatedRequest,
    res: Response,
    next: NextFunction,
  ) => {
    await requireAuth(req, res, () => {
      if (!req.user) return;
      if (req.user.role !== 'admin') {
        res.status(403).json({ error: 'Admin role required' });
        return;
      }
      next();
    });
  };

  return { authenticateOptional, requireAuth, requireAdmin };
}
