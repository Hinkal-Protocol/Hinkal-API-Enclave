import mongoose, { Schema } from 'mongoose';
import {
  TransferBridgeDeliveryStatus,
  TransferBridgeProvider,
  TransferPayout,
  TransferPayoutBridge,
  TransferPayoutStatus,
} from '../types';

const TransferPayoutBridgeSchema = new Schema<TransferPayoutBridge>(
  {
    provider: { type: String, enum: Object.values(TransferBridgeProvider), required: true },
    temporaryWallet: { type: String },
    depositAddress: { type: String },
    status: { type: String, enum: Object.values(TransferBridgeDeliveryStatus) },
    destinationTxHash: { type: String },
    receivedAmount: { type: String },
    receivedTokenAddress: { type: String },
    checkedAt: { type: Date },
    refunded: { type: Boolean },
    refundTxHash: { type: String },
    refundTokenAddress: { type: String },
    refundAmount: { type: String },
  },
  { _id: false },
);

const TransferPayoutSchema = new Schema<TransferPayout>(
  {
    chainId: { type: Number, required: true },
    settleTxHash: { type: String, required: true },
    status: { type: String, enum: Object.values(TransferPayoutStatus), required: true },
    vaultAddress: { type: String, required: true },
    creatorAddress: { type: String, required: true },
    tokenAddress: { type: String, required: true },
    payerTxHashes: { type: [String], default: [] },
    scheduleId: { type: String },
    bridge: { type: TransferPayoutBridgeSchema },
    recipientAmount: { type: String },
    excessAmount: { type: String },
    excessRefundTxHashes: { type: [String], default: undefined },
    excessRefundAmount: { type: String },
    error: { type: String },
    deploymentMode: { type: String },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

// Unique: inserting the row claims the payout, so a settle is never withdrawn twice.
TransferPayoutSchema.index({ chainId: 1, settleTxHash: 1 }, { unique: true });
TransferPayoutSchema.index({ vaultAddress: 1 });
TransferPayoutSchema.index({ creatorAddress: 1, chainId: 1, tokenAddress: 1 });
TransferPayoutSchema.index({ 'bridge.temporaryWallet': 1 }, { sparse: true });

export const TransferPayoutModel = mongoose.model<TransferPayout>('TransferPayout', TransferPayoutSchema);
