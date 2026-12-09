import { NextFunction, Request, Response } from 'express';
import {
  getErrorMessage,
  isNonProductionChain,
  isValidPartnerFeeBps,
  Logger,
  PARTNER_API_KEY_HEADER,
  PARTNER_PUBLISHABLE_KEY_PREFIXES,
  PARTNER_SECRET_KEY_PREFIXES,
  PartnerApiKeyMode,
} from '@hinkal/common';
import { PARTNER_KEY_HEX_PATTERN, PartnerKeyResolution } from '@hinkal/backend-common';
import { PARTNER_KEY_MARKER } from '../constants';
import { getPartnerKeyResolution, isPublishableKey } from '../services/partnerKeyCache';
import { ReferralAttribution } from '../types';

const isWellFormedKey = (apiKey: string) => {
  const prefix = [
    ...Object.values(PARTNER_SECRET_KEY_PREFIXES),
    ...Object.values(PARTNER_PUBLISHABLE_KEY_PREFIXES),
  ].find((keyPrefix) => apiKey.startsWith(keyPrefix));
  if (!prefix) return false;
  return PARTNER_KEY_HEX_PATTERN.test(apiKey.slice(prefix.length));
};

const isOriginAllowed = (req: Request, apiKey: string, resolution: PartnerKeyResolution) => {
  if (!isPublishableKey(apiKey)) return true;
  return resolution.allowedOrigins.includes(req.header('origin') ?? '');
};

const TEST_KEY_CHAIN_FIELDS = ['chainId', 'destinationChainId'];

const requestValues = (req: Request, field: string): unknown[] => {
  const body = req.body as Record<string, unknown> | undefined;
  return [body?.[field], req.query[field]].filter((value) => value !== undefined);
};

const isChainAllowedForKey = (req: Request, resolution: PartnerKeyResolution) => {
  if (resolution.mode !== PartnerApiKeyMode.Test) return true;
  const chainIds = TEST_KEY_CHAIN_FIELDS.flatMap((field) => requestValues(req, field)).map(Number);
  return chainIds.length > 0 && chainIds.every(isNonProductionChain);
};

export const partnerKeyMiddleware = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  const apiKey = req.header(PARTNER_API_KEY_HEADER);
  if (!apiKey?.startsWith(PARTNER_KEY_MARKER)) {
    next();
    return;
  }

  if (!isWellFormedKey(apiKey)) {
    res.status(401).json({ success: false, error: 'Invalid API key' });
    return;
  }

  let resolution: PartnerKeyResolution | null;
  try {
    resolution = await getPartnerKeyResolution(apiKey);
  } catch (error) {
    Logger.error('partner key resolve failed:', getErrorMessage(error));
    res.status(503).json({ success: false, error: 'Partner key service unavailable' });
    return;
  }

  if (!resolution) {
    res.status(401).json({ success: false, error: 'Invalid API key' });
    return;
  }

  if (!isOriginAllowed(req, apiKey, resolution)) {
    res.status(403).json({ success: false, error: 'Origin not allowed for this publishable key' });
    return;
  }

  if (!isChainAllowedForKey(req, resolution)) {
    res.status(403).json({ success: false, error: 'Test API keys can only be used on testnet chains' });
    return;
  }

  res.locals.partnerAttribution = {
    ref: resolution.ref,
    keyId: resolution.keyId,
    partnerFeeBps: isValidPartnerFeeBps(resolution.partnerFeeBps) ? resolution.partnerFeeBps : 0,
    hinkalVariableRateBps: isValidPartnerFeeBps(resolution.hinkalVariableRateBps)
      ? resolution.hinkalVariableRateBps
      : undefined,
  };
  next();
};

// Publishable keys are public and their Origin check can be faked, and a transfer address takes payments on
// mainnets whatever chainId is sent, so only a live secret key may create addresses.
export const requirePartnerKeyMiddleware = (req: Request, res: Response, next: NextFunction): void => {
  const apiKey = req.header(PARTNER_API_KEY_HEADER) ?? '';
  const isLiveSecretKey = apiKey.startsWith(PARTNER_SECRET_KEY_PREFIXES[PartnerApiKeyMode.Live]);
  if (!isLiveSecretKey || !(res.locals.partnerAttribution as ReferralAttribution | undefined)?.keyId) {
    res.status(401).json({ success: false, error: 'A partner secret API key is required' });
    return;
  }
  next();
};

export const getRequestAttribution = (res: Response, bodyRef: string | undefined): ReferralAttribution =>
  (res.locals.partnerAttribution as ReferralAttribution | undefined) ?? { ref: bodyRef };

export const getPartnerFeeBps = (res: Response): bigint =>
  BigInt((res.locals.partnerAttribution as ReferralAttribution | undefined)?.partnerFeeBps ?? 0);

export const getHinkalVariableRate = (res: Response, defaultRate: bigint): bigint => {
  const rate = (res.locals.partnerAttribution as ReferralAttribution | undefined)?.hinkalVariableRateBps;
  return rate === undefined ? defaultRate : BigInt(rate);
};
