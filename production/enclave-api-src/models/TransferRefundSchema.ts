import mongoose, { Schema } from 'mongoose';
import { TransferRefund, TransferRefundKind } from '../types';

const TransferRefundSchema = new Schema<TransferRefund>(
  {
    chainId: { type: Number, required: true },
    creatorAddress: { type: String, required: true },
    tokenAddress: { type: String, required: true },
    kind: { type: String, enum: Object.values(TransferRefundKind), required: true },
    refundTxHashes: { type: [String], required: true },
    vaultAddress: { type: String },
    payerTxHashes: { type: [String], default: [] },
    refundAmount: { type: String },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

TransferRefundSchema.index({ vaultAddress: 1 });
TransferRefundSchema.index({ creatorAddress: 1, chainId: 1, tokenAddress: 1 });

export const TransferRefundModel = mongoose.model<TransferRefund>('TransferRefund', TransferRefundSchema);
