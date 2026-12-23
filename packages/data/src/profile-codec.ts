import type { JsonValue } from "@loomrealm/wire";
import { stringifyJson } from "@loomrealm/wire";
import type { DataProtocolFamily, RendererDataMessageV3 } from "./model.js";
import {
  decodeProfileText,
  validateRenderDomains,
  validateRenderEvent,
  validateRenderPatch,
  validateRenderSnapshot,
} from "./render-codec.js";
import { validateViewportState } from "./viewport-codec.js";
import { validatePresentationEvent, validatePresentationInterest } from "./presentation-codec.js";
import {
  protocolFamilyOfType,
  fail,
  object,
  scalarString,
  stringValue,
} from "./validation-common.js";

export { protocolFamilyOfType };

export type DataRole = "subsystem" | "renderer";

function typeOfObject(raw: unknown): string {
  const o = object(raw, "profile", "message");
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(o, "type");
  } catch (cause) {
    fail("profile", `invalid message type member: ${String(cause)}`);
  }
  if (descriptor === undefined || !descriptor.enumerable || !("value" in descriptor)) {
    fail("profile", "type must be an enumerable data property");
  }
  return stringValue(descriptor.value, "profile", "type");
}

function validateByType(raw: unknown): RendererDataMessageV3 {
  const type = typeOfObject(raw);
  if (type === "render.domains") return validateRenderDomains(raw);
  if (type === "render.snapshot") return validateRenderSnapshot(raw);
  if (type === "render.patch") return validateRenderPatch(raw);
  if (type === "render.event") return validateRenderEvent(raw);
  if (type === "viewport.state") return validateViewportState(raw);
  if (type === "presentation.interest") return validatePresentationInterest(raw);
  if (type === "presentation.event") return validatePresentationEvent(raw);
  fail(protocolFamilyOfType(type), "unknown data message type");
}

function scalarVisitor(protocol: DataProtocolFamily) {
  return (value: string): void => {
    scalarString(value, protocol, "string", true);
  };
}

function inboundAllowed(role: DataRole, type: string): boolean {
  return role === "subsystem"
    ? type === "viewport.state" || type === "presentation.event"
    : type.startsWith("render.") || type === "presentation.interest";
}

function outboundAllowed(role: DataRole, type: string): boolean {
  return role === "subsystem"
    ? type.startsWith("render.") || type === "presentation.interest"
    : type === "viewport.state" || type === "presentation.event";
}

export function decodeForRole(raw: string, role: DataRole): RendererDataMessageV3 {
  const message = decodeProfileText(raw, validateByType);
  const t = (message as { type: string }).type;
  if (!inboundAllowed(role, t)) {
    fail(protocolFamilyOfType(t), "message direction invalid for role");
  }
  return message;
}

export function encodeForRole(message: RendererDataMessageV3, role: DataRole): string {
  const validated = validateByType(message);
  const t = (validated as { type: string }).type;
  if (!outboundAllowed(role, t)) {
    fail(protocolFamilyOfType(t), "outbound direction invalid for role");
  }
  return stringifyJson(validated as unknown as JsonValue, scalarVisitor(protocolFamilyOfType(t)));
}
