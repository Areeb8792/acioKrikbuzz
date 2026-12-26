import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import type { Pool } from 'pg';
import type { ServerConfig } from './config.js';
import { createAuthMiddleware } from './auth/middleware.js';
import { createAuthRouter } from './api/authRoutes.js';
import { createMatchRouter } from './api/matchRoutes.js';
import { createPredictionRouter } from './api/predictionRoutes.js';
import type { DemoSimulator } from './simulator/engine.js';

export interface AppDependencies {
  pool: Pool;
  config: ServerConfig;
  getSimulator: () => DemoSimulator | null;
}

export function createApp({ pool, config, getSimulator }: AppDependencies): Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '64kb' }));

  const auth = createAuthMiddleware(pool, config.jwtSecret);

  app.get('/api/health', (_req, res) => {
    res.status(200).json({ status: 'ok' });
  });

  app.get('/api/ready', async (_req, res) => {
    try {
      await pool.query('SELECT 1');
      const sim = getSimulator();
      const simStatus = sim?.status ?? null;
      res.status(200).json({
        status: 'ready',
        db: 'ok',
        simulator: simStatus,
      });
    } catch (err) {
      res.status(503).json({
        status: 'not_ready',
        error: err instanceof Error ? err.message : 'Database check failed',
      });
    }
  });

  app.use('/api/auth', createAuthRouter(pool, config.jwtSecret, config.jwtExpiresIn, auth.requireAuth));
  app.use('/api/matches', createMatchRouter(pool, auth, getSimulator));
  app.use('/api/matches', createPredictionRouter(pool, auth));

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API route not found' });
  });

  // Serve built SPA in production / single-origin mode after API handling
  const webDistDir = path.resolve(import.meta.dirname, '../../web/dist');
  const indexHtmlPath = path.join(webDistDir, 'index.html');
  if (fs.existsSync(indexHtmlPath)) {
    app.use(express.static(webDistDir, { index: false }));
    app.get(/^(?!\/api(?:\/|$)|\/ws(?:\/|$)).*/, (_req, res) => {
      res.sendFile(indexHtmlPath);
    });
  }

  // Malformed JSON or unhandled API error handler (strictly JSON, never HTML)
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof SyntaxError && 'status' in err && (err as { status?: number }).status === 400) {
      res.status(400).json({ error: 'Malformed JSON body' });
      return;
    }
    console.error('[server] unhandled error:', err);
    res.status(500).json({ error: 'Internal server error' });
  });

  return app;
}
