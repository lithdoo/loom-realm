import {
  assertJsonValue,
  decodeJsonRpcMessage,
  parseJsonText,
  stringifyJson,
  type JsonRpcMessage,
  type JsonValue,
} from "@loomrealm/wire";

export class ProfileError extends TypeError {}

function fail(message: string): never {
  throw new ProfileError(message);
}
function invalidUnicode(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) return true;
  }
  return false;
}

export function stringValue(
  value: unknown,
  name: string,
  empty = false,
): string {
  if (
    typeof value !== "string" ||
    (!empty && value.length === 0) ||
    invalidUnicode(value)
  ) {
    fail(`Invalid ${name}`);
  }
  return value;
}

export function asciiCode(value: unknown, name: string): string {
  const text = stringValue(value, name);
  for (let index = 0; index < text.length; index += 1)
    if (text.charCodeAt(index) > 0x7f) fail(`Invalid ${name}`);
  return text;
}

export function frameFailureCode(value: unknown): string {
  const text = asciiCode(value, "FrameFailure.code");
  if (!/^[A-Za-z][A-Za-z0-9._:-]*$/.test(text)) {
    fail("Invalid FrameFailure.code");
  }
  return text;
}

export function objectValue(
  value: unknown,
  name = "object",
): Record<string, JsonValue> {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    fail(`Expected ${name}`);
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null)
    fail(`Expected plain ${name}`);
  return value as Record<string, JsonValue>;
}

export function member(
  object: Record<string, JsonValue>,
  key: string,
): JsonValue {
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  if (descriptor === undefined || !("value" in descriptor))
    fail(`Missing data member ${key}`);
  return descriptor.value as JsonValue;
}

export function exact(
  object: Record<string, JsonValue>,
  required: readonly string[],
  optional: readonly string[] = [],
): void {
  const allowed = new Set([...required, ...optional]);
  for (const key of required)
    if (!Object.prototype.hasOwnProperty.call(object, key))
      fail(`Missing member ${key}`);
  for (const key of Object.keys(object))
    if (!allowed.has(key)) fail(`Unexpected member ${key}`);
}

function checkUnicode(value: string): void {
  if (invalidUnicode(value)) fail("Invalid Unicode in Runtime Control message");
}

export function businessValue(value: unknown): JsonValue {
  assertJsonValue(value);
  return value;
}

export function encode(value: JsonValue): string {
  return stringifyJson(value, checkUnicode);
}

export function decode(text: unknown): JsonRpcMessage {
  if (typeof text !== "string" || invalidUnicode(text)) fail("Invalid carrier message");
  return decodeJsonRpcMessage(parseJsonText(text, checkUnicode));
}
