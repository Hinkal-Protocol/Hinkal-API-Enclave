import { randomUUID } from 'crypto';
import {
  addressEqual,
  addressToHexFormat,
  API_ERROR_MESSAGES,
  ERC20Token,
  getReceiveVaultCanonicalChainId,
  IHinkal,
  isNativePlaceholderAddress,
  isTronLike,
  isValidAddressForChain,
  Logger,
  receiveVaultChainsForNetwork,
  ReceiveVaultNetwork,
  receiveVaultNetworkOf,
  ReceiveVaultRecord,
} from '@hinkal/common';
import { getERC20Token } from '@hinkal/erc20-registry';
import {
  ParseResult,
  PartnerTransferQuote,
  PartnerTransferQuoteRequest,
  ReferralAttribution,
  TransferQuoteMode,
  TransferQuotePricing,
  TransferTarget,
} from '../types';
import { invalidAddressMessage } from '../utils/queryGuards';
import { expireReceiveVault } from '../utils/receiveVaultHenclaveCalls';
import { signResponseBody } from '../utils/responseSignature';
import { parseQuoteAmount, parseSlippagePercentage, resolveQuoteExpiry } from '../utils/transactionHelpers';
import { lockFeeStructure, saveTransferQuote } from '../utils/transferQuoteRecord';
import { hinkalInitializerService } from './hinkalInitializerService';
import { createTransferAddress, partnerCreatorAddress, resolveTransferTarget, toVaultKey } from './receiveVaultBinding';
import { priceTransferQuote, resolveTransferQuoteSlippage } from './transferQuote';

type ParsedTransferQuoteRequest = {
  preview: boolean;
  mode: TransferQuoteMode;
  originChainId: number;
  destinationChainId: number;
  originToken: ERC20Token;
  destinationToken: ERC20Token;
  amount: bigint;
  recipientAddress: string;
  refundTo: string;
  networkType: ReceiveVaultNetwork;
  expiresAt: number;
  slippagePercentage?: number;
  ref?: string;
};

type TransferQuotePartner = {
  trackedRef?: string;
  variableRate: bigint;
  attribution: ReferralAttribution;
};

type UnsignedTransferQuote = {
  quoteId: string;
  issuedAt: number;
  request: PartnerTransferQuoteRequest;
  quote: PartnerTransferQuote;
};

type IssuedTransferQuote = UnsignedTransferQuote & { signature: string };

const isInvalidRefundTo = (chainId: number, refundTo: string): boolean =>
  !isValidAddressForChain(chainId, refundTo) ||
  isNativePlaceholderAddress(isTronLike(chainId) ? addressToHexFormat(refundTo) : refundTo, chainId);

export const parseTransferQuoteRequest = (
  body: PartnerTransferQuoteRequest,
): ParseResult<ParsedTransferQuoteRequest> => {
  const {
    preview,
    mode,
    originChainId,
    originTokenAddress,
    destinationChainId,
    destinationTokenAddress,
    amount: requestedAmount,
    recipientAddress,
    refundTo,
    slippagePercentage,
    expiresAt: requestedExpiresAt,
    ref,
  } = body;
  if (
    typeof preview !== 'boolean' ||
    !Object.values(TransferQuoteMode).includes(mode) ||
    !Number.isInteger(originChainId) ||
    !Number.isInteger(destinationChainId) ||
    typeof recipientAddress !== 'string' ||
    typeof refundTo !== 'string'
  ) {
    return { ok: false, error: 'Missing or invalid fields' };
  }

  const amount = parseQuoteAmount(requestedAmount);
  if (amount === undefined) return { ok: false, error: API_ERROR_MESSAGES.AMOUNT_NOT_POSITIVE };

  const originToken = getERC20Token(originTokenAddress ?? '', originChainId);
  const destinationToken = getERC20Token(destinationTokenAddress ?? '', destinationChainId);
  if (!originToken || !destinationToken) return { ok: false, error: API_ERROR_MESSAGES.TOKEN_NOT_FOUND };

  const networkType = receiveVaultNetworkOf(originChainId);
  if (!receiveVaultChainsForNetwork(networkType).includes(originChainId)) {
    return { ok: false, error: `Transfer addresses are not available on chain ${originChainId}` };
  }

  const expiresAt = resolveQuoteExpiry(preview ? undefined : requestedExpiresAt);
  if (expiresAt === undefined) return { ok: false, error: 'Invalid expiresAt: out of the allowed range' };

  if (isInvalidRefundTo(originChainId, refundTo)) {
    return { ok: false, error: invalidAddressMessage('refundTo', originChainId) };
  }

  return {
    ok: true,
    value: {
      preview,
      mode,
      originChainId,
      destinationChainId,
      originToken,
      destinationToken,
      amount,
      recipientAddress,
      refundTo,
      networkType,
      expiresAt,
      slippagePercentage,
      ref,
    },
  };
};

