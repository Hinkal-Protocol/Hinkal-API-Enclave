import mongoose from 'mongoose';
import { getErrorMessage, getOneClickStatus, httpClient, Logger } from '@hinkal/common';
import { LIFI_STATUS_URL } from '../constants';
import { TransferPayoutModel } from '../models/TransferPayoutSchema';
import {
  LifiBridgeStatus,
  TransferBridgeDelivery,
  TransferBridgeDeliveryStatus,
  TransferBridgeProvider,
  TransferPayout,
  TransferPayoutBridge,
} from '../types';

const CHECK_INTERVAL_MS = 10 * 1000;
const GIVE_UP_AFTER_MS = 24 * 60 * 60 * 1000;

const UNDELIVERED_STATUSES = [TransferBridgeDeliveryStatus.Refunded, TransferBridgeDeliveryStatus.Failed];

const TX_HASH_PATTERN = /^(0x)?[0-9a-zA-Z]{20,128}$/;
const ADDRESS_PATTERN = /^(0x)?[0-9a-zA-Z]{20,64}$/;
const AMOUNT_PATTERN = /^\d{1,78}$/;
// LI.FI answers a tx it doesn't know (NOT_FOUND, INVALID) with these instead of a status.
const LIFI_UNKNOWN_TX_HTTP_STATUSES = [400, 404];

const matching = (value: string | undefined, pattern: RegExp): string | undefined =>
  value !== undefined && pattern.test(value) ? value : undefined;

// Provider answers are external input: only well-formed values are stored and returned.
const deliveredWith = (
  destinationTxHash: string | undefined,
  receivedAmount: string | undefined,
  receivedTokenAddress?: string,
): TransferBridgeDelivery => {
  const txHash = matching(destinationTxHash, TX_HASH_PATTERN);
  const amount = matching(receivedAmount, AMOUNT_PATTERN);
  const tokenAddress = matching(receivedTokenAddress, ADDRESS_PATTERN);
  return {
    status: TransferBridgeDeliveryStatus.Delivered,
    ...(txHash && { destinationTxHash: txHash }),
    ...(amount && { receivedAmount: amount }),
    ...(tokenAddress && { receivedTokenAddress: tokenAddress }),
  };
};

const lifiDelivery = async (sourceTxHash: string): Promise<TransferBridgeDelivery> => {
  const { status, substatus, receiving } = await httpClient.get<LifiBridgeStatus>(
    `${LIFI_STATUS_URL}?txHash=${encodeURIComponent(sourceTxHash)}`,
    { validateStatus: (code: number) => (code >= 200 && code < 300) || LIFI_UNKNOWN_TX_HTTP_STATUSES.includes(code) },
  );
  if (status === 'FAILED') return { status: TransferBridgeDeliveryStatus.Failed };
  if (status !== 'DONE') return { status: TransferBridgeDeliveryStatus.Pending };
  if (substatus === 'REFUNDED') return { status: TransferBridgeDeliveryStatus.Refunded };
  return deliveredWith(receiving?.txHash, receiving?.amount, receiving?.token?.address);
};

const nearDelivery = async (depositAddress: string): Promise<TransferBridgeDelivery> => {
  const { status, swapDetails } = await getOneClickStatus(depositAddress);
  if (status === 'REFUNDED') return { status: TransferBridgeDeliveryStatus.Refunded };
  if (status === 'FAILED') return { status: TransferBridgeDeliveryStatus.Failed };
  if (status !== 'SUCCESS') return { status: TransferBridgeDeliveryStatus.Pending };
  return deliveredWith(swapDetails?.destinationChainTxHashes?.[0]?.hash, swapDetails?.amountOut);
};

const storedDelivery = ({
  status = TransferBridgeDeliveryStatus.Pending,
  destinationTxHash,
  receivedAmount,
  receivedTokenAddress,
}: TransferPayoutBridge): TransferBridgeDelivery => ({
  status,
  ...(destinationTxHash && { destinationTxHash }),
  ...(receivedAmount && { receivedAmount }),
  ...(receivedTokenAddress && { receivedTokenAddress }),
});

// Providers can report success before the destination tx and amount, so a delivery is final only with both.
const isFinal = ({ status, destinationTxHash, receivedAmount }: TransferBridgeDelivery): boolean =>
  UNDELIVERED_STATUSES.includes(status) ||
  (status === TransferBridgeDeliveryStatus.Delivered && !!destinationTxHash && !!receivedAmount);

