import {
  addressToHexFormat,
  chainIds,
  currentSolanaChainId,
  currentTronChainId,
  getPublicBalancesOfTokens,
  getSolanaPublicBalances,
  isSolanaLike,
  isValidSolanaPublicKey,
  isValidTronAddress,
  Logger,
  toBase58IfTron,
  TokenBalance,
  validateWalletAddressForChainId,
} from '@hinkal/common';
import { getErc20TokensForChain } from '@hinkal/erc20-registry';
import { hinkalInitializerService } from '../services/hinkalInitializerService';
import { walletSecretsService } from '../services/walletSecretsService';

const getWalletChainId = (walletAddress: string): number => {
  if (isValidTronAddress(walletAddress)) return currentTronChainId;
  if (isValidSolanaPublicKey(walletAddress)) return currentSolanaChainId;
  return chainIds.ethMainnet;
};

export const fetchPrivateBalances = async (
  organizationId: string,
  userId: string,
  signerPublicKey: string,
  requestWalletAddress: string,
  chainId: number | undefined,
  useBlockedUtxos: boolean,
) => {
  const walletAddress =
    chainId === undefined
      ? await walletSecretsService.resolveWalletAddress(organizationId, userId, signerPublicKey, requestWalletAddress)
      : requestWalletAddress;
  if (chainId !== undefined) {
    validateWalletAddressForChainId(walletAddress, chainId);
  }

  return hinkalInitializerService.withHinkalForOrganization(
    organizationId,
    userId,
    signerPublicKey,
    walletAddress,
    getWalletChainId(walletAddress),
    async (hinkal) => {
      const targetChainIds = chainId !== undefined ? [chainId] : hinkal.getSupportedChains();

      const privateTokenBalancesByChain = await hinkal.getTotalBalances(
        targetChainIds,
        undefined,
        undefined,
        false,
        true,
        useBlockedUtxos,
      );
      const privateTokenBalances = [...privateTokenBalancesByChain.values()].flat();

      return privateTokenBalances
        .filter(({ balance }) => balance > 0n)
        .map(({ token, balance }) => ({ token, balance: balance.toString() }));
    },
  );
};

export const fetchStuckBridgeBalances = async (
  organizationId: string,
  userId: string,
  signerPublicKey: string,
  requestWalletAddress: string,
) => {
  const walletAddress = await walletSecretsService.resolveWalletAddress(
    organizationId,
    userId,
    signerPublicKey,
    requestWalletAddress,
  );

  return hinkalInitializerService.withHinkalForOrganization(
    organizationId,
    userId,
    signerPublicKey,
    walletAddress,
    getWalletChainId(walletAddress),
    async (hinkal) => {
      const balances = await hinkal.getStuckBridgeBalances(hinkal.getSupportedChains());
      return balances.map(({ token, balance }) => ({ token, balance: balance.toString() }));
    },
  );
};

export const fetchPublicBalances = async (requestWalletAddress: string, chainId: number) => {
  const walletAddress = toBase58IfTron(chainId, requestWalletAddress);
  validateWalletAddressForChainId(walletAddress, chainId);

  let balancesByChain: TokenBalance[] = [];
  try {
    if (isSolanaLike(chainId)) {
      balancesByChain = await getSolanaPublicBalances(chainId, walletAddress, getErc20TokensForChain(chainId));
    } else {
      balancesByChain = await getPublicBalancesOfTokens(chainId, addressToHexFormat(walletAddress));
    }
  } catch (err) {
    Logger.error(`Error fetching public balances for chainId ${chainId}:`, err);
  }

  return balancesByChain
    .filter(({ balance }) => balance > 0n)
    .map(({ token, balance }) => ({ token, balance: balance.toString() }));
};
