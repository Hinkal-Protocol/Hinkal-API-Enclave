import { createHash, createHmac, timingSafeEqual } from 'crypto';
import mongoose from 'mongoose';
import { ENCLAVE_API_HMAC_SEED } from '../constants';

const INTEGRITY_FIELD = 'enclaveHmac';
const INTEGRITY_ALGORITHM = 'HMAC_SHA256';

/** Fields stored by MongoDB/Mongoose but not part of the signed payload. */
const UNSIGNED_FIELDS = new Set(['_id', '__v', INTEGRITY_FIELD]);

if (!/^[0-9a-f]{64}$/i.test(ENCLAVE_API_HMAC_SEED)) throw new Error('ENCLAVE_API_HMAC_SEED must be 64 hex characters');
const HMAC_SEED = Buffer.from(ENCLAVE_API_HMAC_SEED, 'utf8');

const HMAC_KEY = createHash('sha256')
  .update(Buffer.concat([Buffer.from('enclave-db-hmac-v1:'), HMAC_SEED]))
  .digest();

const canonicalPayload = (doc: Record<string, unknown>): string => {
  const filtered = Object.entries(doc)
    .filter(([k, v]) => !UNSIGNED_FIELDS.has(k) && v !== null && v !== undefined)
    .reduce<Record<string, unknown>>((acc, [k, v]) => ({ ...acc, [k]: v }), {});

  const seen = new WeakSet();
  return JSON.stringify(filtered, (_key, value: unknown) => {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      if (seen.has(value)) return value;
      seen.add(value);
      return Object.keys(value as Record<string, unknown>)
        .sort()
        .reduce<Record<string, unknown>>((acc, k) => ({ ...acc, [k]: (value as Record<string, unknown>)[k] }), {});
    }
    return value;
  });
};

const computeSignature = async (doc: Record<string, unknown>): Promise<string> => {
  return createHmac('sha256', HMAC_KEY).update(canonicalPayload(doc)).digest('base64');
};

export const sealDocument = async (doc: Record<string, unknown>): Promise<Record<string, unknown>> => {
  const signature = await computeSignature(doc);
  return { ...doc, [INTEGRITY_FIELD]: { algorithm: INTEGRITY_ALGORITHM, signature } };
};

const verifyDocument = async (doc: Record<string, unknown>, label: string): Promise<void> => {
  const integrity = doc[INTEGRITY_FIELD] as Record<string, unknown> | undefined;
  if (!integrity || typeof integrity !== 'object') {
    throw new Error(`${label} integrity metadata missing`);
  }
  const { algorithm, signature } = integrity;
  if (algorithm !== INTEGRITY_ALGORITHM || typeof signature !== 'string' || !signature) {
    throw new Error(`${label} integrity metadata invalid`);
  }
  const expected = await computeSignature(doc);
  if (!timingSafeEqual(Buffer.from(signature, 'base64'), Buffer.from(expected, 'base64'))) {
    throw new Error(`${label} integrity check failed`);
  }
};

export const stripInternalFields = (doc: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(doc).filter(([k]) => !UNSIGNED_FIELDS.has(k)));

export const toRecord = (doc: unknown): Record<string, unknown> | null | undefined => {
  if (doc == null) return doc as null | undefined;
  return doc as Record<string, unknown>;
};

// MongoDB can match `query` on a duplicate field that the driver then drops, returning someone else's record.
// Checking the seal with the queried values in place rejects it.
export const verifyRawDoc = async (
  doc: Record<string, unknown> | null | undefined,
  label: string,
  query: Record<string, unknown>,
): Promise<Record<string, unknown> | null> => {
  if (!doc) return null;
  const requested = { ...doc, ...query };
  await verifyDocument(requested, label);
  return requested;
};

export const publicDoc = async (
  doc: Record<string, unknown> | null | undefined,
  label: string,
  query: Record<string, unknown>,
): Promise<Record<string, unknown> | null> => {
  const verified = await verifyRawDoc(doc, label, query);
  if (!verified) return null;
  return stripInternalFields(verified);
};

export const replaceSignedDoc = async (
  collection: mongoose.Collection,
  existingDoc: unknown,
  updates: Record<string, unknown>,
  additionalFilter: Record<string, unknown> = {},
): Promise<Record<string, unknown> | null> => {
  const doc = toRecord(existingDoc);
  if (!doc?._id) throw new Error('Document missing _id');
  const replacement = { ...stripInternalFields(doc), ...updates };
  const sealed = await sealDocument(replacement);
  const result = await collection.replaceOne({ _id: doc._id, ...additionalFilter }, { _id: doc._id, ...sealed });
  if (result.matchedCount === 0) return null;
  return sealed;
};
