import { Router } from 'express';
import { z } from 'zod';
import type { BroadcastService } from '../broadcast/provider.js';
import type { AuthenticatedRequest, createAuthMiddleware } from '../auth/middleware.js';

const UpsertBroadcastSchema = z.object({
  id: z.string().min(2).max(80).optional(),
  externalMatchId: z.string().min(2).max(120),
  provider: z.enum(['youtube', 'official_board', 'external_link']),
  sourceName: z.string().min(2).max(100),
  channelHandle: z.string().max(80).optional(),
  videoIdOrUrl: z.string().max(300).optional(),
  embedUrl: z.string().max(500).optional(),
  officialUrl: z.string().url().max(500),
  title: z.string().min(3).max(200),
  matchTitle: z.string().min(3).max(200),
  competition: z.string().max(120).optional(),
  teams: z.array(z.string().min(2).max(60)).max(6).optional(),
  status: z.enum(['live', 'scheduled', 'completed', 'unavailable', 'restricted']),
  kind: z.enum(['live_stream', 'highlights', 'replay']).default('live_stream'),
  isEmbeddable: z.boolean().optional(),
  scheduledStart: z.string().datetime().nullable().optional(),
  isFeatured: z.boolean().optional(),
});

const PatchBroadcastSchema = z.object({
  status: z.enum(['live', 'scheduled', 'completed', 'unavailable', 'restricted']).optional(),
  isEmbeddable: z.boolean().optional(),
  isFeatured: z.boolean().optional(),
});

const PreferencesSchema = z.object({
  clientId: z.string().min(4).max(120).optional(),
  favouriteTeams: z.array(z.string().min(1).max(60)).max(12),
  notifyMatchStart: z.boolean(),
});

export function createBroadcastRouter(service: BroadcastService): Router {
  const router = Router();

  router.get('/', async (req, res) => {
    const status = typeof req.query.status === 'string' ? req.query.status : undefined;
    const kind = typeof req.query.kind === 'string' ? req.query.kind : undefined;
    const q = typeof req.query.q === 'string' ? req.query.q : undefined;
    const team = typeof req.query.team === 'string' ? req.query.team : undefined;
    const broadcasts = await service.listBroadcasts({ status, kind, q, team });
    res.status(200).json({ broadcasts });
  });

  router.get('/:id', async (req, res) => {
    const detail = await service.getBroadcastWithMatch(String(req.params.id ?? ''));
    if (!detail) {
      res.status(404).json({ error: 'Broadcast not found' });
      return;
    }
    res.status(200).json(detail);
  });

  return router;
}

export function createAdminBroadcastRouter(
  service: BroadcastService,
  auth: ReturnType<typeof createAuthMiddleware>,
): Router {
  const router = Router();

  router.post('/', auth.requireAuth, auth.requireAdmin, async (req, res) => {
    const parsed = UpsertBroadcastSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid broadcast mapping payload', details: parsed.error.flatten() });
      return;
    }
    try {
      const broadcast = await service.upsertBroadcast(parsed.data);
      res.status(201).json({ broadcast });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid broadcast destination' });
    }
  });

  router.patch('/:id', auth.requireAuth, auth.requireAdmin, async (req, res) => {
    const parsed = PatchBroadcastSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid status update', details: parsed.error.flatten() });
      return;
    }
    const updated = await service.updateBroadcastStatus(String(req.params.id ?? ''), parsed.data);
    if (!updated) {
      res.status(404).json({ error: 'Broadcast not found' });
      return;
    }
    res.status(200).json({ broadcast: updated });
  });

  router.delete('/:id', auth.requireAuth, auth.requireAdmin, async (req, res) => {
    const deleted = await service.deleteBroadcast(String(req.params.id ?? ''));
    if (!deleted) {
      res.status(404).json({ error: 'Broadcast not found' });
      return;
    }
    res.status(200).json({ deleted: true });
  });

  return router;
}

export function createPreferencesRouter(
  service: BroadcastService,
  auth: ReturnType<typeof createAuthMiddleware>,
): Router {
  const router = Router();

  router.get('/', auth.authenticateOptional, async (req: AuthenticatedRequest, res) => {
    const clientId = typeof req.query.clientId === 'string' ? req.query.clientId : undefined;
    const prefs = await service.getPreferences(req.user?.id, clientId);
    res.status(200).json(prefs);
  });

  router.put('/', auth.authenticateOptional, async (req: AuthenticatedRequest, res) => {
    const parsed = PreferencesSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid preferences payload', details: parsed.error.flatten() });
      return;
    }
    if (!req.user?.id && !parsed.data.clientId) {
      res.status(400).json({ error: 'Either authenticated user or clientId is required' });
      return;
    }
    const prefs = await service.savePreferences({
      userId: req.user?.id,
      clientId: parsed.data.clientId,
      favouriteTeams: parsed.data.favouriteTeams,
      notifyMatchStart: parsed.data.notifyMatchStart,
    });
    res.status(200).json(prefs);
  });

  return router;
}
