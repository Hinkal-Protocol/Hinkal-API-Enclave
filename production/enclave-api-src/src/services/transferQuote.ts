import {
  addressEqual,
  API_ERROR_MESSAGES,
  calculateTotalFee,
  ERC20Token,
  FeeStructure,
  getAmountInToken,
  getBridgeRoutePrice,
  getBridgeRouteRequiredInput,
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

type PricingContext = TransferQuotePricingParams & { needsBridge: boolean; slippagePercent: number };

type SendLeg = { net: bigint; receive: bigint; payoutFee: FeeStructure; durationSeconds?: number };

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

const bridgeRoute = (ctx: PricingContext): BridgeRoute => ({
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
  const probeQuote = await routeQuote(quoteBridge(hinkal, route, gross, ctx.slippagePercent));
  const { net, feeStructure } = await routeCost(netAfterBridgeFee(hinkal, route, probeQuote, gross));
  assertCoversFee(net);
  const price = await routeQuote(getBridgeRoutePrice(bridgeRouteParams(route, ctx.slippagePercent), net));
  return { net, receive: price.amountOut, payoutFee: feeStructure, durationSeconds: price.durationSeconds };
};

const priceReceive = async (
  hinkal: IHinkal,
  ctx: PricingContext,
  receive: bigint,
): Promise<{ gross: bigint; net: bigint; payoutFee: FeeStructure }> => {
  if (!ctx.needsBridge) {
    const payoutFee = await withdrawFeeStructure(ctx, receive);
    return { gross: withdrawGrossAmount(ctx.originToken.chainId, receive, payoutFee), net: receive, payoutFee };
  }

  const route = bridgeRoute(ctx);
  const required = await routeQuote(
    getBridgeRouteRequiredInput(bridgeRouteParams(route, ctx.slippagePercent), receive),
  );
  const quote = await routeQuote(quoteBridge(hinkal, route, required, ctx.slippagePercent));
  const { gross, feeStructure } = await routeCost(bridgeCost(hinkal, route, quote));
  return { gross, net: required, payoutFee: feeStructure };
};

const fallbackBridgeSeconds = (chainId: number): number =>
  usesNearIntentsBridge(chainId) ? TRANSFER_QUOTE_NEAR_BRIDGE_SECONDS : TRANSFER_QUOTE_LIFI_BRIDGE_SECONDS;

const durationSeconds = (ctx: PricingContext, bridgeSeconds?: number): number =>
  TRANSFER_QUOTE_SETTLE_SECONDS +
  (ctx.needsBridge ? bridgeSeconds || fallbackBridgeSeconds(ctx.originToken.chainId) : 0);

// Payments that miss the quote are never settled, so they go back from the address itself.
const refundFee = async (ctx: PricingContext, amount: bigint): Promise<string> => {
  const { chainId, erc20TokenAddress } = ctx.originToken;
  const feeStructure = await getReceiveVaultRecoverFeeStructure(chainId, erc20TokenAddress, ctx.refundTo, false);
  return calculateTotalFee(amount, feeStructure).toString();
};

const buildAmounts = async (
  ctx: PricingContext,
  send: bigint,
  receive: bigint,
  fee: bigint,
  bridgeSeconds?: number,
): Promise<TransferQuoteAmounts> => ({
  sendAmount: send.toString(),
  sendAmountDecimal: getAmountInToken(ctx.originToken, send),
  receiveAmount: receive.toString(),
  receiveAmountDecimal: getAmountInToken(ctx.destinationToken, receive),
  fee: fee.toString(),
  refundFee: await refundFee(ctx, send),
  durationSeconds: durationSeconds(ctx, bridgeSeconds),
});

const resolveSlippagePercent = (params: TransferQuotePricingParams, needsBridge: boolean): Promise<number> => {
  if (!needsBridge) return Promise.resolve(params.slippagePercentage ?? 0);
  const amountToken = params.mode === TransferQuoteMode.ReceiveExact ? params.destinationToken : params.originToken;
  return resolveBridgeSlippagePercent(
    amountToken,
    getAmountInToken(amountToken, params.amount),
    params.slippagePercentage,
  );
};

export const priceTransferQuote = async (
  hinkal: IHinkal,
  params: TransferQuotePricingParams,
): Promise<TransferQuotePricing> => {
  const { originToken, destinationToken, mode, amount } = params;
  const needsBridge = !(
    originToken.chainId === destinationToken.chainId &&
    addressEqual(originToken.chainId, originToken.erc20TokenAddress, destinationToken.erc20TokenAddress)
  );
  const [slippagePercent, { flatFee: settleFee }] = await Promise.all([
    resolveSlippagePercent(params, needsBridge),
    getReceiveVaultSettleFeeStructure(originToken.chainId, originToken.erc20TokenAddress),
  ]);
  const ctx: PricingContext = { ...params, needsBridge, slippagePercent };
  const priceBps = needsBridge ? toSlippageBps(slippagePercent) : 0n;

  if (mode === TransferQuoteMode.ReceiveExact) {
    const { gross, net, payoutFee } = await priceReceive(hinkal, ctx, amount);
    const exactSend = gross + settleFee;
    const send = plusSlippage(exactSend, priceBps);
    return {
      slippagePercentage: slippagePercent,
      noteAmount: send - settleFee,
      settleFee,
      payoutFee,
      amounts: await buildAmounts(ctx, send, amount, exactSend - net),
    };
  }

  const noteAmount = amount - settleFee;
  assertCoversFee(noteAmount);
  const { net, receive, payoutFee, durationSeconds: bridgeSeconds } = await priceSend(hinkal, ctx, noteAmount);
  return {
    slippagePercentage: slippagePercent,
    noteAmount,
    settleFee,
    payoutFee,
    amounts: await buildAmounts(ctx, amount, receive, amount - net, bridgeSeconds),
  };
};
