import { DepositAndBridgeQuote } from '@hinkal/common';
import { ERC20Token } from '@hinkal/common/types/token.types';

export type PrivateSendBridgeQuotePayload = {
  address: string;
  issuedAt: number;
  txCompletionTime?: number;
  quote: DepositAndBridgeQuote;
};

export type PrivateSendBridgeRecipient = {
  address: string;
  amount: number | string;
};

export type ValidatedPrivateSendBridgeRequest = {
  sourceToken: ERC20Token;
  destToken: ERC20Token;
  recipientAddresses: string[];
  amountsWei: bigint[];
  parsedSlippage: number | undefined;
};

export type PrivateSendBridgeExecutionParams = ValidatedPrivateSendBridgeRequest & {
  organizationId: string;
  userId: string;
  signerPublicKey: string;
  fromAddress: string;
};

export type WaasPrivateSendBridgeResult = {
  txHash: string;
  scheduleId: string;
  expectedAmounts: string[];
};
