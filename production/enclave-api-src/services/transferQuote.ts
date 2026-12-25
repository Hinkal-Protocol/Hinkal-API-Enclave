import {
  addressEqual,
  API_ERROR_MESSAGES,
  BridgeRouteParams,
  calculateTotalFee,
  DepositAndBridgeQuote,
  ERC20Token,
  FeeStructure,
  getAmountInToken,
  getBridgeRoutePrice,
  getBridgeRouteRequiredInput,
  getLifiReverseDepositAndBridgeQuote,
  getReceiveVaultRecoverFeeStructure,
  getReceiveVaultSettleFeeStructure,
  HttpError,
  IHinkal,
  Logger,
  THROWN_ERROR_MESSAGES,
  usesNearIntentsBridge,
} from '@hinkal/common';
import {
  TRANSFER_QUOTE_LIFI_BRIDGE_SECONDS,
  TRANSFER_QUOTE_LIFI_PINNED_TIMING,
  TRANSFER_QUOTE_LIFI_TIMING,
  TRANSFER_QUOTE_NEAR_BRIDGE_SECONDS,
  TRANSFER_QUOTE_SETTLE_SECONDS,
} from '../constants/transferQuote.constants';
import { BridgeRoute, TransferQuoteAmounts, TransferQuoteMode, TransferQuotePricing } from '../types';
import { resolveBridgeSlippagePercent } from '../utils/bridgeSlippage';
import { getDepositAndWithdrawFeeStructure } from '../utils/depositAndWithdrawHelpers';
import {
  bridgeCost,
  bridgeRouteParams,
  netAfterBridgeFee,
  plusSlippage,
  quoteBridge,
  toSlippageBps,
  withdrawGrossAmount,
  withdrawNetAmount,
} from './transferPayoutPlan';

type TransferQuotePricingParams = {
  mode: TransferQuoteMode;
  originToken: ERC20Token;
  destinationToken: ERC20Token;
  amount: bigint;
  recipientAddress: string;
  refundTo: string;
  slippagePercentage?: number;
  variableRate: bigint;
};

type PricingContext = TransferQuotePricingParams & {
  needsBridge: boolean;
  slippagePercent: number;
};

type SendLeg = { net: bigint; receive: bigint; payoutFee: FeeStructure; durationSeconds?: number };

type ReceiveLeg = { gross: bigint; net: bigint; payoutFee: FeeStructure };

// A bridge provider's failure names the provider; the partner only needs to know there is no route for this transfer.
const routeQuote = <T>(quote: Promise<T>): Promise<T> =>
  quote.catch((err: unknown) => {
    Logger.error('[transfer-quote] bridge route quote failed:', err);
    throw new HttpError(422, API_ERROR_MESSAGES.TRANSFER_QUOTE_NO_ROUTE);
  });

// A LI.FI route that also needs a native-token fee can't be paid from the note alone, so it is no route either.
const routeCost = <T>(cost: Promise<T>): Promise<T> =>
  cost.catch((err: unknown) => {
    if (err instanceof Error && err.message === THROWN_ERROR_MESSAGES.TRANSFER_BRIDGE_NATIVE_FEE_NOT_SUPPORTED) {
      throw new HttpError(422, API_ERROR_MESSAGES.TRANSFER_QUOTE_NO_ROUTE);
    }
    throw err;
  });

const assertCoversFee = (net: bigint) => {
  if (net <= 0n) throw new HttpError(400, API_ERROR_MESSAGES.TRANSFER_QUOTE_AMOUNT_BELOW_FEE);
};

const bridgeRoute = (ctx: TransferQuotePricingParams): BridgeRoute => ({
  token: ctx.originToken,
  destinationToken: ctx.destinationToken,
  recipientAddress: ctx.recipientAddress,
  fromAddress: ctx.refundTo,
  variableRate: ctx.variableRate,
});

const withdrawFeeStructure = (ctx: PricingContext, amount: bigint) =>
  getDepositAndWithdrawFeeStructure(
    ctx.originToken.chainId,
    ctx.originToken,
    [{ address: ctx.recipientAddress, amount: amount.toString() }],
    ctx.variableRate,
  );

