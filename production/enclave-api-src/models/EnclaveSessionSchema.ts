import { caseInsensitiveEqual, EnclaveSessionAuthMode } from '@hinkal/common';
import { isAddress } from 'ethers';
import mongoose, { Schema } from 'mongoose';
import { MONGO_DUPLICATE_KEY_ERROR } from '../constants';
import { replaceSignedDoc, sealDocument, toRecord, verifyRawDoc } from '../utils/documentSigning';
import { EnclaveHmacSchema } from './EnclaveHmacSchema';

const ENCLAVE_SESSION_EXPIRATION_MS = 24 * 60 * 60 * 1000;
const ENCLAVE_SESSION_INTEGRITY_LABEL = 'enclave-session';
const CASE_INSENSITIVE_COLLATION = { locale: 'en', strength: 2 };
// Kept at the Mongo maxPoolSize so one revoke never queues more writes than there are connections.
const REVOKE_BATCH_SIZE = 20;

const EnclaveSessionSchema = new Schema({
  sessionId: { type: String, required: true, unique: true },
  expiresAt: { type: Date, required: true },
  authMode: {
    type: String,
    enum: Object.values(EnclaveSessionAuthMode),
    default: EnclaveSessionAuthMode.Normal,
  },
  address: { type: String, required: true },
  clientPublicKey: { type: String, required: true },
  enclaveHmac: { type: EnclaveHmacSchema, required: true },
});

EnclaveSessionSchema.index({ address: 1 });
EnclaveSessionSchema.index({ address: 1 }, { collation: CASE_INSENSITIVE_COLLATION, name: 'address_ci' });

const EnclaveSessionModel = mongoose.model('EnclaveSession', EnclaveSessionSchema);

export enum EnclaveSessionValidationResult {
  VALID = 'VALID',
  EXPIRED = 'EXPIRED',
  CONFLICT = 'CONFLICT',
  ERROR = 'ERROR',
}

export type EnclaveSession = {
  sessionId: string;
  expiresAt: Date;
  authMode: EnclaveSessionAuthMode;
  address: string;
  clientPublicKey: string;
};

type OpenEnclaveSessionParams = Pick<EnclaveSession, 'sessionId' | 'address' | 'authMode' | 'clientPublicKey'> & {
  expiresAt?: Date;
};

export const isEnclaveSessionActive = (session: EnclaveSession): boolean => session.expiresAt > new Date();

export const getEnclaveSession = async (sessionId: string): Promise<EnclaveSession | null> => {
  const raw = await EnclaveSessionModel.findOne({ sessionId }).lean();
  const verified = await verifyRawDoc(toRecord(raw), ENCLAVE_SESSION_INTEGRITY_LABEL, { sessionId });
  return verified as EnclaveSession | null;
};

const sessionValidationResult = (session: EnclaveSession): EnclaveSessionValidationResult =>
  isEnclaveSessionActive(session) ? EnclaveSessionValidationResult.VALID : EnclaveSessionValidationResult.EXPIRED;

const isSameSession = (session: EnclaveSession, params: OpenEnclaveSessionParams): boolean =>
  session.address === params.address &&
  session.authMode === params.authMode &&
  caseInsensitiveEqual(session.clientPublicKey, params.clientPublicKey);

export const openEnclaveSession = async (params: OpenEnclaveSessionParams): Promise<EnclaveSessionValidationResult> => {
  const now = new Date();
  const existing = await getEnclaveSession(params.sessionId);

  if (existing) {
    if (!isEnclaveSessionActive(existing)) {
      return EnclaveSessionValidationResult.EXPIRED;
    }

    return isSameSession(existing, params)
      ? EnclaveSessionValidationResult.VALID
      : EnclaveSessionValidationResult.CONFLICT;
  }

  const expiresAt =
    params.expiresAt && params.expiresAt > now
      ? params.expiresAt
      : new Date(now.getTime() + ENCLAVE_SESSION_EXPIRATION_MS);

  try {
    const sealed = await sealDocument({
      sessionId: params.sessionId,
      expiresAt,
      authMode: params.authMode,
      address: params.address,
      clientPublicKey: params.clientPublicKey,
    });
    await EnclaveSessionModel.create(sealed);
    return EnclaveSessionValidationResult.VALID;
  } catch (err: unknown) {
    if ((err as { code?: number })?.code !== MONGO_DUPLICATE_KEY_ERROR) {
      return EnclaveSessionValidationResult.ERROR;
    }

    const raced = await getEnclaveSession(params.sessionId);
    if (!raced) {
      return EnclaveSessionValidationResult.ERROR;
    }

    if (!isSameSession(raced, params)) {
      return EnclaveSessionValidationResult.CONFLICT;
    }

    return sessionValidationResult(raced);
  }
};

const revokeEnclaveSession = async (raw: unknown, address: string, revokedAt: Date): Promise<boolean> => {
  const verified = await verifyRawDoc(toRecord(raw), ENCLAVE_SESSION_INTEGRITY_LABEL, {}).catch(() => null);
  if (!verified || !caseInsensitiveEqual(verified.address as string, address)) {
    return false;
  }

  const replaced = await replaceSignedDoc(EnclaveSessionModel.collection, verified, { expiresAt: revokedAt });
  return replaced !== null;
};

export const revokeEnclaveSessions = async (address: string): Promise<number> => {
  const now = new Date();
  const query = EnclaveSessionModel.find({ address, expiresAt: mongoose.trusted({ $gt: now }) });
  // EVM signatures verify case-insensitively, so a session may store an EVM address in any casing.
  const activeSessions = await (isAddress(address) ? query.collation(CASE_INSENSITIVE_COLLATION) : query).lean();

  let revokedCount = 0;
  let failedCount = 0;
  for (let i = 0; i < activeSessions.length; i += REVOKE_BATCH_SIZE) {
    const batch = activeSessions.slice(i, i + REVOKE_BATCH_SIZE);
    // Batches run one after another, and allSettled lets every write finish before any failure is reported.
    // eslint-disable-next-line no-await-in-loop
    const results = await Promise.allSettled(batch.map((raw) => revokeEnclaveSession(raw, address, now)));
    revokedCount += results.filter((result) => result.status === 'fulfilled' && result.value).length;
    failedCount += results.filter((result) => result.status === 'rejected').length;
  }

  if (failedCount > 0) {
    throw new Error(`Revoked ${revokedCount} sessions, ${failedCount} failed; send a new revoke request to retry`);
  }

  return revokedCount;
};
