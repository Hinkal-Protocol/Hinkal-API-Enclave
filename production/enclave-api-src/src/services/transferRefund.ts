import mongoose from 'mongoose';
import {
  getErrorMessage,
  getReceiveVaultRecoveredAmount,
  Logger,
  normalizeAddress,
  StuckBridgeBalance,
  UtxoWithdrawal,
  waitForTransactionConfirmation,
} from '@hinkal/common';
import { VaultArrivalModel } from '@hinkal/backend-common';
import { TransferPayoutModel } from '../models/TransferPayoutSchema';
import { TransferRefundModel } from '../models/TransferRefundSchema';
import {
  TransferBridgeDeliveryStatus,
  TransferBridgeProvider,
  TransferPayoutStatus,
  TransferRefundKind,
  TransferRefundRecord,
} from '../types';
import { resolveBridgeDelivery } from './transferBridgeDelivery';
import { resolvePayoutOutcome } from './transferPayout';

// A vault refund returns every payment of the token no settle or earlier refund took.
const recordVaultRefund = async (
  chainId: number,
  creatorAddress: string,
  vaultAddress: string,
  tokenAddress: string,
  refundTxHash: string,
  refundAmount: bigint | undefined,
) => {
  const [arrivals, payouts, refunds] = await Promise.all([
    VaultArrivalModel.find({ chainId, vaultAddress, tokenAddress }, { payerTxHash: 1 }).lean(),
    TransferPayoutModel.find({ chainId, vaultAddress, tokenAddress }, { payerTxHashes: 1 }).lean(),
    TransferRefundModel.find({ chainId, vaultAddress, tokenAddress }, { payerTxHashes: 1 }).lean(),
  ]);
  const handled = new Set([...payouts, ...refunds].flatMap(({ payerTxHashes }) => payerTxHashes));
  const payerTxHashes = arrivals.map(({ payerTxHash }) => payerTxHash).filter((txHash) => !handled.has(txHash));

  await TransferRefundModel.create({
    chainId,
    creatorAddress,
    tokenAddress,
    kind: TransferRefundKind.Vault,
    refundTxHashes: [refundTxHash],
    vaultAddress,
    payerTxHashes: [...new Set(payerTxHashes)],
    ...(refundAmount !== undefined && { refundAmount: refundAmount.toString() }),
  });
};

// A note refund takes every stuck note of the token, so it returns the payments of every failed payout not refunded yet.
const recordUtxoRefund = async (
  chainId: number,
  creatorAddress: string,
  tokenAddress: string,
  refundTxHashes: string[],
  refundAmount: bigint | undefined,
) => {
  const [payouts, refunds] = await Promise.all([
    TransferPayoutModel.find({
      chainId,
      creatorAddress,
      tokenAddress,
      status: mongoose.trusted({ $in: [TransferPayoutStatus.Failed, TransferPayoutStatus.WithdrawScheduled] }),
    }).lean(),
    TransferRefundModel.find({ chainId, creatorAddress, tokenAddress }, { payerTxHashes: 1 }).lean(),
  ]);
  const refunded = new Set(refunds.flatMap(({ payerTxHashes }) => payerTxHashes));
  const outcomes = await Promise.all(
    payouts
      .filter(({ payerTxHashes }) => payerTxHashes.some((txHash) => !refunded.has(txHash)))
      .map(async (payout) => ({ payerTxHashes: payout.payerTxHashes, outcome: await resolvePayoutOutcome(payout) })),
  );

  await TransferRefundModel.create({
    chainId,
    creatorAddress,
    tokenAddress,
    kind: TransferRefundKind.Utxo,
    refundTxHashes,
    payerTxHashes: outcomes
      .filter(({ outcome }) => outcome.state === 'failed')
      .flatMap(({ payerTxHashes }) => payerTxHashes),
    ...(refundAmount !== undefined && { refundAmount: refundAmount.toString() }),
  });
};

// Only for the status route: a refund that went out is never undone by failing to record it. Callers don't await
// it, so waiting for the refund to confirm never slows a route; a refund that reverts is not recorded.
export const recordTransferRefund = async (
  chainId: number,
  creatorAddress: string,
  tokenAddress: string,
  record: TransferRefundRecord,
): Promise<void> => {
  const token = normalizeAddress(chainId, tokenAddress);
  const refundTxHashes = record.kind === TransferRefundKind.Vault ? [record.refundTxHash] : record.refundTxHashes;
  try {
    await Promise.all(refundTxHashes.map((txHash) => waitForTransactionConfirmation(chainId, txHash)));
    await (record.kind === TransferRefundKind.Vault
      ? recordVaultRefund(
          chainId,
          creatorAddress,
          normalizeAddress(chainId, record.vaultAddress),
          token,
          record.refundTxHash,
          // A refund whose amount can't be read is still recorded, without it.
          await getReceiveVaultRecoveredAmount(chainId, record.refundTxHash).catch(() => undefined),
        )
      : recordUtxoRefund(chainId, creatorAddress, token, record.refundTxHashes, record.refundAmount));
  } catch (err) {
    Logger.error(
      `[transfer-refund] could not record ${record.kind} refund for ${creatorAddress}:`,
      getErrorMessage(err),
    );
  }
};

