import { buildEnclaveRevokeMessage } from '@hinkal/common';
import { NextFunction, Request, Response } from 'express';
import { getSignedRequestFields, isTimestampWithinFreshnessWindow } from '../utils/requestBinding';
import {
  consumeRequestNonceOrRespond,
  parseRevokeSessionsRequest,
  resolveSignerAddress,
} from './signatureMiddlewareUtils';

export const revokeSessionsMiddleware = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = parseRevokeSessionsRequest(getSignedRequestFields(req));
    if (parsed.ok === false) {
      res.status(400).json({ error: parsed.error });
      return;
    }

    const { signature, address, nonce, timestamp } = parsed.value;

    if (!isTimestampWithinFreshnessWindow(timestamp)) {
      res.status(401).json({ error: 'Request timestamp expired' });
      return;
    }

    const signerAddress = await resolveSignerAddress(buildEnclaveRevokeMessage(nonce, timestamp), signature, address);
    if (!signerAddress) {
      res.status(401).json({ error: 'Invalid signature' });
      return;
    }

    if (!(await consumeRequestNonceOrRespond(req, res))) return;

    res.locals.address = signerAddress;
    next();
  } catch {
    res.status(401).json({ error: 'Signature verification failed' });
  }
};
