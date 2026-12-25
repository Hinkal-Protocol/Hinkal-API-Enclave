import { Request, Response, Router } from 'express';
import { parseChainId } from '../../utils/transactionHelpers';
import { sendError } from '../../utils/routeError';
import { hinkalInitializerService } from '../../services/hinkalInitializerService';
import { recoverStuckBalance } from '../../services/stuckBalances';
import { xStampMiddleware } from '../../middleware';
import { assertAddressForChain, requireActionPermission, resolveTargetUser } from '../../utils';
import { WaasPolicyAction } from '../../constants/policyActions';
import { StuckBalanceKind } from '../../types';

const router = Router();

router.post('/waas/recover-stuck-bridge-balance', xStampMiddleware, async (req: Request, res: Response) => {
  const { organizationId, userId, fromAddress, token: tokenAddress, chainId } = req.body ?? {};

  if (!organizationId || !userId || !fromAddress || !tokenAddress || chainId === undefined) {
    res.status(400).send({
      status: 'error',
      message: 'Missing required fields: organizationId, userId, fromAddress, token, chainId',
    });
    return;
  }

  try {
    const signerPublicKey = res.locals.signerPublicKey as string;
    const signer = await resolveTargetUser(organizationId, userId, signerPublicKey);
    requireActionPermission(signer, WaasPolicyAction.SIGN_TRANSACTION);

    const parsedChainId = parseChainId(chainId);
    assertAddressForChain(fromAddress, 'fromAddress', parsedChainId);

    const data = await hinkalInitializerService.withHinkalForOrganization(
      organizationId,
      userId,
      signerPublicKey,
      fromAddress,
      parsedChainId,
      (hinkal) =>
        recoverStuckBalance(
          { hinkal, chainId: parsedChainId, tokenAddress, recipientAddress: fromAddress, attribution: {} },
          StuckBalanceKind.Bridge,
        ),
    );

    res.status(200).send({ status: 'success', data });
  } catch (err) {
    sendError(res, err);
  }
});

export default router;
