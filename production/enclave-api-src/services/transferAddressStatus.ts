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
  ReceiveVaultBinding,
  TransferAddressPayout,
  TransferAddressRefund,
  TransferBridgeDelivery,
  TransferBridgeDeliveryStatus,
  TransferPayment,
  TransferPayments,
  TransferPaymentSources,
  TransferPaymentStatus,
  TransferPayout,
  TransferRefund,
  TransferStuckReason,
} from '../types';
import { loadTransferQuote } from '../utils/transferQuoteRecord';
import { hinkalInitializerService } from './hinkalInitializerService';
import { toVaultKey } from './receiveVaultBinding';
import { resolveBridgeDelivery } from './transferBridgeDelivery';
import { resolvePayoutOutcome } from './transferPayout';
import { quoteHoldReason } from './transferQuoteEnforcement';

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

// The registry form, as the stuck-balances and recover routes use it.
const registryTokenAddress = (chainId: number, tokenAddress: string): string =>
  getERC20Token(tokenAddress, chainId)?.erc20TokenAddress ?? toBase58IfTron(chainId, tokenAddress);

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

type PayoutState = Pick<
  TransferPayment,
  'status' | 'reason' | 'payoutTxHash' | 'refundTxHash' | 'refundChainId' | 'refundTokenAddress'
>;

// Refunds always go back on the chain paid in.
const refundedState = (chainId: number, tokenAddress: string, refundTxHash: string | undefined): PayoutState => ({
  status: TransferPaymentStatus.Refunded,
  ...(refundTxHash && { refundTxHash }),
  refundChainId: chainId,
  refundTokenAddress: registryTokenAddress(chainId, tokenAddress),
});

// A mined payout has paid the recipient only once its bridge or swap, if any, delivered.
const minedPayoutStateOf = (sourceTxHash: string, delivery: TransferBridgeDelivery | undefined): PayoutState => {
  switch (delivery?.status) {
    case undefined:
      return { status: TransferPaymentStatus.PaidOut, payoutTxHash: sourceTxHash };
    case TransferBridgeDeliveryStatus.Delivered:
      return {
        status: TransferPaymentStatus.PaidOut,
        ...(delivery.destinationTxHash && { payoutTxHash: delivery.destinationTxHash }),
      };
    case TransferBridgeDeliveryStatus.Pending:
      return { status: TransferPaymentStatus.Delivering };
    default:
      return { status: TransferPaymentStatus.Stuck, reason: TransferStuckReason.DeliveryFailed };
  }
};

const payoutStateOf = (payout: TransferPayout, { outcomes, deliveries }: TransferPaymentSources): PayoutState => {
  const outcome = outcomes.get(payout.settleTxHash);
  if (outcome?.state === 'paid-out')
    return minedPayoutStateOf(outcome.payoutTxHash, deliveries.get(payout.settleTxHash));
  if (outcome?.state === 'refunded')
    return refundedState(
      payout.chainId,
      payout.bridge?.refundTokenAddress ?? payout.tokenAddress,
      outcome.refundTxHash,
    );
  if (outcome?.state === 'failed')
    return { status: TransferPaymentStatus.Stuck, reason: TransferStuckReason.PayoutFailed };
  return { status: TransferPaymentStatus.Processing };
};

const paymentOf = (
  arrival: ChainVaultArrival,
  vaultAddress: string,
  sources: TransferPaymentSources,
  holdReason?: TransferStuckReason,
): PayoutState => {
  const { payouts, outcomes, refunds, blockedFunds } = sources;
  const { chainId, tokenAddress } = arrival;
  const payout = rowOf(payouts, arrival);
  if (payout && outcomes.get(payout.settleTxHash)?.state !== 'failed') return payoutStateOf(payout, sources);

  // Refunded from the address, or from the note of its failed payout.
  const refund = rowOf(refunds, arrival);
  if (refund) return refundedState(chainId, tokenAddress, refund.refundTxHashes[0]);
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
  if (!blocked) {
    return holdReason
      ? { status: TransferPaymentStatus.Waiting, reason: holdReason }
      : { status: TransferPaymentStatus.Processing };
  }
  return { status: TransferPaymentStatus.Stuck, reason: STUCK_REASON_BY_BLOCK[blocked.reason] };
};

