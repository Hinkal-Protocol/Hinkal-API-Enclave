import {
  DepositAndBridgeQuote,
  ERC20Token,
  FeeStructure,
  IHinkal,
  ReceiveVaultBlockedFund,
  ReceiveVaultNetwork,
  ReceiveVaultRecord,
} from '@hinkal/common';
import { VaultArrival } from '@hinkal/backend-common';
import type { DepositAndWithdrawRecipient } from './enclaveTypedData.types';
import type { ReferralAttribution } from './partner.types';
import type { LoadedTransferQuote } from './route.types';

// Stored in henclave's vault record, every field encrypted on its own. creatorAddress (whose account pays out),
// networkType and the settle fields come from the record's own plain fields.
export interface ReceiveVaultBinding {
  networkType: ReceiveVaultNetwork;
  creatorAddress: string;
  recipientAddress: string;
  refundTo?: string; // set: whatever gets stuck in the creator's account is refunded here
  variableRate: string; // withdraw rate fixed at creation: hinkal rate + partner fee
  destinationChainId?: number; // set: each payment is bridged instead of withdrawn
  destinationTokenAddress?: string;
  slippagePercentage?: number;
  // Ref the payout is credited to (partner commission): the partner key's ref if one was used, else the body ref.
  // The vault's own `ref` is separate and credits the deposit. e.g. key "partnerX" + body ref "abc":
  // attributionRef = "partnerX", vault ref = "abc".
  attributionRef?: string;
  keyId?: string;
  partnerFeeBps?: number;
}

export type StoredReceiveVaultBinding = Omit<ReceiveVaultBinding, 'networkType' | 'creatorAddress'>;

export type EncryptedReceiveVaultBinding = { [K in keyof StoredReceiveVaultBinding]: string };

export type TransferBridge = Required<Pick<ReceiveVaultBinding, 'destinationChainId' | 'destinationTokenAddress'>> &
  Pick<ReceiveVaultBinding, 'slippagePercentage'>;

// A record as the API returns it: a transfer address's terms are decrypted.
export type ReceiveVaultAccountEntry = Omit<ReceiveVaultRecord, 'destinationChainId'> & { destinationChainId?: number };

// A receive address request that creates a transfer address: recipientAddress is set.
export interface TransferTarget {
  recipientAddress: string;
  bridge?: TransferBridge;
  acceptedChainIds: number[]; // source chains whose payments can reach the target
}

export type CreateTransferAddressParams = {
  chainId: number;
  creatorAddress: string;
  target: TransferTarget;
  variableRate: bigint;
  attribution: ReferralAttribution;
  trackedRef?: string;
  refundTo?: string;
  expiresAt?: number;
  hinkal?: IHinkal;
};

// An API-key address the keeper found funds in recently, and the chains it found them on.
export interface RecentlyAttemptedVault {
  vaultAddress: string;
  network: ReceiveVaultNetwork;
  chainIds: number[];
}

export interface RefundCreator {
  refundTo: string;
  chainIds: Set<number>;
}

export enum TransferPayoutStatus {
  Processing = 'processing',
  WithdrawScheduled = 'withdraw-scheduled',
  Failed = 'failed',
}

export enum TransferBridgeProvider {
  Lifi = 'lifi',
  NearIntents = 'near-intents',
}

export enum TransferBridgeDeliveryStatus {
  Pending = 'pending',
  Delivered = 'delivered',
  Refunded = 'refunded',
  Failed = 'failed',
}

export interface TransferBridgeDelivery {
  status: TransferBridgeDeliveryStatus;
  destinationTxHash?: string;
  receivedAmount?: string;
  receivedTokenAddress?: string;
}

// The bridge a payout went through, so the refund of a bounce can find its payout.
export interface TransferPayoutBridge extends Partial<TransferBridgeDelivery> {
  provider: TransferBridgeProvider;
  temporaryWallet?: string; // LI.FI: a bounce comes back to this wallet
  depositAddress?: string; // NEAR Intents: every bounce lands in one account, so its status says which bounced
  checkedAt?: Date;
  refunded?: boolean;
  refundTxHash?: string;
  refundTokenAddress?: string;
  refundAmount?: string; // what reached refundTo after fees, shared by every payout of one NEAR bounce
}

