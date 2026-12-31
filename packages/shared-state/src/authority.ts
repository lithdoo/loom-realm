import type { JsonValue } from "@loomrealm/wire";
import { sharedStateError } from "./failure.js";
import type {
  PreparedSharedStateDefinition,
  SharedStateClient,
  SharedStateCommit,
  SharedStateIndexRecord,
  SharedStateIndexSnapshot,
  SharedStateInitialRecord,
  SharedStateInitialSnapshot,
  SharedStateKey,
  SharedStatePhysicalBinding,
  SharedStateRecord,
  SharedStateSnapshot,
  SharedStateSubscription,
  SharedStateSubscriptionEvent,
  SharedStateTransaction,
} from "./model.js";
import {
  compareSharedStateKeys,
  identityToken,
  prepareSharedStateDefinition,
  validateKeyList,
  validateNamespace,
  validateTransaction,
} from "./validation.js";
import { SharedStateSubscriptionDelivery } from "./subscription-delivery.js";

interface StoredRecord {
  readonly key: SharedStateKey;
  readonly initialValue: JsonValue;
  readonly currentValue: JsonValue;
  readonly version: number;
}

export interface SharedStateAuthorityFatalFact {
  readonly code: "SHARED_STATE_AUTHORITY_FATAL";
  readonly cause?: unknown;
}

export interface SharedStateAuthorityOptions {
  readonly onFatal?: (fact: SharedStateAuthorityFatalFact) => void;
}

interface AuthorityTestingSeed {
  readonly revision?: number;
  readonly versions?: ReadonlyMap<string, number>;
}

function frozenKey(key: SharedStateKey): SharedStateKey {
  return Object.freeze({ namespace: key.namespace, key: key.key });
}

function recordSnapshot(record: StoredRecord | undefined, key: SharedStateKey): SharedStateRecord {
  return Object.freeze({
    key: frozenKey(key),
    value: record?.currentValue ?? null,
    version: record?.version ?? 0,
  });
}

function initialSnapshot(record: StoredRecord | undefined, key: SharedStateKey): SharedStateInitialRecord {
  return Object.freeze({ key: frozenKey(key), value: record?.initialValue ?? null });
}

function indexSnapshot(record: StoredRecord): SharedStateIndexRecord {
  return Object.freeze({ key: frozenKey(record.key), version: record.version });
}

class AuthoritySubscription extends SharedStateSubscriptionDelivery {
  constructor(
    readonly tokens: ReadonlySet<string>,
    baseline: SharedStateSnapshot,
    listener: (event: SharedStateSubscriptionEvent) => void,
    onClose: () => void,
  ) {
    super(listener, onClose);
    this.enqueue(Object.freeze({ type: "baseline", snapshot: baseline }));
  }
}

export class SharedStateAuthority implements SharedStateClient {
  private readonly records = new Map<string, StoredRecord>();
  private readonly subscriptions = new Set<AuthoritySubscription>();
  private readonly onFatal?: (fact: SharedStateAuthorityFatalFact) => void;
  private revisionValue = 0;
  private terminalValue = false;
  private readyValue = false;
  private settleTerminated!: () => void;
  readonly terminated: Promise<void>;

  constructor(
    prepared: PreparedSharedStateDefinition,
    options: SharedStateAuthorityOptions = {},
    testingSeed: AuthorityTestingSeed = {},
  ) {
    this.terminated = new Promise<void>((resolve) => { this.settleTerminated = resolve; });
    if (options.onFatal !== undefined && typeof options.onFatal !== "function") {
      throw new TypeError("Invalid Shared State fatal sink");
    }
    const trusted = prepareSharedStateDefinition(
      prepared?.records?.map((record) => ({
        namespace: record?.key?.namespace,
        key: record?.key?.key,
        value: record?.value,
      })),
    );
    for (const initial of trusted.records) {
      const token = identityToken(initial.key);
      const seededVersion = testingSeed.versions?.get(token) ?? 0;
      if (!Number.isSafeInteger(seededVersion) || seededVersion < 0) {
        throw new TypeError("Invalid testing Record version seed");
      }
      this.records.set(token, {
        key: initial.key,
        initialValue: initial.value,
        currentValue: initial.value,
        version: seededVersion,
      });
    }
    const seededRevision = testingSeed.revision ?? 0;
    if (!Number.isSafeInteger(seededRevision) || seededRevision < 0) {
      throw new TypeError("Invalid testing revision seed");
    }
    this.revisionValue = seededRevision;
    this.onFatal = options.onFatal;
    this.readyValue = true;
  }

  get revision(): number {
    return this.revisionValue;
  }

