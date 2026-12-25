import {
  addressEqual,
  API_ERROR_MESSAGES,
  buildReceiveVaultRecoverWithFee,
  getErrorMessage,
  getReceiveVaultCanonicalChainId,
  getReceiveVaultRecoverFeeStructure,
  Hinkal,
  HttpError,
  isReceiveVaultDeployed,
  isValidAddressForChain,
  Logger,
  normalizeAddress,
  ReceiveVaultBlockedFund,
  receiveVaultChainsForNetwork,
  ReceiveVaultNetwork,
  recoverStuckBridgeBalance,
  THROWN_ERROR_MESSAGES,
  toJsonSafe,
  TokenBalance,
} from '@hinkal/common';
import { getERC20Token } from '@hinkal/erc20-registry';
import { executeReceiveVaultRecoverWithFee } from '../utils/receiveVaultHenclaveCalls';
import { trackReceiveVaultRecovery } from '../utils/trackReceiveVaultRecovery';
import {
  findUnrefundedExcessPayouts,
  recordBridgeRefund,
  recordExcessRefund,
  recordTransferRefund,
  sumWithdrawals,
} from './transferRefund';
import { hinkalInitializerService } from './hinkalInitializerService';
import { partnerCreatorAddress } from './receiveVaultBinding';
import {
  ChainStuckBalances,
  ChainStuckSums,
  ChainSummedStuckBalances,
  ReceiveVaultTxData,
  RecoverStuckBalanceParams,
  RecoverStuckBalanceResult,
  ReferralAttribution,
  RefundToRecoverResult,
  SentRecoveryResult,
  StuckBalance,
  StuckBalanceKind,
  StuckBalanceSource,
  StuckSourceAmount,
  TransferRefundKind,
} from '../types';

export const sumByToken = (balances: TokenBalance[]): Map<string, bigint> => {
  const totals = new Map<string, bigint>();
  balances.forEach(({ token, balance }) =>
    totals.set(token.erc20TokenAddress, (totals.get(token.erc20TokenAddress) ?? 0n) + balance),
  );
  return totals;
};

const getUtxoBalances = async (
  hinkal: Hinkal<unknown>,
  chainId: number,
  useBlockedUtxos: boolean,
): Promise<TokenBalance[]> => {
  const balancesByChain = await hinkal.getTotalBalances([chainId], undefined, undefined, false, true, useBlockedUtxos);
  const chainBalances = balancesByChain.get(chainId);
  if (!chainBalances)
    throw new Error(`${THROWN_ERROR_MESSAGES.FAILED_TO_FETCH_STUCK_BALANCES_FOR_CHAINID}: ${chainId}`);
  return chainBalances;
};

export const getStuckUtxoBalances = (hinkal: Hinkal<unknown>, chainId: number): Promise<TokenBalance[]> =>
  getUtxoBalances(hinkal, chainId, true);

// A transfer creator account only gets unblocked notes as the change an exact quote's payout leaves.
export const getChangeUtxoBalances = async (hinkal: Hinkal<unknown>, chainId: number): Promise<TokenBalance[]> =>
  (await getUtxoBalances(hinkal, chainId, false)).filter(({ balance }) => balance > 0n);

const hasTokenBalance = (chainId: number, balances: TokenBalance[], tokenAddress: string): boolean =>
  balances.some(({ token, balance }) => balance > 0n && addressEqual(chainId, token.erc20TokenAddress, tokenAddress));

export const recoverStuckBridgeBalances = async (
  hinkal: Hinkal<unknown>,
  chainId: number,
  tokenAddress: string,
  recipientAddress: string,
  transferCreatorAddress?: string,
) => {
  const balances = (await hinkal.getStuckBridgeBalances([chainId])).filter(({ token }) =>
    addressEqual(chainId, token.erc20TokenAddress, tokenAddress),
  );

  const errors: string[] = [];
  let recoveredAmount = 0n;
  await balances.reduce(async (previous, balance) => {
    await previous;
    try {
      const { txHash, amount } = await recoverStuckBridgeBalance(hinkal, balance, recipientAddress);
      recoveredAmount += balance.balance;
      if (transferCreatorAddress) recordBridgeRefund(transferCreatorAddress, chainId, balance, txHash, amount);
    } catch (error) {
      errors.push(getErrorMessage(error));
    }
  }, Promise.resolve());

  return {
    foundCount: balances.length,
    recoveredCount: balances.length - errors.length,
    recoveredAmount,
    errors,
  };
};

