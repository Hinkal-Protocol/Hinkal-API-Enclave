import mongoose, { Schema } from 'mongoose';
import { ReceiveVaultNetwork } from '@hinkal/common';
import { TransferQuoteMode } from '../types';

// terms is the encrypted TransferQuoteTerms JSON; the plain fields are only what lookups and sweeps need.
export interface TransferQuoteRecord {
  quoteId: string;
  keyId: string;
  networkType: ReceiveVaultNetwork;
  vaultAddress: string;
  mode: TransferQuoteMode;
  expiresAt: number;
  terms: string;
  signature: string;
  createdAt: Date;
  deploymentMode?: string;
  enclaveHmac?: object;
}

const TransferQuoteSchema = new Schema<TransferQuoteRecord>(
  {
    quoteId: { type: String, required: true },
    keyId: { type: String, required: true },
    networkType: { type: String, enum: Object.values(ReceiveVaultNetwork), required: true },
    vaultAddress: { type: String, required: true },
    mode: { type: String, enum: Object.values(TransferQuoteMode), required: true },
    expiresAt: { type: Number, required: true },
    terms: { type: String, required: true },
    signature: { type: String, required: true },
    createdAt: { type: Date, required: true },
    deploymentMode: { type: String },
    enclaveHmac: { type: Object },
  },
  { versionKey: false },
);

TransferQuoteSchema.index({ quoteId: 1 }, { unique: true });
TransferQuoteSchema.index({ networkType: 1, vaultAddress: 1 }, { unique: true });
TransferQuoteSchema.index({ expiresAt: 1 });

export const TransferQuoteModel = mongoose.model<TransferQuoteRecord>('TransferQuote', TransferQuoteSchema);