  get ready(): boolean {
    return this.readyValue && !this.terminalValue;
  }

  get terminal(): boolean {
    return this.terminalValue;
  }

  async read(
    rawKeys: readonly SharedStateKey[],
    options?: { readonly signal?: AbortSignal },
  ): Promise<SharedStateSnapshot> {
    this.assertLive();
    this.assertSignal(options?.signal);
    const keys = validateKeyList(rawKeys);
    const records = keys
      .map((key) => recordSnapshot(this.records.get(identityToken(key)), key))
      .sort((left, right) => compareSharedStateKeys(left.key, right.key));
    return Object.freeze({ revision: this.revisionValue, records: Object.freeze(records) });
  }

  async readInitial(
    rawKeys: readonly SharedStateKey[],
    options?: { readonly signal?: AbortSignal },
  ): Promise<SharedStateInitialSnapshot> {
    this.assertLive();
    this.assertSignal(options?.signal);
    const keys = validateKeyList(rawKeys);
    const records = keys
      .map((key) => initialSnapshot(this.records.get(identityToken(key)), key))
      .sort((left, right) => compareSharedStateKeys(left.key, right.key));
    return Object.freeze({ records: Object.freeze(records) });
  }

  async list(options?: {
    readonly namespace?: string;
    readonly signal?: AbortSignal;
  }): Promise<SharedStateIndexSnapshot> {
    this.assertLive();
    this.assertSignal(options?.signal);
    const namespace = options?.namespace === undefined
      ? undefined
      : validateNamespace(options.namespace, ["namespace"]);
    const revision = this.revisionValue;
    const records: SharedStateIndexRecord[] = [];
    for await (const page of this.snapshotPages(namespace, options?.signal)) {
      for (const record of page) records.push(indexSnapshot(record));
    }
    return Object.freeze({ revision, records: Object.freeze(records) });
  }

  async scan(options?: {
    readonly namespace?: string;
    readonly signal?: AbortSignal;
  }): Promise<SharedStateSnapshot> {
    this.assertLive();
    this.assertSignal(options?.signal);
    const namespace = options?.namespace === undefined
      ? undefined
      : validateNamespace(options.namespace, ["namespace"]);
    const revision = this.revisionValue;
    const records: SharedStateRecord[] = [];
    for await (const page of this.snapshotPages(namespace, options?.signal)) {
      for (const record of page) records.push(recordSnapshot(record, record.key));
    }
    return Object.freeze({ revision, records: Object.freeze(records) });
  }

  private async *snapshotPages(namespace?: string, signal?: AbortSignal) {
    // Capture immutable row references before the first yield. Commits replace
    // rows, so no page can see a newer version, insertion, or namespace.
    const snapshot: StoredRecord[] = [];
    for (const record of this.records.values()) {
      if (namespace === undefined || record.key.namespace === namespace) snapshot.push(record);
    }
    snapshot.sort((a, b) => compareSharedStateKeys(a.key, b.key));
    const pageSize = 256;
    for (let offset = 0; offset < snapshot.length; offset += pageSize) {
      this.assertSignal(signal);
      yield snapshot.slice(offset, offset + pageSize);
    }
    this.assertSignal(signal);
  }

  async commit(raw: SharedStateTransaction): Promise<SharedStateCommit> {
    this.assertLive();
    const transaction = validateTransaction(raw);
    for (const condition of transaction.conditions) {
      const version = this.records.get(identityToken(condition.key))?.version ?? 0;
      if (version !== condition.version) {
        throw sharedStateError("CONFLICT", "Shared State condition is stale");
      }
    }
    if (this.revisionValue === Number.MAX_SAFE_INTEGER) {
      throw sharedStateError("LIMIT_EXCEEDED", "Shared State revision exhausted");
    }
    const revision = this.revisionValue + 1;
    // Stage every write and immutable result before changing the live map.
    // No user callback or await may separate OCC from revision publication.
    const staged = transaction.writes.map((write) => {
      const token = identityToken(write.key);
      const previous = this.records.get(token);
      if (previous?.version === Number.MAX_SAFE_INTEGER) {
        throw sharedStateError("LIMIT_EXCEEDED", "Shared State Record version exhausted");
      }
      const row = {
        key: previous?.key ?? write.key,
        initialValue: previous?.initialValue ?? null,
        currentValue: write.value,
        version: (previous?.version ?? 0) + 1,
      };
      return { token, previous, row };
    });
    const changed = staged.map(({ row }) => recordSnapshot(row, row.key));
    changed.sort((a, b) => compareSharedStateKeys(a.key, b.key));
    const result = Object.freeze({
      revision,
      records: Object.freeze(changed.map(({ key, version }) => Object.freeze({ key, version }))),
    });
    let applied = 0;
    try {
      for (const { token, row } of staged) {
        this.records.set(token, row);
        applied++;
      }
    } catch (error) {
      // A native map allocation failure must not expose half a transaction.
      while (applied > 0) {
        const { token, previous } = staged[--applied]!;
        if (previous === undefined) this.records.delete(token);
        else this.records.set(token, previous);
      }
      throw error;
    }
    this.revisionValue = revision;
    for (const subscription of this.subscriptions) {
      const relevant = changed.filter((record) => subscription.tokens.has(identityToken(record.key)));
      if (relevant.length > 0) {
        subscription.enqueue(Object.freeze({
          type: "change", revision, records: Object.freeze(relevant),
        }));
      }
    }
    return result;
  }

