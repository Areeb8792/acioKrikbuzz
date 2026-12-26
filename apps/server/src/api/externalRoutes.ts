import { Router } from 'express';
import type { ExternalMatchService } from '../cricket/externalProvider.js';

export function createExternalRouter(service: ExternalMatchService): Router {
  const router = Router();

  router.get('/matches', async (req, res) => {
    const status = typeof req.query.status === 'string' ? req.query.status : undefined;
    const q = typeof req.query.q === 'string' ? req.query.q : undefined;
    const result = await service.listMatches({ status, q });
    res.status(200).json(result);
  });

  router.get('/matches/:id', async (req, res) => {
    const match = await service.getMatchById(String(req.params.id ?? ''));
    if (!match) {
      res.status(404).json({ error: 'External match not found' });
      return;
    }
    res.status(200).json({ match });
  });

  return router;
}