export const recoverVault = async (
  hinkal: Hinkal<unknown>,
  attribution: ReferralAttribution,
  chainId: number,
  vaultAddress: string,
  tokenAddress: string,
  recipientAddress: string,
): Promise<ReceiveVaultTxData> => {
  const { entries, blockedFunds } = await hinkal.getReceiveVaultAccount();
  const record = [...entries, ...blockedFunds.map(({ record: entryRecord }) => entryRecord)].find((entryRecord) =>
    addressEqual(chainId, entryRecord.vaultAddress, vaultAddress),
  );
  if (!record)
    throw new Error(`${THROWN_ERROR_MESSAGES.RECEIVE_ADDRESS_DOES_NOT_BELONG_TO_THIS_ACCOUNT}: ${vaultAddress}`);

  const recovery = await hinkal.recoverReceiveVault(record, tokenAddress, chainId, recipientAddress, true);
  if (attribution.ref !== undefined) {
    trackReceiveVaultRecovery(hinkal, attribution, chainId, record, tokenAddress, recipientAddress, blockedFunds);
  }
  return recovery;
};

// Only stuck utxos need a registry token; vault and bridge recover any token, like their own routes.
const recoverStuckUtxo = async ({
  hinkal,
  chainId,
  tokenAddress,
  recipientAddress,
  ref,
}: RecoverStuckBalanceParams): Promise<{ txHashes: string[] }> => {
  const token = getERC20Token(tokenAddress, chainId);
  if (!token) throw new HttpError(400, API_ERROR_MESSAGES.TOKEN_NOT_FOUND);
  const withdrawals = await hinkal.withdrawStuckUtxos(token, recipientAddress, ref);
  return { txHashes: withdrawals.map(({ txHash }) => txHash) };
};

const recoverStuckBridge = async ({
  hinkal,
  chainId,
  tokenAddress,
  recipientAddress,
  transferCreatorAddress,
}: RecoverStuckBalanceParams): Promise<SentRecoveryResult> => {
  const { foundCount, recoveredCount, recoveredAmount, errors } = await recoverStuckBridgeBalances(
    hinkal,
    chainId,
    tokenAddress,
    recipientAddress,
    transferCreatorAddress,
  );
  if (!foundCount) throw new HttpError(400, API_ERROR_MESSAGES.NO_STUCK_BRIDGE_BALANCE);
  if (!recoveredCount) throw new HttpError(500, errors[0]);
  return { recoveredCount, recoveredAmount: recoveredAmount.toString(), failedCount: errors.length, errors };
};

const recoverStuckVault = async ({
  hinkal,
  chainId,
  tokenAddress,
  recipientAddress,
  vaultAddress = '',
  attribution,
}: RecoverStuckBalanceParams): Promise<RecoverStuckBalanceResult> => ({
  txData: toJsonSafe(
    await recoverVault(hinkal, attribution, chainId, vaultAddress, tokenAddress, recipientAddress),
  ) as ReceiveVaultTxData,
});

const RECOVERIES = {
  [StuckBalanceKind.Utxo]: recoverStuckUtxo,
  [StuckBalanceKind.Bridge]: recoverStuckBridge,
  [StuckBalanceKind.Vault]: recoverStuckVault,
};

const failOnScanError =
  (kind: StuckBalanceKind) =>
  (error: unknown): never => {
    Logger.error(`[stuck-balances] ${kind} scan failed:`, error);
    throw error;
  };

const toSourceResponse = (source: StuckSourceAmount): StuckBalanceSource =>
  source.kind === StuckBalanceKind.Vault
    ? {
        kind: source.kind,
        amount: source.amount.toString(),
        vaultAddress: source.vaultAddress,
        reason: source.reason,
      }
    : { kind: source.kind, amount: source.amount.toString() };

const loadBlockedFunds = (hinkal: Hinkal<unknown>): Promise<ReceiveVaultBlockedFund[]> =>
  hinkal
    .getReceiveVaultAccount()
    .then((account) => account.blockedFunds)
    .catch(failOnScanError(StuckBalanceKind.Vault));

