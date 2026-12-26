import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import type { Pool } from 'pg';
import type { ChatEvent } from '@krikbuzz/contracts';
import type { ServerConfig } from './config.js';
import { createAuthMiddleware } from './auth/middleware.js';
import { createAuthRouter } from './api/authRoutes.js';
import { createMatchRouter } from './api/matchRoutes.js';
import { createPredictionRouter } from './api/predictionRoutes.js';
import { createChatRouter } from './api/chatRoutes.js';
import { createAskRouter } from './api/askRoutes.js';
import { createExternalRouter } from './api/externalRoutes.js';
import { createPushRouter } from './api/pushRoutes.js';
import {
  createAdminBroadcastRouter,
  createBroadcastRouter,
  createPreferencesRouter,
} from './api/broadcastRoutes.js';
import { BroadcastService } from './broadcast/provider.js';
import { CricketDataProvider, ExternalMatchService } from './cricket/externalProvider.js';
import { WebPushService } from './push/pushService.js';
import type { EventBus } from './realtime/redisBus.js';
import { FakeTestProvider, GeminiProvider, type LlmProvider } from './ai/provider.js';
import { ChatModerationService } from './ai/moderation.js';
import { GroundedAskService } from './ai/askEngine.js';
import type { CommentaryMetrics } from './ai/commentaryWorker.js';
import type { DemoSimulator } from './simulator/engine.js';

export interface AppDependencies {
  pool: Pool;
  config: ServerConfig;
  getSimulator: () => DemoSimulator | null;
  getAiMetrics?: () => CommentaryMetrics | null;
  llmProvider?: LlmProvider;
  onBroadcastChat?: (event: ChatEvent) => void;
  externalService?: ExternalMatchService;
  pushService?: WebPushService;
  broadcastService?: BroadcastService;
  eventBus?: EventBus | null;
}

export function createLlmProviderFromConfig(config: ServerConfig): LlmProvider {
  if (config.llmProvider === 'fake') {
    if (config.nodeEnv === 'production') {
      throw new Error('FakeTestProvider cannot be enabled when NODE_ENV=production');
    }
    return new FakeTestProvider();
  }
  return new GeminiProvider(
    config.llmApiKey,
    config.llmModel,
    config.llmModerationModel,
    config.llmAskModel,
    config.llmTimeoutMs,
  );
}

export function createApp({
  pool,
  config,
  getSimulator,
  getAiMetrics,
  llmProvider,
  onBroadcastChat,
  externalService,
  pushService,
  broadcastService,
  eventBus,
}: AppDependencies): Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), geolocation=()');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://i.ytimg.com; frame-src 'self' https://www.youtube.com https://www.youtube-nocookie.com https://players.brightcove.net; connect-src 'self' ws: wss:; font-src 'self' data:; object-src 'none'; frame-ancestors 'none'",
    );
    if (req.secure) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
  });
  app.use(express.json({ limit: '64kb' }));

  const auth = createAuthMiddleware(pool, config.jwtSecret);
  const provider = llmProvider ?? createLlmProviderFromConfig(config);
  const moderation = new ChatModerationService(provider);
  const askService = new GroundedAskService(pool, provider);
  const extService =
    externalService ??
    new ExternalMatchService(pool, new CricketDataProvider(config.cricketDataApiKey ?? ''));
  const pushSvc =
    pushService ??
    new WebPushService(pool, {
      publicKey: config.vapidPublicKey,
      privateKey: config.vapidPrivateKey,
      subject: config.vapidSubject,
    });
  const broadcastSvc = broadcastService ?? new BroadcastService(pool);

  app.get('/api/health', (_req, res) => {
    res.status(200).json({ status: 'ok' });
  });

  app.get('/api/ready', async (_req, res) => {
    try {
      const [, jobCounts] = await Promise.all([
        pool.query('SELECT 1'),
        pool.query<{ pending: string; dead: string }>(
          `SELECT COUNT(*) FILTER (WHERE state IN ('pending', 'leased'))::text AS pending,
                  COUNT(*) FILTER (WHERE state = 'dead')::text AS dead
           FROM ai_jobs`,
        ),
      ]);
      const sim = getSimulator();
      const simStatus = sim?.status ?? null;
      res.status(200).json({
        status: 'ready',
        db: 'ok',
        simulator: simStatus,
        aiConfigured: provider.isConfigured(),
        aiProvider: provider.name,
        aiQueue: {
          pending: Number(jobCounts.rows[0]?.pending ?? 0),
          dead: Number(jobCounts.rows[0]?.dead ?? 0),
        },
        aiMetrics: getAiMetrics?.() ?? null,
        externalProviderConfigured: Boolean(config.cricketDataApiKey && !config.cricketDataApiKey.includes('replace-with')),
        redisClusterEnabled: Boolean(eventBus),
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
  app.use(
    '/api/matches',
    createChatRouter(pool, auth, moderation, (ev) => onBroadcastChat?.(ev), undefined, eventBus),
  );
  app.use('/api/matches', createAskRouter(askService));
  app.use('/api/external', createExternalRouter(extService));
  app.use('/api/push', createPushRouter(pushSvc, auth));
  app.use('/api/broadcasts', createBroadcastRouter(broadcastSvc));
  app.use('/api/admin/broadcasts', createAdminBroadcastRouter(broadcastSvc, auth));
  app.use('/api/preferences', createPreferencesRouter(broadcastSvc, auth));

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
