import { isSolanaLike, isTronLike, isValidTronAddress, Logger } from '@hinkal/common';
import { ethers, TypedDataDomain, TypedDataField } from 'ethers';
import { verifyEthereumSignature } from './verifiers/verifyEthereumSignature';
import { verifyEthereumTypedDataSignature } from './verifiers/verifyEthereumTypedDataSignature';
import { verifySolanaSignature } from './verifiers/verifySolanaSignature';
import { verifyTronSignature } from './verifiers/verifyTronSignature';
import { verifyTronTypedDataSignature } from './verifiers/verifyTronTypedDataSignature';

// Smart-wallet signatures vary in length, but even a large multi-signer passkey wallet needs only about 12,500
// characters. Checking a far longer one blocks the event loop and forwards it to the RPC providers.
const SIGNATURE_MAX_LENGTH = 32_768;

export const verifySignature = async (
  signature: string,
  address: string,
  message: string,
  chainId: number,
): Promise<boolean> => {
  if (signature.length > SIGNATURE_MAX_LENGTH) return false;

  try {
    if (isTronLike(chainId)) {
      return verifyTronSignature(signature, address, message, chainId);
    }

    if (isSolanaLike(chainId)) {
      return verifySolanaSignature(signature, address, message);
    }

    return verifyEthereumSignature(signature, address, message, chainId);
  } catch (error) {
    Logger.error('Error verifying signature', error);
    return false;
  }
};

export const verifyTypedDataSignature = async (
  signature: string,
  address: string,
  domain: TypedDataDomain,
  types: Record<string, TypedDataField[]>,
  value: Record<string, unknown>,
  chainId: number,
): Promise<boolean> => {
  if (signature.length > SIGNATURE_MAX_LENGTH) return false;

  try {
    if (ethers.isAddress(address)) {
      return verifyEthereumTypedDataSignature(signature, address, domain, types, value, chainId);
    }

    if (isValidTronAddress(address)) {
      return verifyTronTypedDataSignature(signature, address, domain, types, value);
    }

    return false;
  } catch (error) {
    Logger.error('Error verifying typed data signature', error);
    return false;
  }
};
