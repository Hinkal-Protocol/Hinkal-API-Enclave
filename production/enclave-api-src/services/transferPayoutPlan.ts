import {
  addressEqual,
  BPS_DENOMINATOR,
  BridgeRouteParams,
  calculateGrossUtxoAmounts,
  calculateTotalFee,
  calculateWithdrawalAmount,
  DepositAndBridgeQuote,
  ERC20Token,
  FeeStructure,
  getBridgeRouteRequiredInput,
  getDepositAndBridgeQuote,
  getLifiBridgeFeeAmounts,
  getLifiBridgeFees,
  IHinkal,
  isSolanaLike,
  LifiTimingStrategies,
  THROWN_ERROR_MESSAGES,
} from '@hinkal/common';
import { getERC20Token } from '@hinkal/erc20-registry';
import { getDepositAndWithdrawFeeStructure } from '../utils/depositAndWithdrawHelpers';
import { lockedPayoutFee } from '../utils/transferQuoteRecord';
import { TRANSFER_QUOTE_LIFI_TIMING } from '../constants/transferQuote.constants';
import {
  BridgeRoute,
  DepositAndWithdrawRecipient,
  LoadedTransferQuote,
  PayoutPlan,
  PayoutTarget,
  ReceiveVaultBinding,
  TransferBridge,
  TransferQuoteMode,
} from '../types';

// Note a bridge spends, and the fee and recipients it is dispatched with.
type BridgeCost = { gross: bigint; feeStructure: FeeStructure; recipients: DepositAndWithdrawRecipient[] };

export const toSlippageBps = (slippagePercent: number): bigint => BigInt(Math.round(slippagePercent * 100));

export const lessSlippage = (amount: bigint, bps: bigint): bigint =>
  (amount * (BPS_DENOMINATOR - bps)) / BPS_DENOMINATOR;

export const plusSlippage = (amount: bigint, bps: bigint): bigint => {
  const denominator = BPS_DENOMINATOR - bps;
  return (amount * BPS_DENOMINATOR + denominator - 1n) / denominator;
};

// The spent amount is withdrawn and the fee comes out of it, so the recipient (and partner volume) gets the rest.
// EVM/Tron charge the variable fee on the note minus the flat fee, Solana on what the recipient gets.
export const withdrawNetAmount = (chainId: number, gross: bigint, feeStructure: FeeStructure): bigint =>
  isSolanaLike(chainId)
    ? calculateWithdrawalAmount(-gross, feeStructure)
    : ((gross - feeStructure.flatFee) * (BPS_DENOMINATOR - feeStructure.variableRate)) / BPS_DENOMINATOR;

export const withdrawGrossAmount = (chainId: number, net: bigint, feeStructure: FeeStructure): bigint =>
  isSolanaLike(chainId)
    ? net + calculateTotalFee(net, feeStructure)
    : calculateGrossUtxoAmounts([net], feeStructure)[0];

const lockedFeeOf = ({ quote }: PayoutTarget): FeeStructure | undefined => (quote ? lockedPayoutFee(quote) : undefined);

export const quoteBridge = (
  hinkal: IHinkal,
  route: BridgeRoute,
  amount: bigint,
  slippagePercent: number | undefined,
  lifiTiming?: LifiTimingStrategies,
): Promise<DepositAndBridgeQuote> =>
  getDepositAndBridgeQuote(
    hinkal,
    route.token,
    route.destinationToken,
    [amount],
    [route.recipientAddress],
    slippagePercent,
    undefined,
    lifiTiming,
  );

export const bridgeRouteParams = (route: BridgeRoute, slippagePercent: number): BridgeRouteParams => ({
  sourceToken: route.token,
  destinationToken: route.destinationToken,
  recipientAddress: route.recipientAddress,
  fromAddress: route.fromAddress,
  slippagePercent,
});

