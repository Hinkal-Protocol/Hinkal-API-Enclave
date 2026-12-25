import { addressToHexFormat, caseInsensitiveEqual, networkRegistry } from '@hinkal/common';
import { TronWeb } from 'tronweb';

// Hex is the longest accepted form (base58 is 34). Base58 decoding time grows with the square of the input length,
// so oversized input is rejected before decoding.
const TRON_ADDRESS_MAX_LENGTH = 42;

export const verifyTronSignature = (
  signature: string,
  tronAddress: string,
  message: string,
  chainId: number,
): boolean => {
  if (tronAddress.length > TRON_ADDRESS_MAX_LENGTH) return false;

  try {
    const tronWeb = new TronWeb({ fullHost: networkRegistry[chainId].rpcUrl });
    const recovered = tronWeb.utils.message.verifyMessage(message, signature);
    return caseInsensitiveEqual(addressToHexFormat(recovered), addressToHexFormat(tronAddress));
  } catch {
    return false;
  }
};
