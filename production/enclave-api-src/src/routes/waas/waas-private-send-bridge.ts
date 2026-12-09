import { Request, Response, Router } from 'express';
import {
  confirmBroadcastTransaction,
  resolveAndValidatePrivateSendBridgeRequest,
} from '../../utils/transactionHelpers';
import { sendError } from '../../utils/routeError';
import { ensureRecipientInfoPoolForApiInBackground } from '../../utils/ensureRecipientInfoPoolForApi';
import { executePrivateSendBridge } from '../../services/executePrivateSendBridge';
import { xStampMiddleware } from '../../middleware';
import { requireActionPermission, resolveTargetUser } from '../../utils';
import { WaasPolicyAction } from '../../constants/policyActions';

const router = Router();

router.post('/waas/private-send-bridge', xStampMiddleware, async (req: Request, res: Response) => {
  const {
    organizationId,
    userId,
    fromAddress,
    fromToken,
    toToken,
    chainId,
    toChainId,
    recipients,
    slippagePercentage,
  } = req.body ?? {};

  if (
    !organizationId ||
    !userId ||
    !fromAddress ||
    !fromToken ||
    !toToken ||
    chainId === undefined ||
    !Array.isArray(recipients) ||
    recipients.length === 0
  ) {
    res.status(400).send({
      status: 'error',
      message: 'Missing required fields: organizationId, userId, fromAddress, fromToken, toToken, chainId, recipients',
    });
    return;
  }

  try {
    const signerPublicKey = res.locals.signerPublicKey as string;
    const signer = await resolveTargetUser(organizationId, userId, signerPublicKey);
    requireActionPermission(signer, WaasPolicyAction.SIGN_TRANSACTION);

    const validated = resolveAndValidatePrivateSendBridgeRequest(
      fromToken,
      toToken,
      chainId,
      recipients,
      slippagePercentage,
      toChainId,
    );
    const sourceChainId = validated.sourceToken.chainId;

    const data = await executePrivateSendBridge({ ...validated, organizationId, userId, signerPublicKey, fromAddress });
    await confirmBroadcastTransaction(sourceChainId, data.txHash);

    ensureRecipientInfoPoolForApiInBackground(organizationId, userId, fromAddress, signerPublicKey, sourceChainId);

    res.status(200).send({ status: 'success', data: { ...data, destinationChainId: validated.destToken.chainId } });
  } catch (err) {
    sendError(res, err);
  }
});

export default router;
