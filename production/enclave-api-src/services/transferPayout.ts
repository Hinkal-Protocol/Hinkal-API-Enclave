import {
  DepositAndBridgeQuote,
  extractMessage,
  FeeStructure,
  getReceiveVaultSettlement,
  IHinkal,
  isSolanaLike,
  isTronLike,
  Logger,
  normalizeAddress,
  ReceiveVaultSettlement,
  ScheduledTransactionStatus,
  THROWN_ERROR_MESSAGES,
} from '@hinkal/common';
import { UpdateQuery } from 'mongoose';
import { TransferPayoutModel } from '../models/TransferPayoutSchema';
import { TransferRefundModel } from '../models/TransferRefundSchema';
import { DEPLOYMENT_MODE, FAILED_PAYOUT_STATUSES, MONGO_DUPLICATE_KEY_ERROR } from '../constants';
import { createPendingPrivateSendVolume } from '../utils/pendingPrivateSendVolume';
import { getDepositAndWithdrawFeeStructure } from '../utils/depositAndWithdrawHelpers';
import {
  PayoutOutcome,
  PayoutPlan,
  PayoutTarget,
  ReceiveVaultBinding,
  TransferBridgeProvider,
  TransferPayout,
  TransferPayoutBridge,
  TransferPayoutStatus,
} from '../types';
import { hinkalInitializerService } from './hinkalInitializerService';
import {
  DepositAndWithdrawOrderBase,
  dispatchBridgeQuoteForOrder,
  dispatchEvmWithdrawForOrder,
  dispatchSolanaWithdrawForOrder,
  dispatchTronWithdrawForOrder,
} from './dispatchWithdrawForOrder';
import { loadBinding } from './receiveVaultBinding';
import { resolveDepositAndWithdrawScheduleStatus } from './resolveDepositAndWithdrawScheduleStatus';
import { loadVaultQuote, matchesQuoteOrigin } from './transferQuoteEnforcement';
import { payoutTargetOf, planPayout } from './transferPayoutPlan';

type TransferPayoutOrder = DepositAndWithdrawOrderBase & Pick<ReceiveVaultBinding, 'keyId' | 'partnerFeeBps'>;

type PayoutBase = Omit<TransferPayoutOrder, 'recipients' | 'feeToken' | 'flatFee' | 'variableRate'>;

const payoutKey = (chainId: number, settleTxHash: string) => `${chainId}:${settleTxHash}`;

// Writes only if the status is still the one read, so a concurrent change or a late result cannot overwrite it.
const updatePayout = (
  { chainId, settleTxHash, status }: Pick<TransferPayout, 'chainId' | 'settleTxHash' | 'status'>,
  update: UpdateQuery<TransferPayout>,
) => TransferPayoutModel.updateOne({ chainId, settleTxHash, status }, update);

const dispatchWithdraw = (hinkal: IHinkal, order: DepositAndWithdrawOrderBase): Promise<string> => {
  if (isSolanaLike(order.chainId)) return dispatchSolanaWithdrawForOrder(hinkal, order);
  if (isTronLike(order.chainId)) return dispatchTronWithdrawForOrder(hinkal, order);
  return dispatchEvmWithdrawForOrder(hinkal, order);
};

const feeFields = ({ feeToken, flatFee, variableRate }: FeeStructure) => ({
  feeToken,
  flatFee: flatFee.toString(),
  variableRate: variableRate.toString(),
});

// What the plan leaves of the note is refunded, unless the refund fee would eat it: then it goes to the fee, so the
// recipient still gets exactly the planned amount.
const unrefundedExcess = async ({ token, note, refundTo }: PayoutTarget, spend: bigint): Promise<bigint> => {
  const excess = note - spend;
  if (excess <= 0n || !refundTo) return 0n;
  const { flatFee } = await getDepositAndWithdrawFeeStructure(
    token.chainId,
    token,
    [{ address: refundTo, amount: excess.toString() }],
    0n,
  );
  return excess > flatFee ? excess : 0n;
};

