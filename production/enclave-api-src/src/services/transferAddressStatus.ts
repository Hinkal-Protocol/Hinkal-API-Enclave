import mongoose from 'mongoose';
import {
  addressEqual,
  getReceiveVaultCanonicalChainId,
  normalizeAddress,
  ReceiveVaultBlockedFund,
  ReceiveVaultBlockReason,
  receiveVaultChainsForNetwork,
  ReceiveVaultNetwork,
  toBase58IfTron,
} from '@hinkal/common';
import { getERC20Token } from '@hinkal/erc20-registry';
import { VaultArrivalModel } from '@hinkal/backend-common';
import { getReceiveVaultAccountSnapshot } from '@hinkal/common/functions/utils/receive-vault-account.utils';
import { getReceiveVaultBlockedFunds } from '@hinkal/common/functions/utils/receive-vault-scan.utils';
import { TransferPayoutModel } from '../models/TransferPayoutSchema';
import { TransferRefundModel } from '../models/TransferRefundSchema';
import {
  ChainVaultArrival,
  PayoutOutcome,
  TransferPayment,
  TransferPayments,
  TransferPaymentSources,
  TransferPaymentStatus,
  TransferPayout,
  TransferRefund,
  TransferStuckReason,
} from '../types';
import { hinkalInitializerService } from './hinkalInitializerService';
import { resolvePayoutOutcome } from './transferPayout';

const STUCK_REASON_BY_BLOCK: Record<ReceiveVaultBlockReason, TransferStuckReason> = {
  [ReceiveVaultBlockReason.Expired]: TransferStuckReason.AddressClosed,
  [ReceiveVaultBlockReason.RiskySender]: TransferStuckReason.FailedScreening,
  [ReceiveVaultBlockReason.NotShieldable]: TransferStuckReason.TokenNotSupported,
};

// One payer tx can carry two tokens, each settled on its own.
const rowOf = <Row extends TransferPayout | TransferRefund>(
  rows: Row[],
  { chainId, tokenAddress, payerTxHash }: ChainVaultArrival,
): Row | undefined =>
  rows.find(
    (row) =>
      row.chainId === chainId &&
      addressEqual(chainId, row.tokenAddress, tokenAddress) &&
      row.payerTxHashes.includes(payerTxHash),
  );

// Only this address, on the given chains, is scanned for what still sits in it.
const loadVaultBlockedFunds = (
  creatorAddress: string,
  canonicalChainId: number,
  vaultAddress: string,
  chainIds: number[],
): Promise<ReceiveVaultBlockedFund[]> =>
  hinkalInitializerService.withHinkalForAddress(creatorAddress, canonicalChainId, async (hinkal) => {
    const { records, blocks } = await getReceiveVaultAccountSnapshot(hinkal.userKeys);
    return getReceiveVaultBlockedFunds(
      records.filter((record) => addressEqual(canonicalChainId, record.vaultAddress, vaultAddress)),
      blocks.filter((block) => addressEqual(canonicalChainId, block.vaultAddress, vaultAddress)),
      chainIds,
    );
  });

const paymentOf = (
  arrival: ChainVaultArrival,
  vaultAddress: string,
  { payouts, outcomes, refunds, blockedFunds }: TransferPaymentSources,
): Pick<TransferPayment, 'status' | 'payoutTxHash' | 'refundTxHash' | 'reason'> => {
  const { chainId, tokenAddress } = arrival;
  const payout = rowOf(payouts, arrival);
  const outcome = payout && outcomes.get(payout.settleTxHash);
  if (outcome?.state === 'paid-out')
    return { status: TransferPaymentStatus.PaidOut, payoutTxHash: outcome.payoutTxHash };
  if (outcome?.state === 'refunded')
    return { status: TransferPaymentStatus.Refunded, refundTxHash: outcome.refundTxHash };
  if (payout && outcome?.state !== 'failed') return { status: TransferPaymentStatus.Processing };

  // Refunded from the address, or from the note of its failed payout.
  const refund = rowOf(refunds, arrival);
  if (refund) return { status: TransferPaymentStatus.Refunded, refundTxHash: refund.refundTxHashes[0] };
  if (payout) return { status: TransferPaymentStatus.Stuck, reason: TransferStuckReason.PayoutFailed };
  // Never settled, and the vault scan skips spam and unknown tokens.
  if (!getERC20Token(tokenAddress, chainId))
    return { status: TransferPaymentStatus.Stuck, reason: TransferStuckReason.TokenNotSupported };

  const blocked = blockedFunds.find(
    ({ record, token }) =>
      token.chainId === chainId &&
      addressEqual(chainId, token.erc20TokenAddress, tokenAddress) &&
      addressEqual(chainId, record.vaultAddress, vaultAddress),
  );
  if (!blocked) return { status: TransferPaymentStatus.Processing };
  return { status: TransferPaymentStatus.Stuck, reason: STUCK_REASON_BY_BLOCK[blocked.reason] };
};

// Every payment into the address on every chain of its network, each with what became of it: the settle that
// swept it and its payout, a refund that returned it, or the vault it still sits in.
export const getTransferPayments = async (
  networkType: ReceiveVaultNetwork,
  address: string,
  creatorAddress: string,
): Promise<TransferPayments> => {
  const chainIds = receiveVaultChainsForNetwork(networkType);
  const canonicalChainId = getReceiveVaultCanonicalChainId(networkType);
  const vaultAddress = normalizeAddress(canonicalChainId, address);

  const [found, payouts, refunds] = await Promise.all([
    VaultArrivalModel.find(
      { chainId: mongoose.trusted({ $in: chainIds }), vaultAddress },
      { _id: 0, chainId: 1, payerTxHash: 1, tokenAddress: 1, amount: 1 },
    ).lean<ChainVaultArrival[]>(),
    TransferPayoutModel.find({ chainId: mongoose.trusted({ $in: chainIds }), vaultAddress }).lean(),
    TransferRefundModel.find({ chainId: mongoose.trusted({ $in: chainIds }), creatorAddress }).lean(),
  ]);
  // The vault is only scanned on the chains of payments no payout or refund accounts for.
  const unaccountedChainIds = [
    ...new Set(
      found
        .filter(
          (arrival) =>
            getERC20Token(arrival.tokenAddress, arrival.chainId) &&
            !rowOf(payouts, arrival) &&
            !rowOf(refunds, arrival),
        )
        .map((arrival) => arrival.chainId),
    ),
  ];
  const [outcomeEntries, blockedFunds] = await Promise.all([
    Promise.all(
      payouts.map(
        async (payout): Promise<[string, PayoutOutcome]> => [payout.settleTxHash, await resolvePayoutOutcome(payout)],
      ),
    ),
    unaccountedChainIds.length
      ? loadVaultBlockedFunds(creatorAddress, canonicalChainId, vaultAddress, unaccountedChainIds)
      : [],
  ]);
  const outcomes = new Map(outcomeEntries);

  const payments = found.map((arrival) => ({
    chainId: arrival.chainId,
    // The registry form, as the stuck-balances and recover routes use it.
    tokenAddress:
      getERC20Token(arrival.tokenAddress, arrival.chainId)?.erc20TokenAddress ??
      toBase58IfTron(arrival.chainId, arrival.tokenAddress),
    amount: arrival.amount,
    payerTxHash: arrival.payerTxHash,
    ...paymentOf(arrival, vaultAddress, { payouts, outcomes, refunds, blockedFunds }),
  }));
  return { payments };
};