// Sized as private-send-bridge sizes its deposit.
export const bridgeCost = async (
  hinkal: IHinkal,
  { token, variableRate, lockedFee }: BridgeRoute,
  quote: DepositAndBridgeQuote,
): Promise<BridgeCost> => {
  const [lifi] = quote.lifiRecipients ?? [];
  if (lifi) {
    const fees = lockedFee
      ? { ...(await getLifiBridgeFeeAmounts(token.chainId, token, [lifi], lockedFee)), feeStructure: lockedFee }
      : await getLifiBridgeFees(hinkal, token, [lifi], variableRate);
    // The settled note is the only input: there is no native note to pay LIFI's extra fee from.
    if (fees.needsNativeDeposit) throw new Error(THROWN_ERROR_MESSAGES.TRANSFER_BRIDGE_NATIVE_FEE_NOT_SUPPORTED);
    return {
      gross: fees.mainTokenAmounts[0],
      feeStructure: fees.feeStructure,
      recipients: [{ address: lifi.recipientAddress, amount: lifi.bridgeAmount.toString() }],
    };
  }

  const [leg] = quote.nearLegs ?? [];
  if (!leg) throw new Error(THROWN_ERROR_MESSAGES.NO_RECIPIENTS_TO_BRIDGE);
  const recipients = [{ address: leg.depositAddress, amount: leg.amount.toString() }];
  const feeStructure =
    lockedFee ?? (await getDepositAndWithdrawFeeStructure(token.chainId, token, recipients, variableRate));
  return { gross: withdrawGrossAmount(token.chainId, leg.amount, feeStructure), feeStructure, recipients };
};

// The fee depends on the amount bridged, so a quote of the whole amount prices it: net is what that fee leaves.
export const netAfterBridgeFee = async (
  hinkal: IHinkal,
  route: BridgeRoute,
  probeQuote: DepositAndBridgeQuote,
  amount: bigint,
): Promise<{ fee: bigint; net: bigint; feeStructure: FeeStructure }> => {
  const probe = await bridgeCost(hinkal, route, probeQuote);
  const fee = probe.gross - amount;
  return { fee, net: amount - fee, feeStructure: probe.feeStructure };
};

// The whole spend is withdrawn and the fee comes out of it, so the recipient gets the rest.
const planWithdraw = async (target: PayoutTarget, spend: bigint): Promise<PayoutPlan> => {
  const { token, recipientAddress, variableRate } = target;
  // Solana prices recipient account rent into the fee, so it needs the recipient.
  const feeStructure =
    lockedFeeOf(target) ??
    (await getDepositAndWithdrawFeeStructure(
      token.chainId,
      token,
      [{ address: recipientAddress, amount: spend.toString() }],
      variableRate,
    ));
  const net = withdrawNetAmount(token.chainId, spend, feeStructure);
  if (net <= 0n) throw new Error(THROWN_ERROR_MESSAGES.INSUFFICIENT_BALANCE_TO_COVER_FEE);
  return { spend, recipients: [{ address: recipientAddress, amount: net.toString() }], feeStructure };
};

// The recipient gets exactly receive: the flat fee is whatever spend leaves after it, so a fee that moved since the
// quote is absorbed rather than passed on. Every fee goes to the relay on-chain, so only the total matters.
const planExactWithdraw = async (target: PayoutTarget, spend: bigint, receive: bigint): Promise<PayoutPlan> => {
  const { token, recipientAddress, variableRate } = target;
  const recipients = [{ address: recipientAddress, amount: receive.toString() }];
  const feeStructure =
    lockedFeeOf(target) ?? (await getDepositAndWithdrawFeeStructure(token.chainId, token, recipients, variableRate));
  const flatFee = spend - withdrawGrossAmount(token.chainId, receive, { ...feeStructure, flatFee: 0n });
  if (flatFee < 0n) throw new Error(THROWN_ERROR_MESSAGES.TRANSFER_QUOTE_NOT_MET);
  return { spend, recipients, feeStructure: { ...feeStructure, flatFee } };
};

// The slippage the bridge may take while still delivering at least minReceive, at most maxSlippage, so the bridge
// itself enforces the quote.
const slippageWithinFloor = (maxSlippage: number | undefined, expectedReceive: bigint, minReceive: bigint): number => {
  if (expectedReceive <= minReceive) throw new Error(THROWN_ERROR_MESSAGES.TRANSFER_QUOTE_NOT_MET);
  const headroomPercent = Number(((expectedReceive - minReceive) * BPS_DENOMINATOR) / expectedReceive) / 100;
  return Math.min(maxSlippage ?? headroomPercent, headroomPercent);
};

const FLOOR_RETRY_ATTEMPTS = 3;
const FLOOR_RETRY_SLIPPAGE_SHARE = 0.8;

