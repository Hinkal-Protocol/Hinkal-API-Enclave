import { Request, Response, Router } from 'express';
import {
  addressToHexFormat,
  ENCLAVE_TRANSACT_VARIABLE_RATE,
  getReceiveVaultCanonicalChainId,
  isNativePlaceholderAddress,
  isTronLike,
  isValidAddressForChain,
  Logger,
  receiveVaultChainsForNetwork,
  ReceiveVaultNetwork,
} from '@hinkal/common';
import { getRequestAttribution, partnerKeyMiddleware, requirePartnerKeyMiddleware } from '../middleware';
import {
  createTransferAddress,
  loadBinding,
  partnerCreatorAddress,
  resolveTransferTarget,
  toVaultKey,
} from '../services/receiveVaultBinding';
import { getRefundToNetworks, getRefundToStuckBalances, recoverRefundToStuckBalance } from '../services/stuckBalances';
import { getTransferPayments } from '../services/transferAddressStatus';
import { issueTransferQuote, parseTransferQuoteRequest } from '../services/partnerTransferQuote';
import {
  CloseTransferAddressRequest,
  CloseTransferAddressResponse,
  PartnerTransferAddressRequest,
  PartnerTransferAddressResponse,
  PartnerTransferQuoteRequest,
  PartnerTransferQuoteResponse,
  RefundToRecoverRequest,
  RefundToRecoverResponse,
  RefundToStuckBalancesResponse,
  StuckBalanceKind,
  TransferAddressStatusResponse,
} from '../types';
import { invalidAddressMessage } from '../utils/queryGuards';
import { expireReceiveVault } from '../utils/receiveVaultHenclaveCalls';
import { resolveRefVariableRate } from '../utils/referralWhitelist';
import { resolveRouteError } from '../utils/routeError';

// Transfer addresses for partners: a secret API key stands in for the wallet signature, since an API-key
// address belongs to a fresh account with no owner to sign.
const router = Router();

router.post(
  '/partner/transfer-address',
  partnerKeyMiddleware,
  requirePartnerKeyMiddleware,
  async (
    req: Request<object, PartnerTransferAddressResponse, PartnerTransferAddressRequest>,
    res: Response<PartnerTransferAddressResponse>,
  ) => {
    try {
      const { networkType, refundTo, ref } = req.body;

      const networkChainIds = Object.values(ReceiveVaultNetwork).includes(networkType)
        ? receiveVaultChainsForNetwork(networkType)
        : [];
      if (!networkChainIds.length) {
        res
          .status(400)
          .json({ success: false, error: `Transfer addresses are not available on network ${networkType}` });
        return;
      }
      // Any chain of the network resolves the same vault, so one stands in for validation and setup.
      const chainId = getReceiveVaultCanonicalChainId(networkType);

      const resolvedRef = resolveRefVariableRate(res, ref, ENCLAVE_TRANSACT_VARIABLE_RATE);
      if (!resolvedRef) return;
      const { trackedRef, variableRate } = resolvedRef;

      const target = resolveTransferTarget({ ...req.body, chainId }, networkChainIds);
      if (
        !isValidAddressForChain(chainId, refundTo) ||
        isNativePlaceholderAddress(isTronLike(chainId) ? addressToHexFormat(refundTo) : refundTo, chainId)
      ) {
        res.status(400).json({ success: false, error: invalidAddressMessage('refundTo', chainId) });
        return;
      }

      const attribution = getRequestAttribution(res, trackedRef);
      if (!attribution.keyId) throw new Error('partner keyId missing after requirePartnerKeyMiddleware');
      const record = await createTransferAddress({
        chainId,
        creatorAddress: partnerCreatorAddress(networkType, attribution.keyId, refundTo),
        target,
        variableRate,
        attribution,
        trackedRef,
        refundTo,
      });

      res.status(200).json({ success: true, record, acceptedChainIds: target.acceptedChainIds });
    } catch (error) {
      Logger.error('[/partner/transfer-address] error:', error);
      const { status, message } = resolveRouteError(error);
      res.status(status).json({ success: false, error: message });
    }
  },
);

router.post(
  '/partner/transfer-quote',
  partnerKeyMiddleware,
  requirePartnerKeyMiddleware,
  async (
    req: Request<object, PartnerTransferQuoteResponse, PartnerTransferQuoteRequest>,
    res: Response<PartnerTransferQuoteResponse>,
  ) => {
    try {
      const parsed = parseTransferQuoteRequest(req.body);
      if (parsed.ok === false) {
        res.status(400).json({ success: false, error: parsed.error });
        return;
      }

      const resolvedRef = resolveRefVariableRate(res, parsed.value.ref, ENCLAVE_TRANSACT_VARIABLE_RATE);
      if (!resolvedRef) return;
      const { trackedRef, variableRate } = resolvedRef;

      const issued = await issueTransferQuote(parsed.value, {
        trackedRef,
        variableRate,
        attribution: getRequestAttribution(res, trackedRef),
      });
      res.status(200).json({ success: true, ...issued });
    } catch (error) {
      Logger.error('[/partner/transfer-quote] error:', error);
      const { status, message } = resolveRouteError(error);
      res.status(status).json({ success: false, error: message });
    }
  },
);

