import { Router } from 'express';
import { AskRequestSchema } from '@krikbuzz/contracts';
import type { GroundedAskService } from '../ai/askEngine.js';
import { RollingRateLimiter } from './chatRoutes.js';

export function createAskRouter(
  askService: GroundedAskService,
  guestLimiter = new RollingRateLimiter(20, 60000),
): Router {
  const router = Router();

  router.post('/:id/ask', async (req, res) => {
    const matchId = String(req.params.id ?? '');
    const parsed = AskRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid question', details: parsed.error.flatten() });
      return;
    }

    const clientKey = req.ip || 'unknown';
    const rate = guestLimiter.consume(`ask:${clientKey}`);
    if (!rate.allowed) {
      res.setHeader('Retry-After', String(rate.retryAfterSec));
      res.status(429).json({
        error: `Ask quota exceeded. Please retry in ${rate.retryAfterSec}s.`,
        retryAfterSec: rate.retryAfterSec,
      });
      return;
    }

    const answer = await askService.answerQuestion(matchId, parsed.data.question);
    if (!answer) {
      res.status(404).json({ error: `Match ${matchId} not found` });
      return;
    }

    res.status(200).json(answer);
  });

  return router;
}