// The fee was measured on the probe's route, so the net is priced on that same route; LI.FI answers sooner for it.
const priceOnProbeRoute = async (params: BridgeRouteParams, net: bigint, probe: DepositAndBridgeQuote) => {
  const routeTools = probe.lifiRecipients?.[0]?.quote.routeTools;
  if (routeTools) {
    try {
      return await getBridgeRoutePrice(params, net, { ...TRANSFER_QUOTE_LIFI_PINNED_TIMING, ...routeTools });
    } catch (err) {
      Logger.log('[transfer-quote] pinned route price failed, pricing any route:', err);
    }
  }
  return getBridgeRoutePrice(params, net, TRANSFER_QUOTE_LIFI_TIMING);
};

// Priced as the payout spends a note of gross: the fee probe on gross, then the route for what is left.
const priceSend = async (hinkal: IHinkal, ctx: PricingContext, gross: bigint): Promise<SendLeg> => {
  const { chainId } = ctx.originToken;
  if (!ctx.needsBridge) {
    const payoutFee = await withdrawFeeStructure(ctx, gross);
    const net = withdrawNetAmount(chainId, gross, payoutFee);
    assertCoversFee(net);
    return { net, receive: net, payoutFee };
  }

  const route = bridgeRoute(ctx);
  const probeQuote = await routeQuote(
    quoteBridge(hinkal, route, gross, ctx.slippagePercent, TRANSFER_QUOTE_LIFI_TIMING),
  );
  const { net, feeStructure } = await routeCost(netAfterBridgeFee(hinkal, route, probeQuote, gross));
  assertCoversFee(net);
  const price = await routeQuote(priceOnProbeRoute(bridgeRouteParams(route, ctx.slippagePercent), net, probeQuote));
  return { net, receive: price.amountOut, payoutFee: feeStructure, durationSeconds: price.durationSeconds };
};

const priceSameTokenReceive = async (ctx: PricingContext, receive: bigint): Promise<ReceiveLeg> => {
  const payoutFee = await withdrawFeeStructure(ctx, receive);
  return { gross: withdrawGrossAmount(ctx.originToken.chainId, receive, payoutFee), net: receive, payoutFee };
};

// A same-chain LI.FI swap lands in the payout tx itself (LI.FI reports 0s); a NEAR swap still settles later.
const fallbackBridgeSeconds = ({ originToken, destinationToken }: PricingContext): number => {
  if (usesNearIntentsBridge(originToken.chainId)) return TRANSFER_QUOTE_NEAR_BRIDGE_SECONDS;
  return originToken.chainId === destinationToken.chainId ? 0 : TRANSFER_QUOTE_LIFI_BRIDGE_SECONDS;
};

const durationSeconds = (ctx: PricingContext, bridgeSeconds?: number): number =>
  TRANSFER_QUOTE_SETTLE_SECONDS + (ctx.needsBridge ? bridgeSeconds || fallbackBridgeSeconds(ctx) : 0);

const buildAmounts = (
  ctx: PricingContext,
  recoverFee: FeeStructure,
  send: bigint,
  receive: bigint,
  fee: bigint,
  bridgeSeconds?: number,
): TransferQuoteAmounts => ({
  sendAmount: send.toString(),
  sendAmountDecimal: getAmountInToken(ctx.originToken, send),
  receiveAmount: receive.toString(),
  receiveAmountDecimal: getAmountInToken(ctx.destinationToken, receive),
  fee: fee.toString(),
  refundFee: calculateTotalFee(send, recoverFee).toString(),
  durationSeconds: durationSeconds(ctx, bridgeSeconds),
});

const quoteNeedsBridge = ({ originToken, destinationToken }: TransferQuotePricingParams): boolean =>
  !(
    originToken.chainId === destinationToken.chainId &&
    addressEqual(originToken.chainId, originToken.erc20TokenAddress, destinationToken.erc20TokenAddress)
  );

export const resolveTransferQuoteSlippage = (params: TransferQuotePricingParams): Promise<number> => {
  if (!quoteNeedsBridge(params)) return Promise.resolve(params.slippagePercentage ?? 0);
  const amountToken = params.mode === TransferQuoteMode.ReceiveExact ? params.destinationToken : params.originToken;
  return resolveBridgeSlippagePercent(
    amountToken,
    getAmountInToken(amountToken, params.amount),
    params.slippagePercentage,
  );
};

