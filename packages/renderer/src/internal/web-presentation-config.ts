import { canonicalDatabasePath, contentLogicalSegment } from "@loomrealm/fsdb/names";

export interface WebPresentationResourceRefV1 {
  readonly databasePath: string;
  readonly namespace: string;
  readonly key: string;
}

export interface WebPresentationConfigV1 {
  readonly formatVersion: 1;
  readonly scripts: readonly WebPresentationResourceRefV1[];
  readonly styles: readonly WebPresentationResourceRefV1[];
}

export interface ResolvedBootstrapResource {
  readonly contentVersion: string;
  readonly mime: string;
  readonly browserSource: string;
}

export interface PreparedBootstrapResource extends WebPresentationResourceRefV1, ResolvedBootstrapResource {}

export interface PreparedWebPresentationV1 {
  readonly scripts: readonly PreparedBootstrapResource[];
  readonly styles: readonly PreparedBootstrapResource[];
}

const VERSION = /^sha256:[0-9a-f]{64}$/;

function exactObject(value: unknown, fields: readonly string[], label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object`);
  }
  const record: Record<string, unknown> = {};
  if (Reflect.ownKeys(value).length !== fields.length) throw new TypeError(`${label} has an invalid shape`);
  for (const key of fields) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable || !("value" in descriptor)) throw new TypeError(`${label} has an invalid shape`);
    record[key] = descriptor.value;
  }
  return record;
}

function segment(value: unknown, label: string, hierarchy: boolean): string {
  if (typeof value !== "string" || value.length === 0 || value.startsWith("/") || value.endsWith("/") || (!hierarchy && value.includes("/"))) {
    throw new TypeError(`Invalid ${label}`);
  }
  try {
    return value.split("/").map((part) => contentLogicalSegment(part)).join("/");
  } catch {
    throw new TypeError(`Invalid ${label}`);
  }
}

function refs(value: unknown, label: string): readonly WebPresentationResourceRefV1[] {
  if (!Array.isArray(value)) throw new TypeError(`${label} must be an array`);
  const seen = new Set<string>();
  const prepared: WebPresentationResourceRefV1[] = [];
  if (Reflect.ownKeys(value).length !== value.length + 1) throw new TypeError(`${label} must be a dense array`);
  for (let index = 0; index < value.length; index++) {
    const entry = Object.getOwnPropertyDescriptor(value, index);
    if (!entry?.enumerable || !("value" in entry)) throw new TypeError(`${label} requires data properties`);
    const record = exactObject(entry.value, ["databasePath", "namespace", "key"], `${label}[${index}]`);
    if (typeof record.databasePath !== "string") throw new TypeError(`Invalid ${label} databasePath`);
    let databasePath: string;
    try { databasePath = canonicalDatabasePath(record.databasePath); }
    catch { throw new TypeError(`Invalid ${label} databasePath`); }
    const namespace = segment(record.namespace, `${label} namespace`, false);
    const key = segment(record.key, `${label} key`, true);
    const identity = JSON.stringify([databasePath, namespace, key]);
    if (seen.has(identity)) throw new TypeError(`Duplicate ${label} resource`);
    seen.add(identity);
    prepared.push(Object.freeze({ databasePath, namespace, key }));
  }
  return Object.freeze(prepared);
}

export function validateWebPresentationConfigV1(candidate: unknown): WebPresentationConfigV1 {
  const value = exactObject(candidate, ["formatVersion", "scripts", "styles"], "Web Presentation Config");
  if (value.formatVersion !== 1) throw new TypeError("Unsupported Web Presentation Config formatVersion");
  return Object.freeze({
    formatVersion: 1,
    scripts: refs(value.scripts, "scripts"),
    styles: refs(value.styles, "styles"),
  });
}

function mimeEssence(value: string): string {
  const parts = value.split(";");
  const essence = parts.shift()?.trim().toLowerCase();
  if (essence === undefined || !/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(essence)) {
    throw new TypeError("Invalid bootstrap resource MIME");
  }
  const token = "[a-zA-Z0-9!#$%&'*+.^_`|~-]+";
  const parameter = new RegExp(`^\\s*${token}\\s*=\\s*(?:${token}|\"(?:[^\"\\\\\\r\\n]|\\\\.)*\")\\s*$`);
  if (parts.some((part) => !parameter.test(part))) throw new TypeError("Invalid bootstrap resource MIME");
  return essence;
}

export async function prepareWebPresentationV1(
  candidate: unknown,
  resolve: (ref: WebPresentationResourceRefV1) => Promise<ResolvedBootstrapResource>,
): Promise<PreparedWebPresentationV1> {
  const config = validateWebPresentationConfigV1(candidate);
  if (typeof resolve !== "function") throw new TypeError("Invalid bootstrap resource resolver");
  const prepare = async (
    ref: WebPresentationResourceRefV1,
    expectedMime: "text/javascript" | "text/css",
  ): Promise<PreparedBootstrapResource> => {
    const resolved = await resolve(ref);
    if (
      resolved === null || typeof resolved !== "object" ||
      typeof resolved.contentVersion !== "string" || !VERSION.test(resolved.contentVersion) ||
      typeof resolved.mime !== "string" || mimeEssence(resolved.mime) !== expectedMime ||
      typeof resolved.browserSource !== "string" || resolved.browserSource.length === 0
    ) throw new TypeError("Invalid prepared bootstrap resource");
    return Object.freeze({
      databasePath: ref.databasePath,
      namespace: ref.namespace,
      key: ref.key,
      contentVersion: resolved.contentVersion,
      mime: resolved.mime,
      browserSource: resolved.browserSource,
    });
  };
  // Share one bounded pool between styles and scripts. Drain outstanding
  // resolvers on failure so host cleanup also sees their object URLs.
  const styles: PreparedBootstrapResource[] = [], scripts: PreparedBootstrapResource[] = [];
  const total = config.styles.length + config.scripts.length;
  let next = 0;
  let failure: { cause: unknown } | undefined;
  async function run() {
    while (!failure && next < total) {
      const index = next++;
      try {
        if (index < config.styles.length) styles[index] = await prepare(config.styles[index], "text/css");
        else {
          const script = index - config.styles.length;
          scripts[script] = await prepare(config.scripts[script], "text/javascript");
        }
      } catch (cause) { failure ??= { cause }; }
    }
  }
  await Promise.all(Array.from({ length: Math.min(total, 8) }, run));
  if (failure) throw failure.cause;
  return Object.freeze({ styles: Object.freeze(styles), scripts: Object.freeze(scripts) });
}
