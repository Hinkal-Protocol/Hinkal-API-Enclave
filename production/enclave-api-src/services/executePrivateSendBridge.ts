import { ENCLAVE_TRANSACT_VARIABLE_RATE } from '@hinkal/common/constants/protocol.constants';
import { IHinkal } from '@hinkal/common/data-structures/Hinkal/IHinkal';
import { getLifiBridgeFees } from '@hinkal/common/functions/utils/hinkalDepositAndBridge.utils';
import { getAmountInToken } from '@hinkal/common/functions/web3/etherFunctions';
import { DepositAndBridgeQuote } from '@hinkal/common/types/bridging-tx.types';
import { FeeStructure } from '@hinkal/common/types/hinkal.types';
import { ERC20Token } from '@hinkal/common/types/token.types';
import { getDepositAndWithdrawFeeStructure } from '../utils/depositAndWithdrawHelpers';
import { hinkalInitializerService } from './hinkalInitializerService';
import { PrivateSendBridgeExecutionParams, WaasPrivateSendBridgeResult } from '../types/privateSendBridge.types';

const getEnclaveBridgeFeeStructure = async (
  hinkal: IHinkal,
  token: ERC20Token,
  quote: DepositAndBridgeQuote,
): Promise<FeeStructure> => {
  if (quote.lifiRecipients?.length) {
    return (await getLifiBridgeFees(hinkal, token, quote.lifiRecipients, ENCLAVE_TRANSACT_VARIABLE_RATE)).feeStructure;
  }
  const nearRecipients = (quote.nearLegs ?? []).map((leg) => ({
    address: leg.depositAddress,
    amount: leg.amount.toString(),
  }));
  return getDepositAndWithdrawFeeStructure(token.chainId, token, nearRecipients, ENCLAVE_TRANSACT_VARIABLE_RATE);
};

export const executePrivateSendBridge = async (
  params: PrivateSendBridgeExecutionParams,
): Promise<WaasPrivateSendBridgeResult> => {
  const {
    organizationId,
    userId,
    signerPublicKey,
    fromAddress,
    sourceToken,
    destToken,
    recipientAddresses,
    amountsWei,
    parsedSlippage,
  } = params;

  return hinkalInitializerService.withHinkalForOrganization(
    organizationId,
    userId,
    signerPublicKey,
    fromAddress,
    sourceToken.chainId,
    async (hinkal) => {
      const quote = await hinkal.getDepositAndBridgeQuote(
        sourceToken,
        destToken,
        amountsWei,
        recipientAddresses,
        parsedSlippage,
      );
      const feeStructure = await getEnclaveBridgeFeeStructure(hinkal, sourceToken, quote);
      const { depositTxHash, scheduleId } = await hinkal.depositAndBridgeWithQuote(
        sourceToken,
        quote,
        undefined,
        feeStructure,
      );
      return {
        txHash: depositTxHash,
        scheduleId,
        expectedAmounts: quote.expectedAmounts.map((amount) => getAmountInToken(destToken, amount)),
      };
    },
  );
};