// A same-token payout is a plain withdraw, so the target gets no bridge to route through.
const resolveQuoteTarget = (
  { originChainId, destinationChainId, originToken, destinationToken, recipientAddress }: ParsedTransferQuoteRequest,
  slippagePercentage: number | undefined,
): TransferTarget => {
  const isDirect =
    originChainId === destinationChainId &&
    addressEqual(originChainId, originToken.erc20TokenAddress, destinationToken.erc20TokenAddress);
  return resolveTransferTarget({
    chainId: originChainId,
    recipientAddress,
    ...(!isDirect && {
      destinationChainId,
      destinationTokenAddress: destinationToken.erc20TokenAddress,
      slippagePercentage,
    }),
  });
};

const echoRequest = (
  parsed: ParsedTransferQuoteRequest,
  target: TransferTarget,
  pricing: TransferQuotePricing,
): PartnerTransferQuoteRequest => ({
  preview: parsed.preview,
  mode: parsed.mode,
  originChainId: parsed.originChainId,
  originTokenAddress: parsed.originToken.erc20TokenAddress,
  destinationChainId: parsed.destinationChainId,
  destinationTokenAddress: parsed.destinationToken.erc20TokenAddress,
  amount: parsed.amount.toString(),
  recipientAddress: target.recipientAddress,
  refundTo: parsed.refundTo,
  slippagePercentage: pricing.slippagePercentage,
  ...(!parsed.preview && { expiresAt: parsed.expiresAt }),
  ...(parsed.ref !== undefined && { ref: parsed.ref }),
});

const signQuote = ({ quoteId, issuedAt, request, quote }: UnsignedTransferQuote): string =>
  signResponseBody(JSON.stringify({ quoteId, issuedAt, request, quote }));

type QuoteAddressParams = {
  hinkal: Promise<IHinkal>;
  parsed: ParsedTransferQuoteRequest;
  partner: TransferQuotePartner;
  creatorAddress: string;
  target: TransferTarget;
  slippage: Promise<number>;
};

const createQuoteAddress = async ({
  hinkal,
  parsed,
  partner,
  creatorAddress,
  target,
  slippage,
}: QuoteAddressParams): Promise<ReceiveVaultRecord> => {
  const slippagePercentage = await slippage;
  return createTransferAddress({
    chainId: getReceiveVaultCanonicalChainId(parsed.networkType),
    creatorAddress,
    target: { ...target, bridge: target.bridge && { ...target.bridge, slippagePercentage } },
    variableRate: partner.variableRate,
    attribution: partner.attribution,
    trackedRef: partner.trackedRef,
    refundTo: parsed.refundTo,
    expiresAt: parsed.expiresAt,
    hinkal: await hinkal,
  });
};

// A bound address without its quote record would settle freely, so it is closed before the request fails.
const closeUnquotedAddress = (vaultAddress: string): Promise<unknown> =>
  expireReceiveVault(vaultAddress, Math.floor(Date.now() / 1000)).catch((err) =>
    Logger.error(`[/partner/transfer-quote] could not close ${vaultAddress} after a failed quote:`, err),
  );

type QuotedAddressParams = {
  parsed: ParsedTransferQuoteRequest;
  keyId: string;
  record: ReceiveVaultRecord;
  pricing: TransferQuotePricing;
  unsigned: UnsignedTransferQuote;
};

