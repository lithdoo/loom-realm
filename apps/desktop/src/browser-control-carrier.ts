import type { MessageCarrier } from "@loomrealm/foundation";
import { connectBrowserWebSocket } from "./browser-websocket-carrier.js";

export function connectBrowserControlCarrier(
  endpoint: string,
  signal: AbortSignal,
  NativeWebSocket: typeof WebSocket,
): Promise<MessageCarrier> {
  return connectBrowserWebSocket(endpoint, signal, NativeWebSocket);
}