// Only payouts whose source tx is mined are listed. A direct withdraw pays in the chain and token paid in; a bridge
// or swap in the address's destination, or in what the bridge actually delivered.
const payoutOf = (
  payout: TransferPayout,
  sources: TransferPaymentSources,
  {
    destinationChainId,
    destinationTokenAddress,
  }: Pick<ReceiveVaultBinding, 'destinationChainId' | 'destinationTokenAddress'>,
): TransferAddressPayout[] => {
  const outcome = sources.outcomes.get(payout.settleTxHash);
  if (outcome?.state !== 'paid-out' && outcome?.state !== 'refunded') return [];
  const { chainId, bridge } = payout;
  const tokenAddress = registryTokenAddress(chainId, payout.tokenAddress);
  const state = payoutStateOf(payout, sources);
  const isPaidOut = state.status === TransferPaymentStatus.PaidOut;
  const delivery = sources.deliveries.get(payout.settleTxHash);
  const isBridged = !!bridge && destinationChainId !== undefined && destinationTokenAddress !== undefined;
  const payoutChainId = isBridged ? destinationChainId : chainId;
  const requestedToken = isBridged ? destinationTokenAddress : payout.tokenAddress;
  const receivedToken = isPaidOut ? delivery?.receivedTokenAddress : undefined;
  const deliveredAmount = bridge ? delivery?.receivedAmount : payout.recipientAmount;
  const payoutAmount = isPaidOut ? deliveredAmount : undefined;

  return [
    {
      originChainId: chainId,
      originTokenAddress: tokenAddress,
      ...state,
      payerTxHashes: payout.payerTxHashes,
      payoutChainId,
      payoutTokenAddress: registryTokenAddress(payoutChainId, receivedToken ?? requestedToken),
      ...(payoutAmount && { payoutAmount }),
      ...(payout.excessAmount && {
        excessAmount: payout.excessAmount,
        excessChainId: chainId,
        excessTokenAddress: tokenAddress,
      }),
      ...(payout.excessRefundTxHashes?.length && { excessRefundTxHashes: payout.excessRefundTxHashes }),
    },
  ];
};

// Rows of one refund, found through each record or payout it covers, become one row with all their payments.
const addRefundRow = (rows: Map<string, TransferAddressRefund>, [key, row]: [string, TransferAddressRefund]) => {
  const known = rows.get(key);
  rows.set(
    key,
    known ? { ...known, payerTxHashes: [...new Set([...known.payerTxHashes, ...row.payerTxHashes])] } : row,
  );
};

const recordRefundRow = ({
  chainId,
  tokenAddress,
  refundTxHashes,
  refundAmount,
  payerTxHashes,
}: TransferRefund): [string, TransferAddressRefund] => [
  `${chainId}:${refundTxHashes.join()}`,
  {
    chainId,
    tokenAddress: registryTokenAddress(chainId, tokenAddress),
    refundTxHashes,
    ...(refundAmount && { refundAmount }),
    payerTxHashes,
  },
];

// A payout's bridge bounce and excess are each a refund of their own.
const payoutRefundRows = (payout: TransferPayout): [string, TransferAddressRefund][] => {
  const { chainId, tokenAddress, settleTxHash, payerTxHashes, bridge, excessRefundTxHashes, excessRefundAmount } =
    payout;
  const rows: [string, TransferAddressRefund][] = [];
  if (bridge?.refunded)
    rows.push([
      `${chainId}:${bridge.refundTxHash ?? settleTxHash}`,
      {
        chainId,
        tokenAddress: registryTokenAddress(chainId, bridge.refundTokenAddress ?? tokenAddress),
        refundTxHashes: bridge.refundTxHash ? [bridge.refundTxHash] : [],
        ...(bridge.refundAmount && { refundAmount: bridge.refundAmount }),
        payerTxHashes,
      },
    ]);
  if (excessRefundTxHashes?.length)
    rows.push([
      `${chainId}:${excessRefundTxHashes.join()}`,
      {
        chainId,
        tokenAddress: registryTokenAddress(chainId, tokenAddress),
        refundTxHashes: excessRefundTxHashes,
        ...(excessRefundAmount && { refundAmount: excessRefundAmount }),
        payerTxHashes,
      },
    ]);
  return rows;
};

// One row per refund with its whole amount. Only refunds of this address's payments, in the token paid, are listed;
// payouts of the partner's other addresses only add the payments they share a refund with.
const refundsOf = (
  arrivals: ChainVaultArrival[],
  refunds: TransferRefund[],
  payouts: TransferPayout[],
  otherPayouts: TransferPayout[],
): TransferAddressRefund[] => {
  const rows = new Map<string, TransferAddressRefund>();
  refunds
    .filter((refund) => arrivals.some((arrival) => rowOf([refund], arrival)))
    .forEach((refund) => addRefundRow(rows, recordRefundRow(refund)));
  payouts.flatMap(payoutRefundRows).forEach((entry) => addRefundRow(rows, entry));
  otherPayouts
    .flatMap(payoutRefundRows)
    .filter(([key]) => rows.has(key))
    .forEach((entry) => addRefundRow(rows, entry));
  return [...rows.values()];
};