// blockedFunds may be passed in: the vault scan covers every chain of the network, so one scan serves them all.
// includeChange adds unblocked notes to the utxo kind, only for transfer creator accounts.
export const getStuckBalances = async (
  hinkal: Hinkal<unknown>,
  chainId: number,
  blockedFunds?: ReceiveVaultBlockedFund[],
  includeChange = false,
): Promise<StuckBalance[]> => {
  const [utxoBalances, bridgeBalances, vaultFunds] = await Promise.all([
    Promise.all([getStuckUtxoBalances(hinkal, chainId), includeChange ? getChangeUtxoBalances(hinkal, chainId) : []])
      .then((balances) => balances.flat())
      .catch(failOnScanError(StuckBalanceKind.Utxo)),
    hinkal.getStuckBridgeBalances([chainId]).catch(failOnScanError(StuckBalanceKind.Bridge)),
    blockedFunds ?? loadBlockedFunds(hinkal),
  ]);

  const sources: StuckSourceAmount[] = [
    ...Array.from(
      sumByToken(utxoBalances),
      ([tokenAddress, amount]): StuckSourceAmount => ({ tokenAddress, kind: StuckBalanceKind.Utxo, amount }),
    ),
    ...Array.from(
      sumByToken(bridgeBalances),
      ([tokenAddress, amount]): StuckSourceAmount => ({ tokenAddress, kind: StuckBalanceKind.Bridge, amount }),
    ),
    ...vaultFunds
      .filter(({ token }) => token.chainId === chainId)
      .map(
        ({ record, token, amount, reason }): StuckSourceAmount => ({
          tokenAddress: token.erc20TokenAddress,
          kind: StuckBalanceKind.Vault,
          amount,
          vaultAddress: record.vaultAddress,
          reason,
        }),
      ),
  ].filter(({ amount }) => amount > 0n);

  const byToken = new Map<string, StuckSourceAmount[]>();
  // Sources read token addresses from different places, so case can differ for the same token.
  sources.forEach((source) => {
    const key = normalizeAddress(chainId, source.tokenAddress);
    byToken.set(key, [...(byToken.get(key) ?? []), source]);
  });

  return Array.from(byToken.values(), (tokenSources) => ({
    chainId,
    tokenAddress: tokenSources[0].tokenAddress,
    balance: tokenSources.reduce((sum, { amount }) => sum + amount, 0n).toString(),
    sources: tokenSources.map(toSourceResponse),
  }));
};

export const recoverStuckBalance = (params: RecoverStuckBalanceParams, kind: StuckBalanceKind) => {
  if (!Object.hasOwn(RECOVERIES, kind)) throw new HttpError(400, `Invalid kind: ${String(kind)}`);
  return RECOVERIES[kind](params);
};

// Adds up each chain's sources per token and kind: the partner only needs what is stuck for its refundTo.
const sumChainBalances = (scans: ChainStuckBalances[]): ChainSummedStuckBalances[] => {
  const byChain = new Map<number, ChainStuckSums>();
  scans.forEach(({ chainId, balances, error }) => {
    const chain: ChainStuckSums = byChain.get(chainId) ?? { tokens: new Map() };
    if (error) chain.error = error;
    balances.forEach(({ tokenAddress, sources }) => {
      const key = normalizeAddress(chainId, tokenAddress);
      const token = chain.tokens.get(key) ?? { tokenAddress, kinds: new Map<StuckBalanceKind, bigint>() };
      sources.forEach(({ kind, amount }) => token.kinds.set(kind, (token.kinds.get(kind) ?? 0n) + BigInt(amount)));
      chain.tokens.set(key, token);
    });
    byChain.set(chainId, chain);
  });

  return Array.from(byChain, ([chainId, { error, tokens }]) => ({
    chainId,
    balances: Array.from(tokens.values(), ({ tokenAddress, kinds }) => ({
      tokenAddress,
      balance: Array.from(kinds.values())
        .reduce((sum, amount) => sum + amount, 0n)
        .toString(),
      sources: Array.from(kinds, ([kind, amount]) => ({ kind, amount: amount.toString() })),
    })),
    ...(error && { error }),
  })).filter(({ balances, error }) => balances.length || error);
};

