import {
  ERC20Token,
  ExternalActionId,
  FailedResponse,
  FeeStructure,
  ReceiveVaultBlockReason,
  ReceiveVaultNetwork,
  ReceiveVaultRecord,
  SerializedTokenBalance,
} from '@hinkal/common';
import { ethers } from 'ethers';
import type { Types as TronWebTypes } from 'tronweb';
import type { TransferQuoteRecord } from '../models/TransferQuoteSchema';
import type { ReceiveVaultAccountEntry } from './receiveVaultBinding.types';

export type DepositResponse =
  | {
      success: true;
      txData: ethers.TransactionRequest;
    }
  | FailedResponse;

export type DepositRequest = {
  address: string;
  chainId: number;
  tokenAddresses: string[];
  amounts: string[];
  ref?: string;
};

export type DepositForOtherRequest = {
  address: string;
  chainId: number;
  tokenAddresses: string[];
  amounts: string[];
  recipientInfo: string;
  ref?: string;
};

export type SolanaDepositForOtherRequest = {
  address: string;
  chainId: number;
  tokenAddresses: string[];
  amounts: string[];
  recipientInfo: string;
  ref?: string;
};

export type WithdrawStuckUtxosRequest = {
  address: string;
  chainId: number;
  tokenAddress: string;
  recipientAddress: string;
  ref?: string;
};

export type RecoverStuckBridgeBalanceRequest = {
  chainId: number;
  tokenAddress: string;
  recipientAddress: string;
};

export type SolanaDepositResponse =
  | {
      success: true;
      txData: string;
    }
  | FailedResponse;

export type WithdrawRequest = {
  address: string;
  chainId: number;
  tokenAddresses: string[];
  amounts: string[];
  recipientAddress: string;
  feeToken?: string;
  feeAmount?: string;
  ref?: string;
};

export type TransferRequest = {
  address: string;
  chainId: number;
  tokenAddresses: string[];
  amounts: string[];
  recipientAddress: string;
  feeToken?: string;
  feeAmount?: string;
  ref?: string;
};

export type SwapRequest = {
  address: string;
  chainId: number;
  tokenAddresses: string[];
  amounts: string[];
  externalActionId: ExternalActionId;
  swapData: string;
  feeToken?: string;
  feeAmount?: string;
  ref?: string;
};

export type GetSwapDataRequest = {
  address: string;
  chainId: number;
  inputTokenAddress: string;
  outputTokenAddress: string;
  amount: string;
  slippagePercentage?: number;
};

export type GetFeeRequest = {
  address: string;
  chainId: number;
  feeToken: string;
  tokenAddresses: string[];
  externalActionId: ExternalActionId;
  mintFrom?: string;
  ref?: string;
};

export type RecipientInfoRequest = {
  address: string;
  chainId: number;
};

export type CreateSessionRequest = {
  signature: string;
  address: string;
  sessionId: string;
  nonce: string;
  clientPublicKey: string;
  useEIP712?: boolean;
};

export type BalanceRequest = {
  address: string;
  chainId: string;
};

export type SupportedTokensRequest = {
  chainId?: string;
};

export type ProoflessDepositRequest = {
  address: string;
  chainId: number;
  tokenAddresses: string[];
  amounts: string[];
  ref?: string;
};

export type ProoflessDepositResponse =
  | {
      success: true;
      txData: ethers.TransactionRequest | TronWebTypes.Transaction<TronWebTypes.TriggerSmartContract> | string;
    }
  | {
      success: true;
      txHash: string;
    }
  | FailedResponse;

export type DepositAndWithdrawRequest = {
  address: string;
  chainId: number;
  tokenAddress: string;
  recipients: { address: string; amount: string }[];
  txCompletionTime?: number;
  ref?: string;
};

export type GetPrivateSendBridgeQuoteRequest = {
  address: string;
  chainId: number;
  destinationChainId: number;
  inputTokenAddress: string;
  outputTokenAddress: string;
  recipientAddresses: string[];
  amounts: string[];
  slippagePercentage?: number;
  txCompletionTime?: number;
};

export type PrivateSendBridgeRequest = {
  address: string;
  chainId: number;
  tokenAddress: string;
  destinationChainId: number;
  destinationTokenAddress: string;
  recipients: { address: string; amount: string }[];
  quote: string;
  ref?: string;
};

// Without recipientAddress: a plain receive address, settling into the caller's own shielded balance.
// With it: a transfer address, each payment paid out to recipientAddress (bridged when destinationChainId is set).
export type ReceiveAddressRequest = {
  chainId: number;
  ref?: string;
  forceFresh?: boolean; // skip reusing the newest unexpired plain address; a transfer address is always fresh
  recipientAddress?: string;
  destinationChainId?: number;
  destinationTokenAddress?: string;
  slippagePercentage?: number;
};