// A bridge bounce sent to refundTo marks the payout it came from, once the bridge confirms it bounced: a LI.FI bounce
// is found by the temporary wallet it came back to; NEAR bounces of the account all land in one place, so NEAR is
// asked which of its payouts bounced.
export const recordBridgeRefund = async (
  creatorAddress: string,
  chainId: number,
  balance: StuckBridgeBalance,
  refundTxHash: string | undefined,
  refundAmount: bigint | undefined,
): Promise<void> => {
  const refunded = {
    'bridge.refunded': true,
    'bridge.refundTokenAddress': normalizeAddress(chainId, balance.token.erc20TokenAddress),
    ...(refundTxHash && { 'bridge.refundTxHash': refundTxHash }),
    ...(refundTxHash && refundAmount !== undefined && { 'bridge.refundAmount': refundAmount.toString() }),
  };
  const notRefunded = mongoose.trusted({ $ne: true });
  try {
    if ('ethAddress' in balance) {
      const payout = await TransferPayoutModel.findOne({
        chainId,
        'bridge.temporaryWallet': normalizeAddress(chainId, balance.ethAddress),
        'bridge.refunded': notRefunded,
      }).lean();
      if (!payout) return;
      const outcome = await resolvePayoutOutcome(payout);
      if (outcome.state !== 'paid-out') return;
      // What a delivered bridge left in its wallet is dust, not a bounce.
      const delivery = await resolveBridgeDelivery(payout, outcome.payoutTxHash, true);
      if (
        delivery?.status === TransferBridgeDeliveryStatus.Failed ||
        delivery?.status === TransferBridgeDeliveryStatus.Refunded
      )
        await TransferPayoutModel.updateOne({ chainId, settleTxHash: payout.settleTxHash }, { $set: refunded });
      return;
    }
    const payouts = await TransferPayoutModel.find({
      chainId,
      creatorAddress,
      tokenAddress: normalizeAddress(chainId, balance.token.erc20TokenAddress),
      'bridge.provider': TransferBridgeProvider.NearIntents,
      'bridge.refunded': notRefunded,
    }).lean();
    const bounced = await Promise.all(
      payouts.map(async (payout) => {
        const delivery = await resolveBridgeDelivery(payout, undefined, true);
        return delivery?.status === TransferBridgeDeliveryStatus.Refunded ? payout.settleTxHash : undefined;
      }),
    );
    const settleTxHashes = bounced.filter((txHash): txHash is string => !!txHash);
    if (settleTxHashes.length)
      await TransferPayoutModel.updateMany(
        { chainId, settleTxHash: mongoose.trusted({ $in: settleTxHashes }) },
        { $set: refunded },
      );
  } catch (err) {
    Logger.error(`[transfer-refund] could not record bridge refund for ${creatorAddress}:`, getErrorMessage(err));
  }
};

// Payouts whose excess is in the account now: their payout tx is mined, so the change note exists. Read before the
// refund is sent, so a payout mined meanwhile is not credited with a refund that did not include its change.
export const findUnrefundedExcessPayouts = async (
  chainId: number,
  creatorAddress: string,
  tokenAddress: string,
): Promise<string[]> => {
  const payouts = await TransferPayoutModel.find({
    chainId,
    creatorAddress,
    tokenAddress: normalizeAddress(chainId, tokenAddress),
    status: TransferPayoutStatus.WithdrawScheduled,
    excessAmount: mongoose.trusted({ $exists: true }),
    excessRefundTxHashes: mongoose.trusted({ $exists: false }),
  }).lean();
  const outcomes = await Promise.all(payouts.map((payout) => resolvePayoutOutcome(payout)));
  return payouts
    .filter((_, i) => outcomes[i].state === 'paid-out' || outcomes[i].state === 'refunded')
    .map(({ settleTxHash }) => settleTxHash);
};

// Unknown when any tx's amount is, so a partial sum never reads as the whole refund.
export const sumWithdrawals = (withdrawals: UtxoWithdrawal[]): bigint | undefined =>
  withdrawals.some(({ amount }) => amount === undefined)
    ? undefined
    : withdrawals.reduce((sum, { amount = 0n }) => sum + amount, 0n);

export const recordExcessRefund = async (
  chainId: number,
  settleTxHashes: string[],
  withdrawals: UtxoWithdrawal[],
): Promise<void> => {
  if (!settleTxHashes.length || !withdrawals.length) return;
  try {
    const results = await Promise.allSettled(
      withdrawals.map(({ txHash }) => waitForTransactionConfirmation(chainId, txHash)),
    );
    const confirmed = withdrawals.filter((_, i) => results[i].status === 'fulfilled');
    if (!confirmed.length) throw new Error('No refund transaction confirmed');
    const refundAmount = sumWithdrawals(confirmed);
    await TransferPayoutModel.updateMany(
      { chainId, settleTxHash: mongoose.trusted({ $in: settleTxHashes }) },
      {
        $set: {
          excessRefundTxHashes: confirmed.map(({ txHash }) => txHash),
          ...(refundAmount !== undefined && { excessRefundAmount: refundAmount.toString() }),
        },
      },
    );
  } catch (err) {
    Logger.error(`[transfer-refund] could not record excess refund on ${chainId}:`, getErrorMessage(err));
  }
};
