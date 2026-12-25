import { FeeStructure, ReceiveVaultNetwork } from '@hinkal/common';
import { DEPLOYMENT_MODE } from '../constants';
import { TransferQuoteModel, TransferQuoteRecord } from '../models/TransferQuoteSchema';
import { LoadedTransferQuote, TransferQuoteMode, TransferQuoteTerms } from '../types';
import { sealDocument, toRecord, verifyRawDoc } from './documentSigning';
import { decryptLargeField, encryptLargeField } from './orderFieldEncryption';

type SaveTransferQuoteParams = {
  quoteId: string;
  keyId: string;
  networkType: ReceiveVaultNetwork;
  vaultAddress: string;
  mode: TransferQuoteMode;
  expiresAt: number;
  terms: TransferQuoteTerms;
  signature: string;
};

export const saveTransferQuote = async ({ terms, ...fields }: SaveTransferQuoteParams): Promise<void> => {
  const sealed = await sealDocument({
    ...fields,
    terms: await encryptLargeField(JSON.stringify(terms)),
    createdAt: new Date(),
    deploymentMode: DEPLOYMENT_MODE,
  });
  await TransferQuoteModel.create(sealed);
};

// A quote that fails its seal throws rather than reading as absent: absent means "no quote", which pays out freely.
export const loadTransferQuote = async (
  networkType: ReceiveVaultNetwork,
  vaultAddress: string,
): Promise<LoadedTransferQuote | null> => {
  const query = { networkType, vaultAddress };
  const raw = await TransferQuoteModel.findOne(query).lean();
  const verified = await verifyRawDoc(toRecord(raw), 'TransferQuote', query);
  if (!verified) return null;
  const quote = verified as unknown as TransferQuoteRecord;
  return { ...quote, terms: JSON.parse(await decryptLargeField(quote.terms)) as TransferQuoteTerms };
};

export const lockFeeStructure = ({ feeToken, flatFee, variableRate }: FeeStructure): FeeStructure<string> => ({
  feeToken,
  flatFee: flatFee.toString(),
  variableRate: variableRate.toString(),
});

export const lockedSettleFee = ({ terms }: LoadedTransferQuote): bigint | undefined =>
  terms.settleFee === undefined ? undefined : BigInt(terms.settleFee);

export const lockedPayoutFee = ({ terms }: LoadedTransferQuote): FeeStructure | undefined =>
  terms.payoutFee && {
    feeToken: terms.payoutFee.feeToken,
    flatFee: BigInt(terms.payoutFee.flatFee),
    variableRate: BigInt(terms.payoutFee.variableRate),
  };