// Every payment into the address on every chain of its network, each with what became of it: the settle that
// swept it and its payout, a refund that returned it, or the vault it still sits in.
export const getTransferPayments = async (
  networkType: ReceiveVaultNetwork,
  address: string,
  { creatorAddress, destinationChainId, destinationTokenAddress }: ReceiveVaultBinding,
): Promise<TransferPayments> => {
  const chainIds = receiveVaultChainsForNetwork(networkType);
  const canonicalChainId = getReceiveVaultCanonicalChainId(networkType);
  const vaultAddress = normalizeAddress(canonicalChainId, address);

  const [found, payouts, refunds, quote] = await Promise.all([
    VaultArrivalModel.find(
      { chainId: mongoose.trusted({ $in: chainIds }), vaultAddress },
      { _id: 0, chainId: 1, payerTxHash: 1, tokenAddress: 1, amount: 1 },
    ).lean<ChainVaultArrival[]>(),
    TransferPayoutModel.find({ chainId: mongoose.trusted({ $in: chainIds }), vaultAddress }).lean(),
    // A vault refund only returns that vault's payments, even when one payer tx paid two of the partner's addresses.
    TransferRefundModel.find({
      chainId: mongoose.trusted({ $in: chainIds }),
      creatorAddress,
      vaultAddress: mongoose.trusted({ $in: [vaultAddress, null] }),
    }).lean(),
    loadTransferQuote(networkType, toVaultKey(canonicalChainId, address)),
  ]);
  const unaccounted = found.filter(
    (arrival) =>
      getERC20Token(arrival.tokenAddress, arrival.chainId) && !rowOf(payouts, arrival) && !rowOf(refunds, arrival),
  );
  // The vault is only scanned on the chains of payments no payout or refund accounts for.
  const unaccountedChainIds = [...new Set(unaccounted.map((arrival) => arrival.chainId))];
  // What still sits in the address per chain and token, as the keeper weighs it against the quote.
  const unsettledKey = ({ chainId, tokenAddress }: ChainVaultArrival) =>
    `${chainId}:${normalizeAddress(chainId, tokenAddress)}`;
  const unsettled = unaccounted.reduce(
    (totals, arrival) =>
      totals.set(unsettledKey(arrival), (totals.get(unsettledKey(arrival)) ?? 0n) + BigInt(arrival.amount)),
    new Map<string, bigint>(),
  );
  // An excess or bounce refund can also cover payouts of the partner's other addresses.
  const payoutRefundTxHashes = payouts.flatMap(({ bridge, excessRefundTxHashes = [] }) => [
    ...(bridge?.refundTxHash ? [bridge.refundTxHash] : []),
    ...excessRefundTxHashes,
  ]);
  const [resolved, blockedFunds, refundedPayouts] = await Promise.all([
    Promise.all(
      payouts.map(async (payout) => {
        const outcome = await resolvePayoutOutcome(payout);
        const delivery =
          outcome.state === 'paid-out' ? await resolveBridgeDelivery(payout, outcome.payoutTxHash) : undefined;
        return { settleTxHash: payout.settleTxHash, outcome, delivery };
      }),
    ),
    unaccountedChainIds.length
      ? loadVaultBlockedFunds(creatorAddress, canonicalChainId, vaultAddress, unaccountedChainIds)
      : [],
    payoutRefundTxHashes.length
      ? TransferPayoutModel.find({
          chainId: mongoose.trusted({ $in: chainIds }),
          creatorAddress,
          $or: [
            { 'bridge.refundTxHash': mongoose.trusted({ $in: payoutRefundTxHashes }) },
            { excessRefundTxHashes: mongoose.trusted({ $in: payoutRefundTxHashes }) },
          ],
        }).lean()
      : [],
  ]);
  const sources: TransferPaymentSources = {
    payouts,
    outcomes: new Map(resolved.map(({ settleTxHash, outcome }) => [settleTxHash, outcome])),
    deliveries: new Map(
      resolved.flatMap(({ settleTxHash, delivery }): [string, TransferBridgeDelivery][] =>
        delivery ? [[settleTxHash, delivery]] : [],
      ),
    ),
    refunds,
    blockedFunds,
  };

  const payments = found.map((arrival) => ({
    chainId: arrival.chainId,
    tokenAddress: registryTokenAddress(arrival.chainId, arrival.tokenAddress),
    amount: arrival.amount,
    payerTxHash: arrival.payerTxHash,
    ...paymentOf(
      arrival,
      vaultAddress,
      sources,
      quote
        ? quoteHoldReason(quote, arrival.chainId, arrival.tokenAddress, unsettled.get(unsettledKey(arrival)) ?? 0n)
        : undefined,
    ),
  }));
  return {
    payments,
    payouts: payouts.flatMap((payout) => payoutOf(payout, sources, { destinationChainId, destinationTokenAddress })),
    refunds: refundsOf(found, refunds, payouts, refundedPayouts),
  };
};
