import { getErrorMessage, Logger } from '@hinkal/common';
import { Request, Response, Router } from 'express';
import { transferSettleSignatureMiddleware } from '../middleware';
import { handleTransferSettle } from '../services/transferPayout';
import { shouldSettleQuoteVault } from '../services/transferSettleCheck';

// Internal: called by data-server's keeper after it settles a bound vault, not part of the public API.
const router = Router();

router.post('/transfer-settle', transferSettleSignatureMiddleware, async (req: Request, res: Response) => {
  try {
    const { chainId, settleTxHash, payerTxHashes = [] } = req.body ?? {};
    if (
      !Number.isInteger(chainId) ||
      typeof settleTxHash !== 'string' ||
      !settleTxHash ||
      !Array.isArray(payerTxHashes) ||
      !payerTxHashes.every((txHash) => typeof txHash === 'string')
    ) {
      res.status(400).json({ success: false, error: 'chainId and settleTxHash are required' });
      return;
    }
    await handleTransferSettle(chainId, settleTxHash, payerTxHashes);
    res.status(200).json({ success: true });
  } catch (error) {
    Logger.error('[/transfer-settle] error:', error);
    res.status(500).json({ success: false, error: getErrorMessage(error) });
  }
});

// Internal: the keeper asks before settling a bound vault, so a payment that misses its quote stays in the address.
router.post('/transfer-quote/settle-check', transferSettleSignatureMiddleware, async (req: Request, res: Response) => {
  try {
    const { chainId, vaultAddress, tokenAddress, balance } = req.body ?? {};
    if (
      !Number.isInteger(chainId) ||
      typeof vaultAddress !== 'string' ||
      typeof tokenAddress !== 'string' ||
      typeof balance !== 'string' ||
      !/^\d+$/.test(balance)
    ) {
      res.status(400).json({
        success: false,
        error: 'Invalid request: chainId, vaultAddress, tokenAddress and balance are required',
      });
      return;
    }
    const { settle, flatFee } = await shouldSettleQuoteVault(chainId, vaultAddress, tokenAddress, BigInt(balance));
    res.status(200).json({ success: true, settle, ...(flatFee !== undefined && { flatFee: flatFee.toString() }) });
  } catch (error) {
    Logger.error('[/transfer-quote/settle-check] error:', error);
    res.status(500).json({ success: false, error: getErrorMessage(error) });
  }
});

export default router;
