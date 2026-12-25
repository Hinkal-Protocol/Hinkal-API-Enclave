import {
  AdminTransactionType,
  ENCLAVE_TRANSACT_VARIABLE_RATE,
  getErrorMessage,
  isSolanaLike,
  PartnerTransactionType,
  TxHashResponse,
} from '@hinkal/common';
import { Request, Response, Router } from 'express';
import { hinkalInitializerService } from '../services/hinkalInitializerService';
import { TransferRequest } from '../types/route.types';
import { parseFeeStructure } from '../utils/parseFeeStructure';
import { INVALID_AMOUNTS_ERROR, isPositiveAmountList, resolveRecipientInfo } from '../utils/transactionHelpers';
import { emitReferralVolume } from '../utils/emitReferralVolume';
import { getRequestAttribution, partnerKeyMiddleware, verifyTransferSignatureMiddleware } from '../middleware';
import { getERC20Token } from '@hinkal/erc20-registry';
import { resolveRefVariableRate } from '../utils/referralWhitelist';

const router = Router();

router.post(
  '/transfer',
  verifyTransferSignatureMiddleware,
  partnerKeyMiddleware,
  async (req: Request<object, TxHashResponse, TransferRequest>, res: Response<TxHashResponse>) => {
    try {
      const { chainId, tokenAddresses, amounts, recipientAddress, feeToken, feeAmount, ref } =
        req.body as TransferRequest;

      if (!isPositiveAmountList(amounts)) {
        res.status(400).json({ success: false, error: INVALID_AMOUNTS_ERROR });
        return;
      }

      if (tokenAddresses.length !== 1 || amounts.length !== 1) {
        res.status(400).json({ success: false, error: 'Transfer requires exactly one token address and one amount' });
        return;
      }

      const resolvedRef = resolveRefVariableRate(res, ref, ENCLAVE_TRANSACT_VARIABLE_RATE);
      if (!resolvedRef) return;
      const { trackedRef, variableRate } = resolvedRef;

      const erc20Tokens = tokenAddresses
        .map((tokenAddress) => getERC20Token(tokenAddress, chainId))
        .filter((token) => token !== undefined);
      if (erc20Tokens.length !== tokenAddresses.length) {
        res.status(400).json({ success: false, error: `Token not found on chain ${chainId}` });
        return;
      }

      const resolvedRecipientInfo = await resolveRecipientInfo(recipientAddress, chainId);
      const resolvedFeeToken = isSolanaLike(chainId) ? tokenAddresses[0] : feeToken;
      const resolvedFeeStructure = parseFeeStructure(resolvedFeeToken, feeAmount, variableRate);

      const txHash = await hinkalInitializerService.withHinkalForAddress(
        res.locals.address,
        chainId,
        async (hinkal) => {
          return hinkal.transfer(
            erc20Tokens,
            amounts.map((amount) => -1n * BigInt(amount)),
            resolvedRecipientInfo,
            resolvedFeeToken,
            resolvedFeeStructure,
            AdminTransactionType.ApiTransfer,
            variableRate,
          );
        },
      );

      emitReferralVolume(
        getRequestAttribution(res, trackedRef),
        chainId,
        txHash,
        erc20Tokens,
        amounts,
        variableRate,
        PartnerTransactionType.Transfer,
      );

      res.status(200).json({ success: true, txHash });
    } catch (error) {
      res.status(500).json({ success: false, error: getErrorMessage(error) });
    }
  },
);

export default router;
