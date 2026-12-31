import { TransportFailure } from "./offline-shell.js";

export type FailureCode = "cancelled" | "timeout" | "network" | "quota" | "permission" |
  "storage" | "invalid-data" | "superseded" | "unavailable" | "presentation" | "session" | "failed";

export class ShellFailure extends Error {
  constructor(readonly code: FailureCode, message: string) { super(message); }
}

export function failureCode(cause: unknown): FailureCode {
  if (cause instanceof ShellFailure) return cause.code;
  if (cause instanceof TransportFailure) return "network";
  if (cause instanceof DOMException) {
    switch (cause.name) {
      case "AbortError": return "cancelled";
      case "TimeoutError": return "timeout";
      case "QuotaExceededError": return "quota";
      case "NotAllowedError": case "SecurityError": return "permission";
      case "NetworkError": return "network";
      case "NotReadableError": case "NotFoundError": case "UnknownError": return "storage";
    }
  }
  if (cause instanceof SyntaxError || cause instanceof TypeError) return "invalid-data";
  return "failed";
}
