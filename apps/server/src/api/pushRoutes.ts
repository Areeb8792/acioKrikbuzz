import { Router } from 'express';
import { z } from 'zod';
import type { WebPushService } from '../push/pushService.js';
import type { AuthenticatedRequest, createAuthMiddleware } from '../auth/middleware.js';

const SubscribeBodySchema = z.object({
  clientId: z.string().min(4).max(120),
  matchId: z.string().min(1).max(60).optional(),
  notifyWickets: z.boolean().optional(),
  notifyInnings: z.boolean().optional(),
  subscription: z.object({
    endpoint: z.string().url().max(1000),
    keys: z.object({
      p256dh: z.string().min(10).max(500),
      auth: z.string().min(6).max(200),
    }),
  }),
});

export function createPushRouter(
  pushService: WebPushService,
  auth: ReturnType<typeof createAuthMiddleware>,
): Router {
  const router = Router();

  router.get('/vapid-key', async (_req, res) => {
    const publicKey = await pushService.getPublicKey();
    res.status(200).json({ publicKey, enabled: true });
  });

  router.get('/status', async (req, res) => {
    const endpoint = typeof req.query.endpoint === 'string' ? req.query.endpoint : undefined;
    const status = await pushService.getSubscriptionStatus(endpoint);
    res.status(200).json(status);
  });

  router.post('/subscribe', auth.authenticateOptional, async (req: AuthenticatedRequest, res) => {
    const parsed = SubscribeBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid push subscription', details: parsed.error.flatten() });
      return;
    }

    await pushService.upsertSubscription(
      {
        clientId: parsed.data.clientId,
        matchId: parsed.data.matchId,
        notifyWickets: parsed.data.notifyWickets,
        notifyInnings: parsed.data.notifyInnings,
        endpoint: parsed.data.subscription.endpoint,
        keys: parsed.data.subscription.keys,
      },
      req.user?.id,
    );
    res.status(201).json({ subscribed: true });
  });

  router.delete('/subscribe', async (req, res) => {
    const endpoint =
      typeof req.body?.endpoint === 'string'
        ? req.body.endpoint
        : typeof req.query.endpoint === 'string'
          ? req.query.endpoint
          : '';
    if (!endpoint) {
      res.status(400).json({ error: 'endpoint is required to unsubscribe' });
      return;
    }
    const removed = await pushService.removeSubscription(endpoint);
    res.status(200).json({ removed });
  });

  return router;
}