// The route that delivers the amount and the input it bridges. LI.FI's reverse quote is that route itself; NEAR's is
// dry, so the route is quoted again for the input it names.
const quoteBridgedReceive = async (
  hinkal: IHinkal,
  params: TransferQuotePricingParams,
  slippage: Promise<number>,
): Promise<{ bridgeInput: bigint; quote: DepositAndBridgeQuote }> => {
  const slippagePercent = await slippage;
  if (!usesNearIntentsBridge(params.originToken.chainId)) {
    const { requiredInput, quote } = await routeQuote(
      getLifiReverseDepositAndBridgeQuote(
        hinkal,
        params.originToken,
        params.destinationToken,
        params.amount,
        params.recipientAddress,
        slippagePercent,
        TRANSFER_QUOTE_LIFI_TIMING,
      ),
    );
    return { bridgeInput: requiredInput, quote };
  }
  const route = bridgeRoute(params);
  const bridgeInput = await routeQuote(
    getBridgeRouteRequiredInput(bridgeRouteParams(route, slippagePercent), params.amount),
  );
  const quote = await routeQuote(quoteBridge(hinkal, route, bridgeInput, slippagePercent));
  return { bridgeInput, quote };
};

const priceBridgedReceive = async (
  hinkal: IHinkal,
  params: TransferQuotePricingParams,
  slippage: Promise<number>,
): Promise<ReceiveLeg> => {
  const { bridgeInput, quote } = await quoteBridgedReceive(hinkal, params, slippage);
  const { gross, feeStructure } = await routeCost(bridgeCost(hinkal, bridgeRoute(params), quote));
  return { gross, net: bridgeInput, payoutFee: feeStructure };
};

export const priceTransferQuote = async (
  hinkal: IHinkal,
  slippage: Promise<number>,
  params: TransferQuotePricingParams,
): Promise<TransferQuotePricing> => {
  const { originToken, mode, amount } = params;
  const needsBridge = quoteNeedsBridge(params);
  // Only the refund fee shown with the quote needs it, so the route is priced without waiting for it.
  const recoverFeePromise = getReceiveVaultRecoverFeeStructure(
    originToken.chainId,
    originToken.erc20TokenAddress,
    params.refundTo,
    false,
  );
  recoverFeePromise.catch(() => undefined);
  const [slippagePercent, { flatFee: settleFee }, bridgedLeg] = await Promise.all([
    slippage,
    getReceiveVaultSettleFeeStructure(originToken.chainId, originToken.erc20TokenAddress),
    needsBridge && mode === TransferQuoteMode.ReceiveExact ? priceBridgedReceive(hinkal, params, slippage) : undefined,
  ]);
  const ctx: PricingContext = { ...params, needsBridge, slippagePercent };
  const priceBps = needsBridge ? toSlippageBps(slippagePercent) : 0n;

  if (mode === TransferQuoteMode.ReceiveExact) {
    const [{ gross, net, payoutFee }, recoverFee] = await Promise.all([
      bridgedLeg ?? priceSameTokenReceive(ctx, amount),
      recoverFeePromise,
    ]);
    const exactSend = gross + settleFee;
    const send = plusSlippage(exactSend, priceBps);
    return {
      slippagePercentage: slippagePercent,
      noteAmount: send - settleFee,
      settleFee,
      payoutFee,
      amounts: buildAmounts(ctx, recoverFee, send, amount, exactSend - net),
    };
  }

  const noteAmount = amount - settleFee;
  assertCoversFee(noteAmount);
  const [{ net, receive, payoutFee, durationSeconds: bridgeSeconds }, recoverFee] = await Promise.all([
    priceSend(hinkal, ctx, noteAmount),
    recoverFeePromise,
  ]);
  return {
    slippagePercentage: slippagePercent,
    noteAmount,
    settleFee,
    payoutFee,
    amounts: buildAmounts(ctx, recoverFee, amount, receive, amount - net, bridgeSeconds),
  };
};
