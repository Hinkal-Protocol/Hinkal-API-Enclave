import { getErrorMessage, RevokeSessionsResponse } from '@hinkal/common';
import { Request, Response, Router } from 'express';
import { revokeSessionsMiddleware } from '../middleware/revokeSessionsMiddleware';
import { revokeEnclaveSessions } from '../models/EnclaveSessionSchema';

const router = Router();

router.post(
  '/revoke-sessions',
  revokeSessionsMiddleware,
  async (_req: Request, res: Response<RevokeSessionsResponse>) => {
    try {
      const revokedCount = await revokeEnclaveSessions(res.locals.address as string);
      res.status(200).json({ success: true, revokedCount });
    } catch (error) {
      res.status(500).json({ success: false, error: getErrorMessage(error) });
    }
  },
);

export default router;
