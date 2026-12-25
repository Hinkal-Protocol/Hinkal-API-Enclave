import { addressEqual, receiveVaultNetworkOf } from '@hinkal/common';
import { LoadedTransferQuote, TransferStuckReason } from '../types';
import { loadTransferQuote } from '../utils/transferQuoteRecord';
import { toVaultKey } from './receiveVaultBinding';

export const loadVaultQuote = (chainId: number, vaultAddress: string): Promise<LoadedTransferQuote | null> =>
  loadTransferQuote(receiveVaultNetworkOf(chainId), toVaultKey(chainId, vaultAddress));

export const matchesQuoteOrigin = (
  { terms: { request } }: LoadedTransferQuote,
  chainId: number,
  tokenAddress: string,
): boolean => request.originChainId === chainId && addressEqual(chainId, request.originTokenAddress, tokenAddress);

// Why an unsettled balance must stay in the address: later payments add to it, and the expiry refund returns what
// never qualifies.
export const quoteHoldReason = (
  quote: LoadedTransferQuote,
  chainId: number,
  tokenAddress: string,
  balance: bigint,
): TransferStuckReason | undefined => {
  if (!matchesQuoteOrigin(quote, chainId, tokenAddress)) return TransferStuckReason.OriginMismatch;
  return balance < BigInt(quote.terms.quote.sendAmount) ? TransferStuckReason.BelowMinimum : undefined;
};