// LI.FI's status of a bridge by its source tx. DONE with REFUNDED means the funds went back, not to the recipient;
// DONE with PARTIAL means the recipient got a different token than requested.
export type LifiBridgeStatus = {
  status: 'NOT_FOUND' | 'INVALID' | 'PENDING' | 'DONE' | 'FAILED';
  substatus?: string;
  receiving?: { txHash?: string; amount?: string; chainId?: number; token?: { address?: string } };
};

// Addresses are stored normalized (normalizeAddress), so the status route can match them.
export interface TransferPayout {
  chainId: number;
  settleTxHash: string;
  status: TransferPayoutStatus;
  vaultAddress: string;
  creatorAddress: string;
  tokenAddress: string;
  payerTxHashes: string[]; // the payments this settle swept, none already swept by an earlier one
  scheduleId?: string;
  bridge?: TransferPayoutBridge;
  recipientAmount?: string; // direct withdraw only: what the recipient gets
  excessAmount?: string;
  excessRefundTxHashes?: string[];
  excessRefundAmount?: string; // what the change refund paid refundTo, shared by the payouts it refunded together
  error?: string;
  deploymentMode?: string;
  createdAt: Date;
}

// Where a payout stands once its schedule is read.
export type PayoutOutcome =
  | { state: 'processing'; payoutTxHash?: string }
  | { state: 'paid-out'; payoutTxHash: string }
  | { state: 'refunded'; refundTxHash?: string } // the bridge bounced and the bounce went to refundTo
  | { state: 'failed'; error: string };

// What a settled note pays out to. bridge is unset when the note is already in the destination token and chain.
export type PayoutTarget = {
  token: ERC20Token;
  note: bigint;
  recipientAddress: string;
  refundTo?: string;
  variableRate: bigint;
  quote: LoadedTransferQuote | null;
  bridge?: TransferBridge;
};

// spend is the part of the note the payout uses; the rest is refunded to refundTo.
export type PayoutPlan = {
  spend: bigint;
  recipients: DepositAndWithdrawRecipient[];
  feeStructure: FeeStructure;
  bridgeQuote?: DepositAndBridgeQuote;
};

// A bridge from a note in token to recipientAddress in destinationToken. lockedFee, when given, is charged instead
// of today's fee.
export type BridgeRoute = {
  token: ERC20Token;
  destinationToken: ERC20Token;
  recipientAddress: string;
  fromAddress: string;
  variableRate: bigint;
  lockedFee?: FeeStructure;
};

export enum TransferRefundKind {
  Vault = 'vault',
  Utxo = 'utxo',
}

// A refund to refundTo and the payments it returned: from the address, or from the notes of failed payouts.
export interface TransferRefund {
  chainId: number;
  creatorAddress: string;
  tokenAddress: string;
  kind: TransferRefundKind;
  refundTxHashes: string[];
  vaultAddress?: string;
  payerTxHashes: string[];
  refundAmount?: string; // what reached refundTo after fees
  createdAt: Date;
}

// What a refund that just went out returned: a vault refund one tx from one address, a note refund its txs.
export type TransferRefundRecord =
  | { kind: TransferRefundKind.Vault; vaultAddress: string; refundTxHash: string }
  | { kind: TransferRefundKind.Utxo; refundTxHashes: string[]; refundAmount?: bigint };

export type ChainVaultArrival = VaultArrival & { chainId: number };

// Everything the status route matches a payment against.
export type TransferPaymentSources = {
  payouts: TransferPayout[];
  outcomes: Map<string, PayoutOutcome>;
  deliveries: Map<string, TransferBridgeDelivery>;
  refunds: TransferRefund[];
  blockedFunds: ReceiveVaultBlockedFund[];
};