// Closes the partner's own address early, now or at expiresAt: a payment landing after it is left for refundTo.
router.post(
  '/partner/transfer-address/close',
  partnerKeyMiddleware,
  requirePartnerKeyMiddleware,
  async (
    req: Request<object, CloseTransferAddressResponse, CloseTransferAddressRequest>,
    res: Response<CloseTransferAddressResponse>,
  ) => {
    try {
      const { networkType, address, expiresAt = Math.floor(Date.now() / 1000) } = req.body;
      if (!Object.values(ReceiveVaultNetwork).includes(networkType)) {
        res.status(400).json({ success: false, error: `Unknown network ${networkType}` });
        return;
      }
      const chainId = getReceiveVaultCanonicalChainId(networkType);
      if (!isValidAddressForChain(chainId, address)) {
        res.status(400).json({ success: false, error: invalidAddressMessage('address', chainId) });
        return;
      }
      if (!Number.isInteger(expiresAt) || expiresAt <= 0) {
        res.status(400).json({ success: false, error: 'expiresAt must be unix seconds' });
        return;
      }

      const { keyId } = getRequestAttribution(res, undefined);
      if (!keyId) throw new Error('partner keyId missing after requirePartnerKeyMiddleware');
      // Another key's address reads as missing, so a partner cannot probe for others' addresses.
      const binding = await loadBinding(chainId, address);
      if (binding?.keyId !== keyId) {
        res.status(404).json({ success: false, error: 'Transfer address not found' });
        return;
      }

      res
        .status(200)
        .json({ success: true, expiresAt: await expireReceiveVault(toVaultKey(chainId, address), expiresAt) });
    } catch (error) {
      Logger.error('[/partner/transfer-address/close] error:', error);
      const { status, message } = resolveRouteError(error);
      res.status(status).json({ success: false, error: message });
    }
  },
);

// Every payment into the partner's own address: token, chain, amount, payer tx, Hinkal's payout or refund tx, status.
router.get(
  '/partner/transfer-address/status',
  partnerKeyMiddleware,
  requirePartnerKeyMiddleware,
  async (req: Request<object, TransferAddressStatusResponse>, res: Response<TransferAddressStatusResponse>) => {
    try {
      const { networkType, address } = req.query;
      if (!Object.values(ReceiveVaultNetwork).includes(networkType as ReceiveVaultNetwork)) {
        res.status(400).json({ success: false, error: `Unknown network ${networkType}` });
        return;
      }
      const network = networkType as ReceiveVaultNetwork;
      const chainId = getReceiveVaultCanonicalChainId(network);
      if (!isValidAddressForChain(chainId, address)) {
        res.status(400).json({ success: false, error: invalidAddressMessage('address', chainId) });
        return;
      }

      const { keyId } = getRequestAttribution(res, undefined);
      if (!keyId) throw new Error('partner keyId missing after requirePartnerKeyMiddleware');
      const binding = await loadBinding(chainId, address);
      if (binding?.keyId !== keyId) {
        res.status(404).json({ success: false, error: 'Transfer address not found' });
        return;
      }

      res.status(200).json({ success: true, ...(await getTransferPayments(network, address, binding.creatorAddress)) });
    } catch (error) {
      Logger.error('[/partner/transfer-address/status] error:', error);
      const { status, message } = resolveRouteError(error);
      res.status(status).json({ success: false, error: message });
    }
  },
);

// What is stuck for refundTo, summed over the partner's own addresses that refund to it.
router.get(
  '/partner/transfer-address/stuck-balances',
  partnerKeyMiddleware,
  requirePartnerKeyMiddleware,
  async (req: Request<object, RefundToStuckBalancesResponse>, res: Response<RefundToStuckBalancesResponse>) => {
    try {
      const { refundTo } = req.query;
      if (typeof refundTo !== 'string' || !getRefundToNetworks(refundTo).length) {
        res.status(400).json({ success: false, error: 'refundTo must be a valid EVM, Tron or Solana address' });
        return;
      }
      const { keyId } = getRequestAttribution(res, undefined);
      if (!keyId) throw new Error('partner keyId missing after requirePartnerKeyMiddleware');

      res.status(200).json({ success: true, chains: await getRefundToStuckBalances(refundTo, keyId) });
    } catch (error) {
      const { status, message } = resolveRouteError(error);
      res.status(status).json({ success: false, error: message });
    }
  },
);

// Recovers one token and kind to refundTo. The API key is enough: funds only ever go to refundTo, and we send
// every recovery, vault funds through recoverWithFee.
router.post(
  '/partner/transfer-address/recover',
  partnerKeyMiddleware,
  requirePartnerKeyMiddleware,
  async (
    req: Request<object, RefundToRecoverResponse, RefundToRecoverRequest>,
    res: Response<RefundToRecoverResponse>,
  ) => {
    try {
      const { refundTo, chainId, tokenAddress, kind } = req.body;
      if (
        typeof refundTo !== 'string' ||
        typeof tokenAddress !== 'string' ||
        !Number.isInteger(chainId) ||
        !Object.values(StuckBalanceKind).includes(kind)
      ) {
        res.status(400).json({ success: false, error: 'Missing or invalid fields' });
        return;
      }
      if (!isValidAddressForChain(chainId, refundTo)) {
        res.status(400).json({ success: false, error: invalidAddressMessage('refundTo', chainId) });
        return;
      }
      const { keyId } = getRequestAttribution(res, undefined);
      if (!keyId) throw new Error('partner keyId missing after requirePartnerKeyMiddleware');

      const results = await recoverRefundToStuckBalance(refundTo, keyId, chainId, tokenAddress, kind);
      res.status(200).json({ success: true, results });
    } catch (error) {
      Logger.error('[/partner/transfer-address/recover] error:', error);
      const { status, message } = resolveRouteError(error);
      res.status(status).json({ success: false, error: message });
    }
  },
);

export default router;