// One creator account's stuck funds on every chain of its network. The vault scan already covers every chain,
// so it runs once and is shared instead of once per chain.
const scanCreator = async (creatorAddress: string, network: ReceiveVaultNetwork): Promise<ChainStuckBalances[]> => {
  const chainIds = receiveVaultChainsForNetwork(network);
  const account = await hinkalInitializerService
    .withHinkalForAddress(creatorAddress, getReceiveVaultCanonicalChainId(network), (hinkal) =>
      hinkal.getReceiveVaultAccount(),
    )
    .catch((err) => {
      Logger.error(`[refund-to] vault scan of ${creatorAddress} failed:`, getErrorMessage(err));
      return getErrorMessage(err);
    });
  // No address was ever created for this refundTo on this network.
  if (typeof account !== 'string' && !account.entries.length) return [];
  const blockedFunds = typeof account === 'string' ? account : account.blockedFunds;
  return Promise.all(
    chainIds.map(async (chainId): Promise<ChainStuckBalances> => {
      try {
        if (typeof blockedFunds === 'string') throw new Error(blockedFunds);
        const balances = await hinkalInitializerService.withHinkalForAddress(creatorAddress, chainId, (hinkal) =>
          getStuckBalances(hinkal, chainId, blockedFunds, true),
        );
        return { chainId, balances };
      } catch (err) {
        Logger.error(`[refund-to] stuck scan of ${creatorAddress} on ${chainId} failed:`, getErrorMessage(err));
        return { chainId, balances: [], error: getErrorMessage(err) };
      }
    }),
  );
};

// The address format picks the network(s): an EVM refundTo only matches EVM addresses.
export const getRefundToNetworks = (refundTo: string): ReceiveVaultNetwork[] =>
  Object.values(ReceiveVaultNetwork).filter((network) =>
    isValidAddressForChain(getReceiveVaultCanonicalChainId(network), refundTo),
  );

// Stuck funds on every chain of the partner's transfer addresses that refund to refundTo: one creator account per network.
export const getRefundToStuckBalances = async (
  refundTo: string,
  keyId: string,
): Promise<ChainSummedStuckBalances[]> => {
  const scans = await Promise.all(
    getRefundToNetworks(refundTo).map((network) =>
      scanCreator(partnerCreatorAddress(network, keyId, refundTo), network),
    ),
  );
  return sumChainBalances(scans.flat());
};

// The relayer sends recoverWithFee and keeps the fee, priced in the vault's own token; returns the tx hash.
export const recoverVaultFundWithFee = async (
  hinkal: Hinkal<unknown>,
  { record, token, amount }: ReceiveVaultBlockedFund,
  refundTo: string,
  creatorAddress: string,
): Promise<string> => {
  const { chainId, erc20TokenAddress } = token;
  const { flatFee } = await getReceiveVaultRecoverFeeStructure(
    chainId,
    erc20TokenAddress,
    refundTo,
    await isReceiveVaultDeployed(chainId, record.vaultAddress),
  );
  if (amount <= flatFee) throw new Error(THROWN_ERROR_MESSAGES.INSUFFICIENT_BALANCE_TO_COVER_FEE);
  const call = await buildReceiveVaultRecoverWithFee(
    hinkal.userKeys,
    record,
    chainId,
    erc20TokenAddress,
    refundTo,
    flatFee,
  );
  const txHash = await executeReceiveVaultRecoverWithFee(call);
  recordTransferRefund(chainId, creatorAddress, erc20TokenAddress, {
    kind: TransferRefundKind.Vault,
    vaultAddress: record.vaultAddress,
    refundTxHash: txHash,
  });
  return txHash;
};

// An API-key address's stuck notes go to refundTo, recorded for the status route.
export const refundStuckUtxos = async (
  hinkal: Hinkal<unknown>,
  creatorAddress: string,
  chainId: number,
  tokenAddress: string,
  refundTo: string,
): Promise<{ txHashes: string[] }> => {
  const token = getERC20Token(tokenAddress, chainId);
  if (!token) throw new HttpError(400, API_ERROR_MESSAGES.TOKEN_NOT_FOUND);
  const withdrawals = await hinkal.withdrawStuckUtxos(token, refundTo);
  const txHashes = withdrawals.map(({ txHash }) => txHash);
  recordTransferRefund(chainId, creatorAddress, tokenAddress, {
    kind: TransferRefundKind.Utxo,
    refundTxHashes: txHashes,
    refundAmount: sumWithdrawals(withdrawals),
  });
  return { txHashes };
};