// Room is measured in whole bps, so the retry is too and stays at least 1 bp below it, leaving the next quote that
// bp to drop by.
const retrySlippageBps = (room: number): number => {
  const roomBps = Math.floor(room * 100 + 1e-9);
  return Math.min(Math.floor(roomBps * FLOOR_RETRY_SLIPPAGE_SHARE), roomBps - 1);
};

// A quote is taken only if its price leaves at least the slippage it was quoted with above minReceive. Otherwise it
// re-quotes with part of the room that price left, so a small move between quotes still fits.
const quoteWithinFloor = async (
  quoteWithSlippage: (slippage: number | undefined) => Promise<DepositAndBridgeQuote>,
  maxSlippage: number | undefined,
  firstSlippage: number | undefined,
  minReceive: bigint | undefined,
): Promise<DepositAndBridgeQuote> => {
  const firstQuote = await quoteWithSlippage(firstSlippage);
  if (minReceive === undefined) return firstQuote;

  const fitOrRetry = async (
    quote: DepositAndBridgeQuote,
    slippage: number | undefined,
    retriesLeft: number,
  ): Promise<DepositAndBridgeQuote> => {
    const fittingSlippage = slippageWithinFloor(maxSlippage, quote.expectedAmounts[0], minReceive);
    if (slippage !== undefined && fittingSlippage >= slippage) return quote;
    // NEAR applies at least 1 bp, so a quote without a bp to spare can't be retried within the floor.
    const retryBps = retrySlippageBps(fittingSlippage);
    if (retriesLeft === 0 || retryBps < 1) throw new Error(THROWN_ERROR_MESSAGES.TRANSFER_QUOTE_NOT_MET);
    const retrySlippage = retryBps / 100;
    return fitOrRetry(await quoteWithSlippage(retrySlippage), retrySlippage, retriesLeft - 1);
  };

  return fitOrRetry(firstQuote, firstSlippage, FLOOR_RETRY_ATTEMPTS);
};

const destinationTokenOf = ({ destinationChainId, destinationTokenAddress }: TransferBridge): ERC20Token => {
  const destinationToken = getERC20Token(destinationTokenAddress, destinationChainId);
  if (!destinationToken) throw new Error(THROWN_ERROR_MESSAGES.TOKEN_NOT_FOUND_ON_CHAIN);
  return destinationToken;
};

const bridgeRouteOf = (target: PayoutTarget, bridge: TransferBridge): BridgeRoute => ({
  token: target.token,
  destinationToken: destinationTokenOf(bridge),
  recipientAddress: target.recipientAddress,
  fromAddress: target.refundTo ?? target.recipientAddress,
  variableRate: target.variableRate,
  lockedFee: lockedFeeOf(target),
});

// The amount is only known now, so the fee comes out of it: quote once to price the fee, again for what is left.
const planBridge = async (
  hinkal: IHinkal,
  target: PayoutTarget,
  bridge: TransferBridge,
  spend: bigint,
  minReceive: bigint | undefined,
): Promise<PayoutPlan> => {
  const route = bridgeRouteOf(target, bridge);
  const { slippagePercentage } = bridge;
  const lifiTiming = target.quote ? TRANSFER_QUOTE_LIFI_TIMING : undefined;

  const probeQuote = await quoteBridge(hinkal, route, spend, slippagePercentage, lifiTiming);
  const probe = await netAfterBridgeFee(hinkal, route, probeQuote, spend);
  if (probe.net <= 0n) throw new Error(THROWN_ERROR_MESSAGES.INSUFFICIENT_BALANCE_TO_COVER_FEE);

  const firstSlippage =
    minReceive === undefined
      ? slippagePercentage
      : slippageWithinFloor(slippagePercentage, (probeQuote.expectedAmounts[0] * probe.net) / spend, minReceive);
  const quote = await quoteWithinFloor(
    (slippage) => quoteBridge(hinkal, route, probe.net, slippage, lifiTiming),
    slippagePercentage,
    firstSlippage,
    minReceive,
  );
  const cost = await bridgeCost(hinkal, route, quote);
  const costFee = cost.gross - probe.net;

  // Prices move between the two quotes: pay the first fee by taking any rise off the flat fee.
  // The relayer's own fee validation rejects it if that leaves the flat fee too low.
  const flatFee = cost.feeStructure.flatFee - (costFee - probe.fee);
  return { spend, recipients: cost.recipients, feeStructure: { ...cost.feeStructure, flatFee }, bridgeQuote: quote };
};

