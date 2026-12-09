// Keeper poll (every 60s, so 30s on average), settle and payout on the origin chain, before any bridge time.
export const TRANSFER_QUOTE_SETTLE_SECONDS = 45;
// Typical bridge delivery when the provider gives no estimate, as reverse (receive-exact) pricing never does.
export const TRANSFER_QUOTE_LIFI_BRIDGE_SECONDS = 30;
export const TRANSFER_QUOTE_NEAR_BRIDGE_SECONDS = 60;

export const TRANSFER_QUOTE_DEFAULT_TTL_SECONDS = 30 * 60;
export const TRANSFER_QUOTE_MIN_TTL_SECONDS = 5 * 60;
export const TRANSFER_QUOTE_MAX_TTL_SECONDS = 30 * 60;