// The change exact quotes' payouts left goes to refundTo; the payouts it came from record the refund.
export const refundChangeUtxos = async (
  hinkal: Hinkal<unknown>,
  creatorAddress: string,
  chainId: number,
  tokenAddress: string,
  refundTo: string,
): Promise<{ txHashes: string[] }> => {
  const token = getERC20Token(tokenAddress, chainId);
  if (!token) throw new HttpError(400, API_ERROR_MESSAGES.TOKEN_NOT_FOUND);
  const settleTxHashes = await findUnrefundedExcessPayouts(chainId, creatorAddress, tokenAddress);
  const withdrawals = await hinkal.withdrawAllUtxos(token, refundTo, false);
  recordExcessRefund(chainId, settleTxHashes, withdrawals);
  return { txHashes: withdrawals.map(({ txHash }) => txHash) };
};

// Only the requested kind is scanned, so another kind's scan failing cannot block it. Vault funds need one tx per
// vault; notes and bridge bounces recover in one call per token, blocked notes and change separately.
const recoverCreatorToRefundTo = async (
  hinkal: Hinkal<unknown>,
  creatorAddress: string,
  chainId: number,
  tokenAddress: string,
  kind: StuckBalanceKind,
  refundTo: string,
): Promise<RefundToRecoverResult[]> => {
  if (kind === StuckBalanceKind.Vault) {
    const { blockedFunds } = await hinkal.getReceiveVaultAccount();
    return blockedFunds
      .filter(({ token }) => token.chainId === chainId && addressEqual(chainId, token.erc20TokenAddress, tokenAddress))
      .reduce<Promise<RefundToRecoverResult[]>>(async (previous, fund) => {
        const results = await previous;
        const result = await recoverVaultFundWithFee(hinkal, fund, refundTo, creatorAddress)
          .then((txHash): RefundToRecoverResult => ({ txHashes: [txHash] }))
          .catch((error): RefundToRecoverResult => ({ error: getErrorMessage(error) }));
        return [...results, result];
      }, Promise.resolve([]));
  }

  const toResult = (recovery: Promise<RefundToRecoverResult>) =>
    recovery.catch((error): RefundToRecoverResult => ({ error: getErrorMessage(error) }));

  if (kind === StuckBalanceKind.Utxo) {
    const [blocked, change] = await Promise.all([
      getStuckUtxoBalances(hinkal, chainId),
      getChangeUtxoBalances(hinkal, chainId),
    ]);
    // One after the other: both spend from the same account.
    const results: RefundToRecoverResult[] = [];
    if (hasTokenBalance(chainId, blocked, tokenAddress))
      results.push(await toResult(refundStuckUtxos(hinkal, creatorAddress, chainId, tokenAddress, refundTo)));
    if (hasTokenBalance(chainId, change, tokenAddress))
      results.push(await toResult(refundChangeUtxos(hinkal, creatorAddress, chainId, tokenAddress, refundTo)));
    return results;
  }

  if (!hasTokenBalance(chainId, await hinkal.getStuckBridgeBalances([chainId]), tokenAddress)) return [];
  return [
    await toResult(
      recoverStuckBridge({
        hinkal,
        chainId,
        tokenAddress,
        recipientAddress: refundTo,
        attribution: {},
        transferCreatorAddress: creatorAddress,
      }),
    ),
  ];
};

// One token and kind on one chain, from every one of the partner's addresses that refund to refundTo. We send
// every recovery: vault funds through recoverWithFee, so the refundTo wallet sends nothing.
export const recoverRefundToStuckBalance = async (
  refundTo: string,
  keyId: string,
  chainId: number,
  tokenAddress: string,
  kind: StuckBalanceKind,
): Promise<RefundToRecoverResult[]> => {
  const network = getRefundToNetworks(refundTo).find((entry) => receiveVaultChainsForNetwork(entry).includes(chainId));
  if (!network) throw new HttpError(400, API_ERROR_MESSAGES.NO_TRANSFER_ADDRESSES_FOR_REFUND_TO);

  const creatorAddress = partnerCreatorAddress(network, keyId, refundTo);
  return hinkalInitializerService
    .withHinkalForAddress(creatorAddress, chainId, (hinkal) =>
      recoverCreatorToRefundTo(hinkal, creatorAddress, chainId, tokenAddress, kind, refundTo),
    )
    .catch((error): RefundToRecoverResult[] => [{ error: getErrorMessage(error) }]);
};
