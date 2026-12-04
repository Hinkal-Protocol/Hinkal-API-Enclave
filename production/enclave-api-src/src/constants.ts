import {
  API_CONFIG,
  ReceiveVaultNetwork,
  ReceiveVaultRecoverWithFeeCall,
  requireEnv,
  ScheduledTransactionStatus,
} from '@hinkal/common';
import type { CryptoMode } from './types';

export const PORT = requireEnv('PORT');
export const MONGODB_URL = requireEnv('MONGODB_URL');
export const ENCLAVE_API_HMAC_SEED = requireEnv('ENCLAVE_API_HMAC_SEED');
// Derives API-key addresses' creator keypairs: never rotate it, or those keypairs can't be re-derived.
export const API_KEY_ACCOUNT_SEED = requireEnv('API_KEY_ACCOUNT_SEED');
export const HENCLAVE_HMAC_SEED = requireEnv('ENCLAVE_HMAC_SEED');
export const PARTNER_INTERNAL_KEY = requireEnv('PARTNER_INTERNAL_KEY');

export const HEADER_ENCLAVE_SIGNATURE = 'x-hinkal-response-signature';

export const MONGO_DUPLICATE_KEY_ERROR = 11000;

export const DEPLOYMENT_MODE = requireEnv('DEPLOYMENT_MODE');

export const OWN_DEPLOYMENT_MATCH = { $or: [{ deploymentMode: DEPLOYMENT_MODE }, { deploymentMode: null }] };

const CRYPTO_MODE_BY_DEPLOYMENT: Record<string, CryptoMode> = {
  development: 'local',
  staging: 'kms',
  production: 'kms',
};

export const CRYPTO_MODE: CryptoMode = CRYPTO_MODE_BY_DEPLOYMENT[DEPLOYMENT_MODE ?? ''] ?? 'local';

export const isLocalCryptoMode = CRYPTO_MODE === 'local';

const requireEnvWhenKms = (name: string): string => {
  if (isLocalCryptoMode) return '';
  return requireEnv(name);
};

const parseLocalPrivateKeyPem = (value: string): string => {
  const trimmed = value.trim();
  if (trimmed.startsWith('-----BEGIN')) {
    return trimmed.replace(/\\n/g, '\n');
  }
  return Buffer.from(trimmed, 'base64').toString('utf8').trim();
};

export const LOCAL_RSA_PRIVATE_KEY_PEM = isLocalCryptoMode
  ? parseLocalPrivateKeyPem(requireEnv('LOCAL_RSA_PRIVATE_KEY_PEM'))
  : '';

export const GCP_PROJECT_ID = requireEnvWhenKms('GCP_PROJECT_ID');
export const GCP_REGION = requireEnvWhenKms('GCP_REGION');
export const KMS_KEY_RING_ID = requireEnvWhenKms('KMS_KEY_RING');
export const KMS_KEY_ID = requireEnvWhenKms('KMS_KEY_NAME');
export const KMS_KEY_VERSION = process.env.KMS_KEY_VERSION ?? '1';
export const WIF_AUDIENCE = requireEnvWhenKms('WIF_AUDIENCE');
export const ENCLAVE_UTXO_PRIVATE_KEY = requireEnvWhenKms('ENCLAVE_UTXO_PRIVATE_KEY');
export const DATA_SERVER_SERVICE_KEY = process.env.DATA_SERVER_SERVICE_KEY ?? '';
export const TRANSFER_SETTLE_COMMUNICATION_KEY = requireEnv('TRANSFER_SETTLE_COMMUNICATION_KEY');
export const RELAYER_COMMUNICATION_KEY = requireEnv('RELAYER_COMMUNICATION_KEY');
export const RECOVER_WITH_FEE_ROUTES: Record<ReceiveVaultRecoverWithFeeCall['network'], string> = {
  [ReceiveVaultNetwork.Evm]: API_CONFIG.ROUTES.executeReceiveVaultRecoverWithFeeEvm,
  [ReceiveVaultNetwork.Tron]: API_CONFIG.ROUTES.executeReceiveVaultRecoverWithFeeTron,
  [ReceiveVaultNetwork.Solana]: API_CONFIG.ROUTES.executeReceiveVaultRecoverWithFeeSolana,
};
export const TRANSFER_SETTLE_MAX_AGE_MS = 60 * 1000;
export const UTXO_SERVER_HOST = process.env.UTXO_SERVER_HOST ?? '127.0.0.1';
export const UTXO_SERVER_PORT = Number(process.env.UTXO_SERVER_PORT ?? 7000);
export const UTXO_SYNC_TIMEOUT_MS = 5 * 60 * 1000;
// The keeper saw funds in an API-key address this recently: it is checked for anything to refund.
export const VAULT_REFUND_LISTEN_MS = 60 * 60 * 1000;
export const LIFI_STATUS_URL = 'https://li.quest/v1/status';
export const VAULT_REFUND_SWEEP_INTERVAL_MS = 5 * 60 * 1000;
export const FAILED_PAYOUT_STATUSES = new Set<ScheduledTransactionStatus>([
  ScheduledTransactionStatus.FAILED,
  ScheduledTransactionStatus.DEPOSIT_FAILED,
]);
export const FINISHED_PAYOUT_STATUSES = new Set<ScheduledTransactionStatus>([
  ScheduledTransactionStatus.COMPLETED,
  ...FAILED_PAYOUT_STATUSES,
]);

export const PARTNER_KEY_MARKER = 'hk_';
export const PARTNER_KEY_CACHE_TTL_MS = 60 * 1000;
export const PARTNER_KEY_CACHE_MAX_ENTRIES = 5000;
export const TRANSFER_ADDRESS_STATUS_LIMITER = {
  windowMs: 60 * 1000,
  limit: 30,
  message: { success: false, error: 'Too many status requests, try again later' },
  standardHeaders: true,
  legacyHeaders: false,
};
export const DATA_SERVER_INTERNAL_TIMEOUT_MS = 5000;
export const DATA_SERVER_REFERRAL_TX_TIMEOUT_MS = 4 * 60 * 1000;
export const SCHEDULE_ID_PATTERN = /^[0-9a-f]{24}$/;