export type TransferAddressRequest = ReceiveAddressRequest & { recipientAddress: string };

export type ReceiveAddressResponse =
  | {
      success: true;
      record: ReceiveVaultRecord;
    }
  | FailedResponse;

export type PartnerTransferAddressRequest = Omit<TransferAddressRequest, 'chainId' | 'forceFresh'> & {
  networkType: ReceiveVaultNetwork;
  refundTo: string;
};

export type PartnerTransferAddressResponse =
  | {
      success: true;
      record: ReceiveVaultRecord;
      acceptedChainIds: number[];
    }
  | FailedResponse;

export enum TransferQuoteMode {
  SendExact = 'send-exact',
  ReceiveExact = 'receive-exact',
}

// amount is the receive amount in receive-exact, the send amount otherwise.
export type PartnerTransferQuoteRequest = {
  preview: boolean;
  mode: TransferQuoteMode;
  originChainId: number;
  originTokenAddress: string;
  destinationChainId: number;
  destinationTokenAddress: string;
  amount: string;
  recipientAddress: string;
  refundTo: string;
  slippagePercentage?: number;
  expiresAt?: number;
  ref?: string;
};

export type TransferQuoteAmounts = {
  sendAmount: string;
  sendAmountDecimal: string;
  receiveAmount: string;
  receiveAmountDecimal: string;
  fee: string;
  refundFee: string;
  durationSeconds: number;
};

export type PartnerTransferQuote = TransferQuoteAmounts & {
  transferAddress?: string;
  acceptedChainIds: number[];
  expiresAt?: number;
};

export type TransferQuoteTerms = {
  request: PartnerTransferQuoteRequest;
  quote: PartnerTransferQuote;
  slippagePercentage: number;
  noteAmount: string;
  settleFee?: string;
  payoutFee?: FeeStructure<string>;
};

export type LoadedTransferQuote = Omit<TransferQuoteRecord, 'terms'> & { terms: TransferQuoteTerms };

// noteAmount: the send amount less the settle fee; an exact quote's payout spends at most this, the rest is refunded.
// settleFee and payoutFee are locked into the quote.
export type TransferQuotePricing = {
  amounts: TransferQuoteAmounts;
  slippagePercentage: number;
  noteAmount: bigint;
  settleFee: bigint;
  payoutFee: FeeStructure;
};

export type PartnerTransferQuoteResponse =
  | {
      success: true;
      quoteId: string;
      issuedAt: number;
      request: PartnerTransferQuoteRequest;
      quote: PartnerTransferQuote;
      signature: string;
    }
  | FailedResponse;

export type CloseTransferAddressRequest = {
  networkType: ReceiveVaultNetwork;
  address: string;
  expiresAt?: number; // unix seconds; omitted closes now
};

export type CloseTransferAddressResponse = { success: true; expiresAt: number } | FailedResponse;

export enum TransferPaymentStatus {
  Processing = 'processing', // arrived, not paid out yet
  Delivering = 'delivering', // payout tx mined on the source chain, the bridge or swap has not delivered yet
  PaidOut = 'paid-out', // the recipient got the funds
  Refunded = 'refunded',
  Stuck = 'stuck', // in the address or a failed payout, waiting for a refund
  Waiting = 'waiting', // in a quote address that does not meet the quote yet; refunded if it still doesn't at expiry
}

// Why a payment is stuck: a failed payout or screening refunds on its own, a closed address usually does, an unsupported token needs manual handling.
export enum TransferStuckReason {
  PayoutFailed = 'payout-failed',
  AddressClosed = 'address-closed',
  FailedScreening = 'failed-screening',
  TokenNotSupported = 'token-not-supported',
  OriginMismatch = 'origin-mismatch',
  BelowMinimum = 'below-minimum',
  DeliveryFailed = 'delivery-failed',
}

type TransferRefundInfo = {
  refundTxHash?: string; // only on refunded
  refundChainId?: number; // only on refunded: always the chain paid in
  refundTokenAddress?: string; // only on refunded: the token paid in, or what a bridge sent back
};

// One payment into a transfer address. chainId and tokenAddress are what was paid in.
export type TransferPayment = TransferRefundInfo & {
  chainId: number;
  tokenAddress: string;
  amount: string;
  payerTxHash: string;
  status: TransferPaymentStatus;
  reason?: TransferStuckReason; // only on stuck and waiting
  payoutTxHash?: string; // only on paid-out: the tx that paid the recipient
};