const buildOrder = async (base: PayoutBase, target: PayoutTarget, plan: PayoutPlan) => {
  const excess = await unrefundedExcess(target, plan.spend);
  const spend = target.note - excess;
  const flatFee = plan.feeStructure.flatFee + (spend - plan.spend);
  const order: TransferPayoutOrder = {
    ...base,
    recipients: plan.recipients,
    ...feeFields({ ...plan.feeStructure, flatFee }),
    ...(excess > 0n && { spendAmounts: [spend.toString()] }),
  };
  return { order, excess };
};

// Picked as dispatchBridgeQuoteForOrder picks it.
const payoutBridgeOf = (chainId: number, quote: DepositAndBridgeQuote): TransferPayoutBridge => {
  const [lifi] = quote.lifiRecipients ?? [];
  return lifi
    ? {
        provider: TransferBridgeProvider.Lifi,
        temporaryWallet: normalizeAddress(chainId, lifi.temporarySubAccount.ethAddress),
      }
    : { provider: TransferBridgeProvider.NearIntents, depositAddress: quote.nearLegs?.[0]?.depositAddress };
};

const withdrawToRecipient = async (
  chainId: number,
  settleTxHash: string,
  binding: ReceiveVaultBinding,
  settlement: ReceiveVaultSettlement,
): Promise<void> => {
  const { creatorAddress } = binding;
  // A payment the keeper should have held is refunded, not paid out: the quote never covered it.
  const quote = await loadVaultQuote(chainId, settlement.vaultAddress);
  if (quote && !matchesQuoteOrigin(quote, chainId, settlement.tokenAddress)) {
    throw new Error(THROWN_ERROR_MESSAGES.TRANSFER_QUOTE_ORIGIN_MISMATCH);
  }
  const target = payoutTargetOf(chainId, binding, settlement.tokenAddress, settlement.amount, quote);
  const base: PayoutBase = {
    orderId: payoutKey(chainId, settleTxHash),
    chainId,
    senderAddress: creatorAddress,
    utxoAmounts: [settlement.amount.toString()],
    tokenAddress: settlement.tokenAddress,
    ref: binding.attributionRef,
    keyId: binding.keyId,
    partnerFeeBps: binding.partnerFeeBps,
    txHash: settleTxHash,
  };

  const { order, excess, scheduleId, bridge, recipientAmount } = await hinkalInitializerService.withHinkalForAddress(
    creatorAddress,
    chainId,
    async (hinkal) => {
      const plan = await planPayout(hinkal, target);
      const built = await buildOrder(base, target, plan);
      if (plan.bridgeQuote) {
        return {
          ...built,
          scheduleId: await dispatchBridgeQuoteForOrder(hinkal, built.order, plan.bridgeQuote),
          bridge: payoutBridgeOf(chainId, plan.bridgeQuote),
          recipientAmount: undefined,
        };
      }
      return {
        ...built,
        scheduleId: await dispatchWithdraw(hinkal, built.order),
        bridge: undefined,
        recipientAmount: plan.recipients[0].amount,
      };
    },
  );
  await updatePayout(
    { chainId, settleTxHash, status: TransferPayoutStatus.Processing },
    {
      $set: {
        status: TransferPayoutStatus.WithdrawScheduled,
        scheduleId,
        ...(bridge && { bridge }),
        ...(recipientAmount && { recipientAmount }),
        ...(excess > 0n && { excessAmount: excess.toString() }),
      },
    },
  );
  await createPendingPrivateSendVolume(order, scheduleId).catch((err) =>
    Logger.error(`[transfer-settle] failed to track partner volume for ${payoutKey(chainId, settleTxHash)}:`, err),
  );
};

