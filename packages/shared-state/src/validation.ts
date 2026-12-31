import {
  WireValidationError,
  assertJsonValue,
  jsonByteLength,
  utf8ByteLength,
  type JsonObject,
  type JsonValue,
} from "@loomrealm/wire";
import { sharedStateError } from "./failure.js";
import type {
  PreparedSharedStateDefinition,
  SharedStateCondition,
  SharedStateKey,
  SharedStateTransaction,
  SharedStatePut,
} from "./model.js";

export interface JsonValueMetrics {
  readonly encodedBytes: number;
  readonly depth: number;
}

function ownDataValue(object: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  if (descriptor === undefined || !("value" in descriptor)) {
    throw sharedStateError("INVALID_REQUEST", "Expected an own data property", [key]);
  }
  return descriptor.value;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function exactKeys(
  value: unknown,
  keys: readonly string[],
  path: readonly (string | number)[],
): asserts value is Record<string, unknown> {
  if (!isPlainRecord(value)) {
    throw sharedStateError("INVALID_REQUEST", "Expected an object", path);
  }
  const actual = Object.keys(value);
  if (
    actual.length !== keys.length ||
    keys.some((key) => !Object.prototype.hasOwnProperty.call(value, key))
  ) {
    throw sharedStateError("INVALID_REQUEST", "Unexpected object shape", path);
  }
}

export function isUnicodeScalarString(value: unknown): value is string {
  if (typeof value !== "string") return false;
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      index += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function validateIdentityPart(
  value: unknown,
  path: readonly (string | number)[],
): asserts value is string {
  if (!isUnicodeScalarString(value) || value.length === 0) {
    throw sharedStateError("INVALID_REQUEST", "Invalid Shared State identity", path);
  }
  for (const scalar of value) {
    const codePoint = scalar.codePointAt(0)!;
    if (
      scalar === "/" ||
      (codePoint >= 0 && codePoint <= 0x1f) ||
      codePoint === 0x7f
    ) {
      throw sharedStateError("INVALID_REQUEST", "Forbidden Shared State identity character", path);
    }
  }
}

export function validateNamespace(
  value: unknown,
  path: readonly (string | number)[] = ["namespace"],
): string {
  validateIdentityPart(value, path);
  return value;
}

export function validateSharedStateKey(
  value: unknown,
  path: readonly (string | number)[] = [],
): SharedStateKey {
  exactKeys(value, ["namespace", "key"], path);
  const namespace = ownDataValue(value, "namespace");
  const key = ownDataValue(value, "key");
  validateIdentityPart(namespace, [...path, "namespace"]);
  validateIdentityPart(key, [...path, "key"]);
  return Object.freeze({ namespace, key });
}

export function identityToken(key: SharedStateKey): string {
  return `${key.namespace.length}:${key.namespace}${key.key}`;
}

function compareUtf8(left: string, right: string): number {
  const leftBytes = new TextEncoder().encode(left);
  const rightBytes = new TextEncoder().encode(right);
  const length = Math.min(leftBytes.length, rightBytes.length);
  for (let index = 0; index < length; index += 1) {
    const difference = leftBytes[index]! - rightBytes[index]!;
    if (difference !== 0) return difference;
  }
  return leftBytes.length - rightBytes.length;
}

export function compareSharedStateKeys(left: SharedStateKey, right: SharedStateKey): number {
  const namespace = compareUtf8(left.namespace, right.namespace);
  return namespace === 0 ? compareUtf8(left.key, right.key) : namespace;
}

export function jsonValueMetrics(value: unknown): JsonValueMetrics {
  try {
    assertJsonValue(value);
  } catch (error) {
    const path = error instanceof WireValidationError ? error.path : [];
    throw sharedStateError("INVALID_REQUEST", "Expected a JsonValue", path);
  }
  let depth = 0;
  const stack: Array<{ readonly value: JsonValue; readonly depth: number }> = [
    { value, depth: 0 },
  ];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current.value === null || typeof current.value !== "object") continue;
    const containerDepth = current.depth + 1;
    if (containerDepth > depth) depth = containerDepth;
    if (Array.isArray(current.value)) {
      for (const child of current.value) stack.push({ value: child, depth: containerDepth });
    } else {
      for (const child of Object.values(current.value)) {
        stack.push({ value: child, depth: containerDepth });
      }
    }
  }
  return Object.freeze({ encodedBytes: jsonByteLength(value), depth });
}

function targetFor(value: JsonObject | readonly JsonValue[]): JsonObject | JsonValue[] {
  return Array.isArray(value) ? new Array<JsonValue>(value.length) : {};
}

