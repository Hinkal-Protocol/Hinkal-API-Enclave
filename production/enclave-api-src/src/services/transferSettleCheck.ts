import {
  getReceiveVaultSettleFeeStructure,
  isReceiveVaultDeployed,
  Logger,
  THROWN_ERROR_MESSAGES,
} from '@hinkal/common';
import { LoadedTransferQuote } from '../types';
import { expireReceiveVault } from '../utils/receiveVaultHenclaveCalls';
import { lockedSettleFee } from '../utils/transferQuoteRecord';
import { hinkalInitializerService } from './hinkalInitializerService';
import { loadBinding, toVaultKey } from './receiveVaultBinding';
import { payoutTargetOf, planPayout } from './transferPayoutPlan';
import { loadVaultQuote, quoteHoldReason } from './transferQuoteEnforcement';

const UNPAYABLE_ERRORS = new Set<string>([
  THROWN_ERROR_MESSAGES.TRANSFER_QUOTE_NOT_MET,
  THROWN_ERROR_MESSAGES.INSUFFICIENT_BALANCE_TO_COVER_FEE,
]);

// Prices the payout as if the balance settled now. Only a priced "no" returns false: a failed price call throws, so
// the keeper holds and asks again next poll.
const canPayOutQuote = async (
  chainId: number,
  vaultAddress: string,
  tokenAddress: string,
  balance: bigint,
  quote: LoadedTransferQuote,
  flatFee: bigint,
): Promise<boolean> => {
  const binding = await loadBinding(chainId, vaultAddress);
  if (!binding) return true;
  if (balance <= flatFee) return false;
  const target = payoutTargetOf(chainId, binding, tokenAddress, balance - flatFee, quote);
  try {
    await hinkalInitializerService.withHinkalForAddress(binding.creatorAddress, chainId, (hinkal) =>
      planPayout(hinkal, target),
    );
    return true;
  } catch (err) {
    if (err instanceof Error && UNPAYABLE_ERRORS.has(err.message)) return false;
    throw err;
  }
};

// A balance that meets the quote settles only if its payout can still meet it. When the price moved too far, the
// address is closed instead, so the refund sweep returns the payment from the address before anything is spent.
// flatFee is the settle fee the quote locked, for the keeper to charge instead of today's.
export const shouldSettleQuoteVault = async (
  chainId: number,
  vaultAddress: string,
  tokenAddress: string,
  balance: bigint,
): Promise<{ settle: boolean; flatFee?: bigint }> => {
  const quote = await loadVaultQuote(chainId, vaultAddress);
  if (!quote) return { settle: true };
  if (quoteHoldReason(quote, chainId, tokenAddress, balance) !== undefined) return { settle: false };
  const locked = lockedSettleFee(quote);
  const flatFee =
    locked ??
    (
      await getReceiveVaultSettleFeeStructure(
        chainId,
        tokenAddress,
        await isReceiveVaultDeployed(chainId, vaultAddress),
      )
    ).flatFee;
  if (await canPayOutQuote(chainId, vaultAddress, tokenAddress, balance, quote, flatFee)) {
    return { settle: true, flatFee: locked };
  }

  await expireReceiveVault(toVaultKey(chainId, vaultAddress), Math.floor(Date.now() / 1000));
  Logger.log(`[transfer-quote] ${vaultAddress} on ${chainId} can no longer meet its quote; closed for refund`);
  return { settle: false };
};