// One payout whose source tx is mined. origin* is what was paid in; payout* is what the recipient is paid.
export type TransferAddressPayout = TransferRefundInfo & {
  originChainId: number;
  originTokenAddress: string;
  status: TransferPaymentStatus;
  reason?: TransferStuckReason;
  payerTxHashes: string[];
  payoutChainId: number;
  payoutTokenAddress: string; // the token received once paid-out, else the one requested
  payoutTxHash?: string; // only on paid-out
  payoutAmount?: string; // only on paid-out
  excessAmount?: string; // what the payout settled over the quote, refunded to refundTo
  excessChainId?: number; // the excess is refunded on the chain and in the token paid in
  excessTokenAddress?: string;
  excessRefundTxHashes?: string[];
};

// One refund to refundTo. It can return payments of several of the partner's addresses, so its amount is its total.
export type TransferAddressRefund = {
  chainId: number;
  tokenAddress: string;
  refundTxHashes: string[];
  refundAmount?: string; // what reached refundTo after fees
  payerTxHashes: string[]; // every payment it returned, or whose payout's excess or bounce it returned
};

export type TransferPayments = {
  payments: TransferPayment[];
  payouts: TransferAddressPayout[];
  refunds: TransferAddressRefund[];
};

export type TransferAddressStatusResponse = ({ success: true } & TransferPayments) | FailedResponse;

export type ReceiveVaultBlockedFundResponse = {
  record: ReceiveVaultAccountEntry;
  token: ERC20Token;
  amount: string;
  reason: ReceiveVaultBlockReason;
};

export type ReceiveVaultAccountResponse =
  | {
      success: true;
      entries: ReceiveVaultAccountEntry[];
      blockedFunds: ReceiveVaultBlockedFundResponse[];
    }
  | FailedResponse;

export type ReceiveVaultRecoverRequest = {
  chainId: number;
  vaultAddress: string;
  tokenAddress: string;
  recipientAddress: string;
  ref?: string;
};

export type ReceiveVaultTxData =
  | ethers.TransactionRequest
  | TronWebTypes.Transaction<TronWebTypes.TriggerSmartContract>
  | string;

export type ReceiveVaultRecoverResponse = { success: true; txData: ReceiveVaultTxData } | FailedResponse;

export enum StuckBalanceKind {
  Utxo = 'utxo',
  Bridge = 'bridge',
  Vault = 'vault',
}

export type StuckSourceDetails =
  | { kind: StuckBalanceKind.Utxo | StuckBalanceKind.Bridge }
  | { kind: StuckBalanceKind.Vault; vaultAddress: string; reason: ReceiveVaultBlockReason };

export type StuckBalanceSource = StuckSourceDetails & { amount: string };

export type StuckBalance = SerializedTokenBalance & { sources: StuckBalanceSource[] };

export type StuckBalancesResponse = { success: true; balances: StuckBalance[] } | FailedResponse;

// One creator's scan of one chain, before the creators sharing a refundTo are summed.
export type ChainStuckBalances = { chainId: number; balances: StuckBalance[]; error?: string };

export type SummedStuckBalance = {
  tokenAddress: string;
  balance: string;
  sources: { kind: StuckBalanceKind; amount: string }[];
};

// Running totals per token and kind while the creators' scans of one chain are added up.
export type ChainStuckSums = {
  error?: string;
  tokens: Map<string, { tokenAddress: string; kinds: Map<StuckBalanceKind, bigint> }>;
};

export type ChainSummedStuckBalances = { chainId: number; balances: SummedStuckBalance[]; error?: string };

export type RefundToStuckBalancesResponse = { success: true; chains: ChainSummedStuckBalances[] } | FailedResponse;

export type RecoverStuckBalanceRequest = RecoverStuckBridgeBalanceRequest & {
  kind: StuckBalanceKind;
  vaultAddress?: string;
  ref?: string;
};

// A recovery we send ourselves: notes give tx hashes, bridge bounces give counts.
export type SentRecoveryResult =
  | { txHashes: string[] }
  | { recoveredCount: number; recoveredAmount: string; failedCount: number; errors: string[] };

export type RecoverStuckBalanceResult = SentRecoveryResult | { txData: ReceiveVaultTxData };

export type RecoverStuckBalanceResponse = ({ success: true } & RecoverStuckBalanceResult) | FailedResponse;

export type RefundToRecoverRequest = {
  refundTo: string;
  chainId: number;
  tokenAddress: string;
  kind: StuckBalanceKind;
};

export type RefundToRecoverResult = SentRecoveryResult | { error: string };

export type RefundToRecoverResponse = { success: true; results: RefundToRecoverResult[] } | FailedResponse;