const notFinalFilter = () => ({
  $nor: [
    { 'bridge.status': mongoose.trusted({ $in: UNDELIVERED_STATUSES }) },
    {
      'bridge.status': TransferBridgeDeliveryStatus.Delivered,
      'bridge.destinationTxHash': mongoose.trusted({ $exists: true }),
      'bridge.receivedAmount': mongoose.trusted({ $exists: true }),
    },
  ],
});

// checkedAt is set on a failed lookup too, so a provider outage is not asked again on every status call. A delivery
// is only ever completed: a late answer of another status never overwrites it.
const storeDelivery = (
  chainId: number,
  settleTxHash: string,
  delivery: TransferBridgeDelivery | undefined,
): Promise<unknown> =>
  TransferPayoutModel.updateOne(
    {
      chainId,
      settleTxHash,
      ...notFinalFilter(),
      ...(delivery &&
        delivery.status !== TransferBridgeDeliveryStatus.Delivered && {
          'bridge.status': mongoose.trusted({ $ne: TransferBridgeDeliveryStatus.Delivered }),
        }),
    },
    {
      $set: {
        'bridge.checkedAt': new Date(),
        ...(delivery && { 'bridge.status': delivery.status }),
        ...(delivery?.destinationTxHash && { 'bridge.destinationTxHash': delivery.destinationTxHash }),
        ...(delivery?.receivedAmount && { 'bridge.receivedAmount': delivery.receivedAmount }),
        ...(delivery?.receivedTokenAddress && { 'bridge.receivedTokenAddress': delivery.receivedTokenAddress }),
      },
    },
  ).catch((err) =>
    Logger.error(`[transfer-bridge] could not store delivery of ${chainId}:${settleTxHash}:`, getErrorMessage(err)),
  );

const fetchDelivery = (
  { provider, depositAddress }: TransferPayoutBridge,
  sourceTxHash: string | undefined,
): Promise<TransferBridgeDelivery> | undefined => {
  if (provider === TransferBridgeProvider.Lifi) return sourceTxHash ? lifiDelivery(sourceTxHash) : undefined;
  return depositAddress ? nearDelivery(depositAddress) : undefined;
};

// A LI.FI bridge is looked up by its source tx, so it needs the mined payout tx; NEAR by its deposit address.
// Final answers are stored for good; anything else is re-asked at most every CHECK_INTERVAL_MS unless fresh.
export const resolveBridgeDelivery = async (
  { chainId, settleTxHash, bridge, createdAt }: TransferPayout,
  sourceTxHash: string | undefined,
  fresh = false,
): Promise<TransferBridgeDelivery | undefined> => {
  if (!bridge) return undefined;
  const stored = storedDelivery(bridge);
  if (isFinal(stored)) return stored;
  const checkedRecently = bridge.checkedAt && Date.now() - new Date(bridge.checkedAt).getTime() < CHECK_INTERVAL_MS;
  if (checkedRecently && !fresh) return stored;

  let delivery: TransferBridgeDelivery | undefined;
  try {
    delivery = await fetchDelivery(bridge, sourceTxHash);
  } catch (err) {
    Logger.error(
      `[transfer-bridge] ${bridge.provider} status of ${chainId}:${settleTxHash} failed:`,
      getErrorMessage(err),
    );
  }
  // A provider still answering pending a day after the payout, such as LI.FI not knowing the tx, never will deliver.
  // A failed lookup is not an answer, so an outage never fails a payout.
  if (
    delivery?.status === TransferBridgeDeliveryStatus.Pending &&
    stored.status === TransferBridgeDeliveryStatus.Pending &&
    Date.now() - new Date(createdAt).getTime() > GIVE_UP_AFTER_MS
  )
    delivery = { status: TransferBridgeDeliveryStatus.Failed };
  if (!delivery) {
    await storeDelivery(chainId, settleTxHash, undefined);
    return stored;
  }

  await storeDelivery(chainId, settleTxHash, delivery);
  // Matches what is stored: fields this answer lacks are kept, and a delivery is never undone.
  if (stored.status === TransferBridgeDeliveryStatus.Delivered && delivery.status !== stored.status) return stored;
  return { ...stored, ...delivery };
};