const isQuoteNotMet = (err: unknown): boolean =>
  err instanceof Error && err.message === THROWN_ERROR_MESSAGES.TRANSFER_QUOTE_NOT_MET;

// receive-exact over a bridge re-prices at payout: it spends what receive needs at today's price plus the slippage, so
// the bridge minimum is receive, and the rest of the note is refunded. Same on LI.FI and NEAR routes.
// When the price moved so that no longer fits, the whole quoted note goes to the bridge, still with receive as floor.
const planReceiveExactBridge = async (
  hinkal: IHinkal,
  target: PayoutTarget,
  bridge: TransferBridge,
  receive: bigint,
): Promise<PayoutPlan> => {
  const { note, quote: transferQuote } = target;
  const route = bridgeRouteOf(target, bridge);
  const slippagePercentage = bridge.slippagePercentage ?? transferQuote?.terms.slippagePercentage ?? 0;
  const required = await getBridgeRouteRequiredInput(
    bridgeRouteParams(route, slippagePercentage),
    receive,
    TRANSFER_QUOTE_LIFI_TIMING,
  );
  const quotedNote = transferQuote ? BigInt(transferQuote.terms.noteAmount) : note;
  const spendWholeNote = () => planBridge(hinkal, target, bridge, note < quotedNote ? note : quotedNote, receive);
  const input = plusSlippage(required, toSlippageBps(slippagePercentage));
  let quote: DepositAndBridgeQuote;
  try {
    quote = await quoteWithinFloor(
      (slippage) => quoteBridge(hinkal, route, input, slippage, TRANSFER_QUOTE_LIFI_TIMING),
      slippagePercentage,
      slippagePercentage,
      receive,
    );
  } catch (err) {
    if (isQuoteNotMet(err)) return spendWholeNote();
    throw err;
  }
  const cost = await bridgeCost(hinkal, route, quote);
  if (cost.gross > note) return spendWholeNote();
  return { spend: cost.gross, recipients: cost.recipients, feeStructure: cost.feeStructure, bridgeQuote: quote };
};

// A quoted address pays out only what it quoted; a plain address the whole note.
export const planPayout = (hinkal: IHinkal, target: PayoutTarget): Promise<PayoutPlan> => {
  const { quote, note, bridge } = target;
  if (!quote) {
    return bridge ? planBridge(hinkal, target, bridge, note, undefined) : planWithdraw(target, note);
  }
  const receive = BigInt(quote.terms.quote.receiveAmount);
  if (bridge && quote.mode === TransferQuoteMode.ReceiveExact)
    return planReceiveExactBridge(hinkal, target, bridge, receive);
  const quotedNote = BigInt(quote.terms.noteAmount);
  const spend = note < quotedNote ? note : quotedNote;
  return bridge
    ? planBridge(hinkal, target, bridge, spend, lessSlippage(receive, toSlippageBps(quote.terms.slippagePercentage)))
    : planExactWithdraw(target, spend, receive);
};

const transferBridgeOf = ({
  destinationChainId,
  destinationTokenAddress,
  slippagePercentage,
}: ReceiveVaultBinding): TransferBridge | undefined =>
  destinationChainId === undefined || destinationTokenAddress === undefined
    ? undefined
    : { destinationChainId, destinationTokenAddress, slippagePercentage };

export const payoutTargetOf = (
  chainId: number,
  binding: ReceiveVaultBinding,
  tokenAddress: string,
  note: bigint,
  quote: LoadedTransferQuote | null,
): PayoutTarget => {
  const token = getERC20Token(tokenAddress, chainId);
  if (!token) throw new Error(THROWN_ERROR_MESSAGES.TOKEN_NOT_FOUND_ON_CHAIN);
  const bridge = transferBridgeOf(binding);
  // An EVM vault works on every EVM chain, so a payment can arrive already in the destination token: nothing to bridge.
  const needsBridge =
    bridge &&
    !(bridge.destinationChainId === chainId && addressEqual(chainId, bridge.destinationTokenAddress, tokenAddress));
  return {
    token,
    note,
    recipientAddress: binding.recipientAddress,
    refundTo: binding.refundTo,
    variableRate: BigInt(binding.variableRate),
    quote,
    ...(needsBridge && { bridge }),
  };
};
