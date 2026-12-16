// Bounded 250ms/500ms/1000ms reconnect backoff (3 attempts) after an unexpected remote SSE stream drop.
export const SUBSCRIPTION_RELISTEN_BASE_DELAY_MS = 250;
// Require a subscription to stay open at least one max-backoff window (1s) before resetting retry budget.
export const SUBSCRIPTION_STABLE_OPEN_MS = 1_000;
