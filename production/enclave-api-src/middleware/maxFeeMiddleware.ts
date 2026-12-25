import { AsyncLocalStorage } from 'node:async_hooks';
import { NextFunction, Request, Response } from 'express';
import { API_ERROR_MESSAGES, HttpError } from '@hinkal/common';
import { isPositiveAmount } from '../utils/transactionHelpers';

const maxFeeStorage = new AsyncLocalStorage<bigint>();

export const getRequestMaxFee = (): bigint | undefined => maxFeeStorage.getStore();

export const maxFeeMiddleware = (req: Request, _res: Response, next: NextFunction) => {
  const maxFee: unknown = req.body?.maxFee;
  if (maxFee === undefined || maxFee === null) {
    next();
    return;
  }
  if (!isPositiveAmount(maxFee)) {
    next(new HttpError(400, `${API_ERROR_MESSAGES.INVALID_REQUEST_PARAMETER}: maxFee must be a positive integer`));
    return;
  }
  maxFeeStorage.run(BigInt(maxFee as string), next);
};