export function snapshotJsonValue(value: JsonValue): JsonValue {
  if (value === null || typeof value !== "object") return value;
  const root = targetFor(value);
  const memo = new WeakMap<object, JsonObject | JsonValue[]>([[value, root]]);
  const stack: Array<{ source: JsonObject | readonly JsonValue[]; target: JsonObject | JsonValue[]; leave: boolean }> = [
    { source: value, target: root, leave: false },
  ];
  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (frame.leave) {
      Object.freeze(frame.target);
      continue;
    }
    stack.push({ ...frame, leave: true });
    const keys = Array.isArray(frame.source)
      ? Array.from({ length: frame.source.length }, (_, index) => String(index))
      : Object.keys(frame.source);
    for (let index = keys.length - 1; index >= 0; index -= 1) {
      const key = keys[index]!;
      const child = ownDataValue(frame.source, key) as JsonValue;
      let detached = child;
      if (child !== null && typeof child === "object") {
        let known = memo.get(child);
        if (known === undefined) {
          known = targetFor(child);
          memo.set(child, known);
          stack.push({ source: child, target: known, leave: false });
        }
        detached = known;
      }
      Object.defineProperty(frame.target, key, {
        value: detached,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return root;
}

export function validateAndSnapshotValue(
  value: unknown,
  path: readonly (string | number)[] = [],
): { readonly value: JsonValue } {
  try {
    assertJsonValue(value);
  } catch (error) {
    const suffix = error instanceof WireValidationError ? error.path : [];
    throw sharedStateError("INVALID_REQUEST", "Expected a JsonValue", [...path, ...suffix]);
  }
  return Object.freeze({ value: snapshotJsonValue(value) });
}

export function validateKeyList(
  raw: unknown,
  path: readonly (string | number)[] = ["keys"],
): readonly SharedStateKey[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw sharedStateError("INVALID_REQUEST", "Expected a non-empty key array", path);
  }
  const seen = new Set<string>();
  const keys = Array.from(raw, (entry, index) => {
    const key = validateSharedStateKey(entry, [...path, index]);
    const token = identityToken(key);
    if (seen.has(token)) {
      throw sharedStateError("INVALID_REQUEST", "Duplicate Shared State key", [...path, index]);
    }
    seen.add(token);
    return key;
  });
  return Object.freeze(keys);
}

export interface ValidatedSharedStateTransaction {
  readonly conditions: readonly SharedStateCondition[];
  readonly writes: readonly SharedStatePut[];
}

export function validateTransaction(raw: unknown): ValidatedSharedStateTransaction {
  exactKeys(raw, ["conditions", "writes"], []);
  const rawConditions = ownDataValue(raw, "conditions");
  const rawWrites = ownDataValue(raw, "writes");
  if (!Array.isArray(rawConditions) || rawConditions.length === 0 || !Array.isArray(rawWrites) || rawWrites.length === 0) {
    throw sharedStateError("INVALID_REQUEST", "Transaction requires conditions and writes");
  }
  const conditionTokens = new Set<string>();
  const conditions = Array.from(rawConditions, (entry, index) => {
    exactKeys(entry, ["key", "version"], ["conditions", index]);
    const key = validateSharedStateKey(ownDataValue(entry, "key"), ["conditions", index, "key"]);
    const version = ownDataValue(entry, "version");
    if (!Number.isSafeInteger(version) || (version as number) < 0) {
      throw sharedStateError("INVALID_REQUEST", "Invalid Record version", ["conditions", index, "version"]);
    }
    const token = identityToken(key);
    if (conditionTokens.has(token)) throw sharedStateError("INVALID_REQUEST", "Duplicate condition", ["conditions", index]);
    conditionTokens.add(token);
    return Object.freeze({ key, version: version as number });
  });
  const writeTokens = new Set<string>();
  const writes = Array.from(rawWrites, (entry, index) => {
    exactKeys(entry, ["type", "key", "value"], ["writes", index]);
    if (ownDataValue(entry, "type") !== "put") {
      throw sharedStateError("INVALID_REQUEST", "Unknown write type", ["writes", index, "type"]);
    }
    const key = validateSharedStateKey(ownDataValue(entry, "key"), ["writes", index, "key"]);
    const token = identityToken(key);
    if (writeTokens.has(token)) throw sharedStateError("INVALID_REQUEST", "Duplicate write", ["writes", index]);
    writeTokens.add(token);
    const detached = validateAndSnapshotValue(ownDataValue(entry, "value"), ["writes", index, "value"]);
    return Object.freeze({ type: "put" as const, key, value: detached.value });
  });
  for (let index = 0; index < writes.length; index += 1) {
    if (!conditionTokens.has(identityToken(writes[index]!.key))) {
      throw sharedStateError("INVALID_REQUEST", "Write has no matching condition", ["writes", index, "key"]);
    }
  }
  return Object.freeze({ conditions: Object.freeze(conditions), writes: Object.freeze(writes) });
}

export function prepareSharedStateDefinition(rawRecords: unknown): PreparedSharedStateDefinition {
  if (!Array.isArray(rawRecords)) throw sharedStateError("INVALID_REQUEST", "Expected State records", ["records"]);
  const seen = new Set<string>();
  const records = Array.from(rawRecords, (entry, index) => {
    exactKeys(entry, ["namespace", "key", "value"], ["records", index]);
    const key = validateSharedStateKey(
      Object.freeze({
        namespace: ownDataValue(entry, "namespace"),
        key: ownDataValue(entry, "key"),
      }),
      ["records", index],
    );
    const token = identityToken(key);
    if (seen.has(token)) throw sharedStateError("INVALID_REQUEST", "Duplicate initial Record", ["records", index]);
    seen.add(token);
    const detached = validateAndSnapshotValue(ownDataValue(entry, "value"), ["records", index, "value"]);
    return Object.freeze({ key, value: detached.value });
  });
  records.sort((left, right) => compareSharedStateKeys(left.key, right.key));
  return Object.freeze({ records: Object.freeze(records) });
}

export function subscriptionRecordPayloadBytes(record: {
  readonly key: SharedStateKey;
  readonly value: JsonValue;
}): number {
  return utf8ByteLength(record.key.namespace) + utf8ByteLength(record.key.key) + jsonByteLength(record.value);
}
