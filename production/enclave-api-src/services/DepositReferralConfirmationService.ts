import { getERC20Token } from '@hinkal/erc20-registry';
import {
  AdminTransactionType,
  constructAdminData,
  emitTxPublicData,
  ERC20Token,
  Logger,
  PartnerTransactionType,
} from '@hinkal/common';
import { PendingDepositConfirmation, PendingDepositConfirmationModel } from '../models/PendingDepositReferralSchema';
import { emitReferralVolume } from '../utils/emitReferralVolume';
import { verifyRawDoc } from '../utils/documentSigning';
import { OWN_DEPLOYMENT_MATCH } from '../constants';

const LABEL = 'pending deposit confirmation';

export const confirmPendingDeposit = async (orderId: string, chainId: number, txHash: string): Promise<void> => {
  const query = { orderId, chainId };
  const raw = await PendingDepositConfirmationModel.findOneAndDelete({ ...query, ...OWN_DEPLOYMENT_MATCH }).lean();
  if (!raw) return;

  let pending: PendingDepositConfirmation;
  try {
    pending = (await verifyRawDoc(
      raw as unknown as Record<string, unknown>,
      LABEL,
      query,
    )) as unknown as PendingDepositConfirmation;
  } catch (err) {
    Logger.error(`[DepositReferralConfirmationService] integrity check failed for orderId=${orderId}:`, err);
    return;
  }

  const tokens = pending.tokenAddresses.map((address) => getERC20Token(address, chainId));
  if (tokens.some((token): token is undefined => !token)) {
    Logger.error(`[DepositReferralConfirmationService] unresolved token for orderId=${orderId}`);
    return;
  }

  const amountChanges = pending.amounts.map(BigInt);
  const adminData = constructAdminData(
    pending.action,
    chainId,
    pending.tokenAddresses,
    amountChanges,
    pending.ethereumAddress,
  );
  emitTxPublicData(adminData, { txHash });

  emitReferralVolume(
    { ref: pending.ref, keyId: pending.keyId },
    chainId,
    txHash,
    tokens as ERC20Token[],
    pending.amounts,
    0n,
    pending.action === AdminTransactionType.ApiProoflessDeposit
      ? PartnerTransactionType.ProoflessDeposit
      : PartnerTransactionType.Deposit,
  );
};