const finishQuotedAddress = async ({
  parsed,
  keyId,
  record,
  pricing,
  unsigned,
}: QuotedAddressParams): Promise<IssuedTransferQuote> => {
  const vaultAddress = toVaultKey(getReceiveVaultCanonicalChainId(parsed.networkType), record.vaultAddress);
  const registeredExpiry = Number(record.expiry);

  try {
    const quote: PartnerTransferQuote = {
      ...unsigned.quote,
      transferAddress: record.vaultAddress,
      // A henclave that ignored expiresAt at registration still needs the separate call.
      expiresAt:
        registeredExpiry <= parsed.expiresAt
          ? registeredExpiry
          : await expireReceiveVault(vaultAddress, parsed.expiresAt),
    };
    const signature = signQuote({ ...unsigned, quote });
    await saveTransferQuote({
      quoteId: unsigned.quoteId,
      keyId,
      networkType: parsed.networkType,
      vaultAddress,
      mode: parsed.mode,
      expiresAt: quote.expiresAt ?? parsed.expiresAt,
      terms: {
        request: unsigned.request,
        quote,
        slippagePercentage: pricing.slippagePercentage,
        noteAmount: pricing.noteAmount.toString(),
        settleFee: pricing.settleFee.toString(),
        payoutFee: lockFeeStructure(pricing.payoutFee),
      },
      signature,
    });
    return { ...unsigned, quote, signature };
  } catch (error) {
    await closeUnquotedAddress(vaultAddress);
    throw error;
  }
};

export const issueTransferQuote = async (
  parsed: ParsedTransferQuoteRequest,
  partner: TransferQuotePartner,
): Promise<IssuedTransferQuote> => {
  const slippagePercentage = parseSlippagePercentage(parsed.slippagePercentage);
  const target = resolveQuoteTarget(parsed, slippagePercentage);

  const { keyId } = partner.attribution;
  if (!keyId) throw new Error('partner keyId missing after requirePartnerKeyMiddleware');
  const creatorAddress = partnerCreatorAddress(parsed.networkType, keyId, parsed.refundTo);

  const pricingParams = {
    mode: parsed.mode,
    originToken: parsed.originToken,
    destinationToken: parsed.destinationToken,
    amount: parsed.amount,
    recipientAddress: target.recipientAddress,
    refundTo: parsed.refundTo,
    slippagePercentage,
    variableRate: partner.variableRate,
  };
  const unsignedQuote = (pricing: TransferQuotePricing): UnsignedTransferQuote => ({
    quoteId: randomUUID(),
    issuedAt: Math.floor(Date.now() / 1000),
    request: echoRequest(parsed, target, pricing),
    quote: { ...pricing.amounts, acceptedChainIds: target.acceptedChainIds },
  });

  const slippage = resolveTransferQuoteSlippage(pricingParams);
  slippage.catch(() => undefined);
  if (parsed.preview) {
    const pricing = await hinkalInitializerService.withQuoteHinkal((hinkal) =>
      priceTransferQuote(hinkal, slippage, pricingParams),
    );
    const unsigned = unsignedQuote(pricing);
    return { ...unsigned, signature: signQuote(unsigned) };
  }

  return hinkalInitializerService.withPendingHinkalForAddress(creatorAddress, parsed.originChainId, (hinkal) =>
    hinkalInitializerService.withQuoteHinkal(async (quoteHinkal) => {
      // The address needs only the slippage, so it is created while the route is priced.
      const [priced, created] = await Promise.allSettled([
        priceTransferQuote(quoteHinkal, slippage, pricingParams),
        createQuoteAddress({ hinkal, parsed, partner, creatorAddress, target, slippage }),
      ]);
      if (priced.status === 'rejected') {
        if (created.status === 'fulfilled') {
          await closeUnquotedAddress(
            toVaultKey(getReceiveVaultCanonicalChainId(parsed.networkType), created.value.vaultAddress),
          );
        }
        throw priced.reason;
      }
      if (created.status === 'rejected') throw created.reason;

      return finishQuotedAddress({
        parsed,
        keyId,
        record: created.value,
        pricing: priced.value,
        unsigned: unsignedQuote(priced.value),
      });
    }),
  );
};
