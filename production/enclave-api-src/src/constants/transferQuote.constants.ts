import { LifiTimingStrategies } from '@hinkal/common';

// Keeper poll (up to 60s when a payment lands just after one), settle and payout on the origin chain, before any bridge time.
export const TRANSFER_QUOTE_SETTLE_SECONDS = 75;
// Typical bridge delivery when the provider gives no estimate, as reverse (receive-exact) pricing never does.
export const TRANSFER_QUOTE_LIFI_BRIDGE_SECONDS = 30;
export const TRANSFER_QUOTE_NEAR_BRIDGE_SECONDS = 60;

// LI.FI waits 1.5s for providers by default; a quote and its payout both wait less, so they choose from the same providers.
export const TRANSFER_QUOTE_LIFI_TIMING: LifiTimingStrategies = {
  routeTimingStrategies: 'minWaitTime-200-2-100',
  swapStepTimingStrategies: 'minWaitTime-200-2-100',
};

// Pinned to the tools of a route already chosen, so the first answer is the one to take.
export const TRANSFER_QUOTE_LIFI_PINNED_TIMING: LifiTimingStrategies = {
  routeTimingStrategies: 'minWaitTime-0-1-0',
  swapStepTimingStrategies: 'minWaitTime-0-1-0',
};

export const TRANSFER_QUOTE_DEFAULT_TTL_SECONDS = 30 * 60;
export const TRANSFER_QUOTE_MIN_TTL_SECONDS = 5 * 60;
export const TRANSFER_QUOTE_MAX_TTL_SECONDS = 30 * 60;