// Failures are only recorded: VaultRefundService refunds the note of an address that has a refundTo.
const payOut = (
  chainId: number,
  settleTxHash: string,
  binding: ReceiveVaultBinding,
  settlement: ReceiveVaultSettlement,
) =>
  withdrawToRecipient(chainId, settleTxHash, binding, settlement)
    .catch((err) => {
      Logger.error(`[transfer-settle] withdraw failed for ${payoutKey(chainId, settleTxHash)}:`, err);
      return updatePayout(
        { chainId, settleTxHash, status: TransferPayoutStatus.Processing },
        {
          $set: { status: TransferPayoutStatus.Failed, error: extractMessage(err) ?? String(err) },
        },
      );
    })
    .catch((err) =>
      Logger.error(`[transfer-settle] could not record failure for ${payoutKey(chainId, settleTxHash)}:`, err),
    );

// The caller only names the tx: vault, token and amount come from the chain, the recipient from the sealed binding.
export const handleTransferSettle = async (
  chainId: number,
  settleTxHash: string,
  payerTxHashes: string[],
): Promise<void> => {
  const settlement = await getReceiveVaultSettlement(chainId, settleTxHash);
  if (!settlement) return;
  const binding = await loadBinding(chainId, settlement.vaultAddress);
  if (!binding) {
    Logger.error(
      `[transfer-settle] no binding for vault ${settlement.vaultAddress} (${payoutKey(chainId, settleTxHash)}); the payment stays blocked`,
    );
    return;
  }

  const vaultAddress = normalizeAddress(chainId, settlement.vaultAddress);
  const tokenAddress = normalizeAddress(chainId, settlement.tokenAddress);
  // The keeper names every payment the vault ever got in this token; earlier settles and refunds already took some.
  const [payouts, refunds] = await Promise.all([
    TransferPayoutModel.find({ chainId, vaultAddress, tokenAddress }, { payerTxHashes: 1 }).lean(),
    TransferRefundModel.find({ chainId, vaultAddress, tokenAddress }, { payerTxHashes: 1 }).lean(),
  ]);
  const swept = new Set([...payouts, ...refunds].flatMap((row) => row.payerTxHashes));

  try {
    await TransferPayoutModel.create({
      chainId,
      settleTxHash,
      status: TransferPayoutStatus.Processing,
      vaultAddress,
      creatorAddress: binding.creatorAddress,
      tokenAddress,
      payerTxHashes: payerTxHashes.filter((txHash) => !swept.has(txHash)),
      deploymentMode: DEPLOYMENT_MODE,
    });
  } catch (err) {
    if ((err as { code?: number }).code === MONGO_DUPLICATE_KEY_ERROR) return;
    throw err;
  }

  // Not awaited: merkle sync and proving outlast the HTTP call.
  payOut(chainId, settleTxHash, binding, settlement);
};

// A scheduled payout is only paid once its tx is mined; an unreadable schedule reads as still processing.
export const resolvePayoutOutcome = async ({
  status,
  scheduleId,
  error,
  bridge,
}: TransferPayout): Promise<PayoutOutcome> => {
  if (bridge?.refunded) return { state: 'refunded', refundTxHash: bridge.refundTxHash };
  if (status === TransferPayoutStatus.Failed) return { state: 'failed', error: error ?? 'Payout failed' };
  if (status !== TransferPayoutStatus.WithdrawScheduled || !scheduleId) return { state: 'processing' };

  const transactions = (await resolveDepositAndWithdrawScheduleStatus(scheduleId)) ?? [];
  if (transactions.some((tx) => FAILED_PAYOUT_STATUSES.has(tx.status))) {
    return { state: 'failed', error: 'Scheduled payout failed' };
  }
  const payoutTxHash = transactions.find(({ txHash }) => txHash)?.txHash ?? undefined;
  const isDone =
    transactions.length > 0 && transactions.every((tx) => tx.status === ScheduledTransactionStatus.COMPLETED);
  return isDone && payoutTxHash ? { state: 'paid-out', payoutTxHash } : { state: 'processing', payoutTxHash };
};