  async subscribe(
    rawKeys: readonly SharedStateKey[],
    listener: (event: SharedStateSubscriptionEvent) => void,
  ): Promise<SharedStateSubscription> {
    this.assertLive();
    if (typeof listener !== "function") {
      throw sharedStateError("INVALID_REQUEST", "Subscription listener must be a function", ["listener"]);
    }
    const keys = validateKeyList(rawKeys);
    const baselineRecords = keys
      .map((key) => recordSnapshot(this.records.get(identityToken(key)), key))
      .sort((left, right) => compareSharedStateKeys(left.key, right.key));
    const baseline = Object.freeze({
      revision: this.revisionValue,
      records: Object.freeze(baselineRecords),
    });
    let subscription!: AuthoritySubscription;
    subscription = new AuthoritySubscription(
      new Set(keys.map(identityToken)),
      baseline,
      listener,
      () => this.subscriptions.delete(subscription),
    );
    this.subscriptions.add(subscription);
    return subscription;
  }

  terminate(): void {
    this.selfTerminal(true);
  }

  reportFatal(cause?: unknown): void {
    if (!this.selfTerminal(true)) return;
    const fact = Object.freeze({
      code: "SHARED_STATE_AUTHORITY_FATAL" as const,
      ...(cause === undefined ? {} : { cause }),
    });
    try {
      this.onFatal?.(fact);
    } catch {
      // The authority is already inert; reporting sink failure cannot revive it.
    }
  }

  private selfTerminal(notifySubscriptions: boolean): boolean {
    if (this.terminalValue) return false;
    this.terminalValue = true;
    this.readyValue = false;
    this.settleTerminated();
    if (notifySubscriptions) {
      for (const subscription of [...this.subscriptions]) {
        subscription.enqueue(Object.freeze({ type: "terminal", reason: "authority-terminal" }));
      }
    } else {
      for (const subscription of [...this.subscriptions]) subscription.close();
    }
    return true;
  }

  private assertLive(): void {
    if (this.terminalValue || !this.readyValue) {
      throw sharedStateError("TERMINAL", "Shared State Authority is terminal");
    }
  }

  private assertSignal(signal: AbortSignal | undefined): void {
    if (signal?.aborted) throw signal.reason;
  }
}

export function createSharedStateAuthority(
  prepared: PreparedSharedStateDefinition,
  options: SharedStateAuthorityOptions = {},
): SharedStateAuthority {
  return new SharedStateAuthority(prepared, options);
}

export function createInMemorySharedStateBinding(
  authority: SharedStateAuthority,
): SharedStatePhysicalBinding {
  let closed = false;
  let settle!: () => void;
  const locallyTerminal = new Promise<void>((resolve) => { settle = resolve; });
  const assertOpen = () => {
    if (closed) throw sharedStateError("BINDING_UNAVAILABLE", "Shared State binding is closed");
  };
  const binding: SharedStatePhysicalBinding = {
    read(keys, options) { assertOpen(); return authority.read(keys, options); },
    readInitial(keys, options) { assertOpen(); return authority.readInitial(keys, options); },
    list(options) { assertOpen(); return authority.list(options); },
    scan(options) { assertOpen(); return authority.scan(options); },
    commit(transaction) {
      assertOpen();
      return Object.freeze({
        dispatched: Promise.resolve(),
        result: authority.commit(transaction),
      });
    },
    subscribe(keys, listener) { assertOpen(); return authority.subscribe(keys, listener); },
    terminal: locallyTerminal,
    close() {
      if (closed) return;
      closed = true;
      settle();
    },
  };
  return Object.freeze(binding);
}

export function createAuthorityForTesting(
  prepared: PreparedSharedStateDefinition,
  options: SharedStateAuthorityOptions,
  seed: AuthorityTestingSeed,
): SharedStateAuthority {
  return new SharedStateAuthority(prepared, options, seed);
}
