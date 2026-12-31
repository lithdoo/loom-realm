// Per-socket limits apply to physical frames queued between flushes only.
// Wire handles logical message fragmentation, ordering and acknowledgments.
export const WEBSOCKET_WINDOW = Object.freeze({ maxMessages: 64, maxBytes: 1_048_576 });
