import { stageRenderPatch } from "./shared/render-patch.js";
import { RenderKeyHistory } from "./shared/render-key-history.js";
import type {
  DataInboundDisposition,
  RenderDomainsV1,
  RenderEventV1,
  RenderNodeV1,
  RenderPatchOpV1,
  RenderPatchV1,
  RenderSnapshotV1,
} from "@loomrealm/data";

type JsonValue = null | boolean | number | string | readonly JsonValue[] | JsonObject;
interface JsonObject { readonly [key: string]: JsonValue; }

const accepted: DataInboundDisposition = Object.freeze({ kind: "accepted" });

class ProtocolViolation extends Error {}

interface MutableNode {
  key: string;
  tag: string;
  attrs: Record<string, string>;
  data: Record<string, JsonValue>;
  children: readonly RenderNodeV1[];
}

interface NodeLocation {
  readonly parentKey: string | null;
  readonly index: number;
}

interface TreeIndex {
  readonly nodes: Map<string, RenderNodeV1>;
  readonly locations: Map<string, NodeLocation>;
}

interface DomainReplica {
  readonly domainId: string;
  baselined: boolean;
  revision: number | null;
  zIndex: number;
  roots: readonly RenderNodeV1[];
  nodes: Map<string, RenderNodeV1>;
  locations: Map<string, NodeLocation>;
}

interface DomainIdentity {
  readonly liveTags: Map<string, string>;
  readonly consumedKeys: RenderKeyHistory;
}

function fatal(message: string): DataInboundDisposition {
  return Object.freeze({ kind: "protocol-fatal", cause: new Error(message) });
}

function violation(message: string): never {
  throw new ProtocolViolation(message);
}

function cloneJson<T extends JsonValue>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  const root: Record<string, JsonValue> | JsonValue[] = Array.isArray(value)
    ? new Array<JsonValue>(value.length)
    : Object.create(null) as Record<string, JsonValue>;
  const frames: Array<{
    readonly source: readonly JsonValue[] | JsonObject;
    readonly target: Record<string, JsonValue> | JsonValue[];
    readonly keys: readonly (string | number)[];
    next: number;
  }> = [{
    source: value as readonly JsonValue[] | JsonObject,
    target: root,
    keys: Array.isArray(value) ? value.map((_, index) => index) : Object.keys(value),
    next: 0,
  }];
  while (frames.length > 0) {
    const frame = frames[frames.length - 1]!;
    if (frame.next >= frame.keys.length) {
      Object.freeze(frame.target);
      frames.pop();
      continue;
    }
    const key = frame.keys[frame.next++]!;
    const child = frame.source[key as never] as JsonValue;
    if (child === null || typeof child !== "object") {
      (frame.target as Record<string | number, JsonValue>)[key] = child;
      continue;
    }
    const target: Record<string, JsonValue> | JsonValue[] = Array.isArray(child)
      ? new Array<JsonValue>(child.length)
      : Object.create(null) as Record<string, JsonValue>;
    (frame.target as Record<string | number, JsonValue>)[key] = target as JsonValue;
    frames.push({
      source: child,
      target,
      keys: Array.isArray(child) ? child.map((_, index) => index) : Object.keys(child),
      next: 0,
    });
  }
  return root as T;
}

function cloneTree(roots: readonly RenderNodeV1[]): {
  readonly roots: RenderNodeV1[];
  readonly index: TreeIndex;
} {
  const copiedRoots = new Array<RenderNodeV1>(roots.length);
  const nodes = new Map<string, RenderNodeV1>();
  const locations = new Map<string, NodeLocation>();
  const stack: Array<{
    readonly raw: RenderNodeV1;
    readonly parentChildren: RenderNodeV1[];
    readonly index: number;
    readonly parentKey: string | null;
  }> = [];
  for (let index = roots.length - 1; index >= 0; index -= 1) {
    stack.push({ raw: roots[index]!, parentChildren: copiedRoots, index, parentKey: null });
  }
  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (nodes.has(frame.raw.key)) violation("Duplicate Render node key");
    const attrs = Object.create(null) as Record<string, string>;
    for (const key of Object.keys(frame.raw.attrs)) attrs[key] = frame.raw.attrs[key] as string;
    const data = cloneJson(frame.raw.data);
    const children = new Array<RenderNodeV1>(frame.raw.children.length);
    const node: RenderNodeV1 = Object.freeze({
      key: frame.raw.key,
      tag: frame.raw.tag,
      attrs: Object.freeze(attrs),
      data,
      children,
    });
    frame.parentChildren[frame.index] = node;
    nodes.set(node.key, node);
    locations.set(node.key, { parentKey: frame.parentKey, index: frame.index });
    for (let index = frame.raw.children.length - 1; index >= 0; index -= 1) {
      stack.push({ raw: frame.raw.children[index]!, parentChildren: children, index, parentKey: node.key });
    }
  }
  for (const node of nodes.values()) Object.freeze(node.children);
  return { roots: copiedRoots, index: { nodes, locations } };
}

// A caller can freeze just the root array while retaining mutable descendants.
// Track Store snapshots weakly so retired trees can be collected.
const committedRoots = new WeakSet<readonly RenderNodeV1[]>();

export function isCommittedRootList(roots: readonly RenderNodeV1[]): boolean {
  return committedRoots.has(roots);
}

function sealRootList(roots: readonly RenderNodeV1[]): void {
  Object.freeze(roots);
  committedRoots.add(roots);
}

// Store inputs may be retained by the transport. Detach only newly supplied
// payloads. The semantic builder can then share every other frozen value.
function detachOperation(op: RenderPatchOpV1): RenderPatchOpV1 {
  if (op.op === "insert") return { ...op, node: cloneTree([op.node]).roots[0]! };
  if (op.op === "update" && op.data?.set !== undefined) {
    return { ...op, data: { ...op.data, set: cloneJson(op.data.set) } };
  }
  return op;
}

function applyDelta<T extends string | JsonValue>(
  target: Record<string, T>,
  delta: { readonly set?: Readonly<Record<string, T>>; readonly remove?: readonly string[] },
): void {
  if (delta.set !== undefined) {
    for (const key of Object.keys(delta.set)) {
      target[key] = cloneJson(delta.set[key] as JsonValue) as T;
    }
  }
  if (delta.remove !== undefined) {
    for (const key of delta.remove) {
      if (!Object.prototype.hasOwnProperty.call(target, key)) violation("Delta removes missing member");
      delete target[key];
    }
  }
}

export interface RenderStoreSnapshot {
  readonly generation: number;
  readonly currentCarrier: boolean;
  readonly registrySeen: boolean;
  readonly stalePresentationCache: boolean;
  readonly logicalOrder: readonly string[];
  readonly domains: readonly {
    readonly domainId: string;
    readonly baselined: boolean;
    readonly revision: number | null;
    readonly zIndex: number;
    readonly roots: readonly RenderNodeV1[];
  }[];
}

export interface RenderPresentationFacts {
  readonly generation: number;
  readonly currentCarrier: boolean;
  readonly registrySeen: boolean;
  readonly domains: readonly {
    readonly domainId: string;
    readonly baselined: boolean;
    readonly zIndex: number;
    readonly roots: readonly RenderNodeV1[];
  }[];
}

function utf8Less(left: string, right: string): boolean {
  const a = left[Symbol.iterator]();
  const b = right[Symbol.iterator]();
  for (;;) {
    const av = a.next();
    const bv = b.next();
    if (av.done && bv.done) return false;
    if (av.done) return true;
    if (bv.done) return false;
    const ac = av.value.codePointAt(0) ?? 0;
    const bc = bv.value.codePointAt(0) ?? 0;
    if (ac !== bc) return ac < bc;
  }
}

export class RendererRenderStore {
  private currentCarrier = false;
  private registrySeen = false;
  private stalePresentationCache = false;
  private domains = new Map<string, DomainReplica>();
  private liveDomainIds = new Set<string>();
  private readonly retiredDomainIds = RenderKeyHistory.domainIds();
  private readonly identities = new Map<string, DomainIdentity>();

  constructor(private readonly generation: number) {}

  beginCarrier(): void {
    this.currentCarrier = true;
    this.registrySeen = false;
    this.stalePresentationCache = false;
    const next = new Map<string, DomainReplica>();
    for (const domainId of this.liveDomainIds) {
      const old = this.domains.get(domainId);
      next.set(domainId, {
        domainId,
        baselined: false,
        revision: null,
        zIndex: old?.zIndex ?? 0,
        roots: old?.roots ?? [],
        nodes: old?.nodes ?? new Map(),
        locations: old?.locations ?? new Map(),
      });
    }
    this.domains = next;
  }

  retireCarrier(): void {
    if (!this.currentCarrier) return;
    this.currentCarrier = false;
    this.registrySeen = false;
    this.stalePresentationCache = true;
  }

  onDomains(message: RenderDomainsV1): DataInboundDisposition {
    if (!this.currentCarrier) return accepted;
    try {
      const nextIds = new Set(message.domains);
      for (const domainId of nextIds) {
        if (!this.liveDomainIds.has(domainId) && this.retiredDomainIds.has(domainId)) {
          violation("Retired Render Domain cannot reappear");
        }
      }
      const next = new Map<string, DomainReplica>();
      for (const domainId of nextIds) {
        const current = this.domains.get(domainId);
        if (this.registrySeen && current !== undefined) {
          next.set(domainId, current);
        } else {
          next.set(domainId, {
            domainId,
            baselined: false,
            revision: null,
            zIndex: current?.zIndex ?? 0,
            roots: current?.roots ?? [],
            nodes: current?.nodes ?? new Map(),
            locations: current?.locations ?? new Map(),
          });
        }
        if (!this.identities.has(domainId)) {
          this.identities.set(domainId, { liveTags: new Map(), consumedKeys: new RenderKeyHistory() });
        }
      }
      const retired: string[] = [];
      for (const domainId of this.liveDomainIds) {
        if (!nextIds.has(domainId)) retired.push(domainId);
      }
      if (retired.length) {
        this.retiredDomainIds.consume(retired);
        for (const domainId of retired) this.identities.delete(domainId);
      }
      this.domains = next;
      this.liveDomainIds = nextIds;
      this.registrySeen = true;
      return accepted;
    } catch (cause) {
      if (cause instanceof ProtocolViolation) return fatal(cause.message);
      throw cause;
    }
  }

  onSnapshot(message: RenderSnapshotV1): DataInboundDisposition {
    if (!this.currentCarrier) return accepted;
    const current = this.domains.get(message.domainId);
    if (!this.registrySeen || current === undefined) return fatal("Snapshot Domain is not current");
    try {
      if (current.baselined && message.revision !== (current.revision as number) + 1) {
        violation("Snapshot revision continuity failure");
      }
      const cloned = cloneTree(message.roots);
      const roots = cloned.roots;
      const index = cloned.index;
      const identity = this.identities.get(message.domainId);
      if (identity === undefined) violation("Missing Domain identity state");
      const nextTags = new Map<string, string>();
      for (const [key, node] of index.nodes) {
        const priorTag = identity.liveTags.get(key);
        if (priorTag === undefined && identity.consumedKeys.has(key)) violation("Consumed Render node key reintroduced");
        if (priorTag !== undefined && priorTag !== node.tag) violation("Live Render node tag changed");
        nextTags.set(key, node.tag);
      }
      const committed: DomainReplica = {
        domainId: message.domainId,
        baselined: true,
        revision: message.revision,
        zIndex: message.zIndex,
        roots,
        nodes: index.nodes,
        locations: index.locations,
      };
      sealRootList(roots);
      identity.consumedKeys.consume(identity.liveTags.keys(), nextTags);
      this.identities.set(message.domainId, { liveTags: nextTags, consumedKeys: identity.consumedKeys });
      this.domains.set(message.domainId, committed);
      return accepted;
    } catch (cause) {
      if (cause instanceof ProtocolViolation) return fatal(cause.message);
      throw cause;
    }
  }

  onPatch(message: RenderPatchV1): DataInboundDisposition {
    if (!this.currentCarrier) return accepted;
    const current = this.domains.get(message.domainId);
    if (!this.registrySeen || current === undefined || !current.baselined) {
      return fatal("Patch before current baseline");
    }
    if (message.baseRevision !== current.revision || message.revision !== message.baseRevision + 1) {
      return fatal("Patch revision continuity failure");
    }
    try {
      if (message.ops.every((op) => op.op === "update")) {
        this.commitUpdateOnlyPatch(current, message);
        return accepted;
      }
      const identity = this.identities.get(message.domainId);
      if (identity === undefined) violation("Missing Domain identity state");
      const next = stageRenderPatch(current.roots, current, identity.consumedKeys, message.ops.map(detachOperation), violation);
      const committed: DomainReplica = {
        ...current,
        revision: message.revision,
        zIndex: message.zIndex ?? current.zIndex,
        roots: next.roots,
      };
      sealRootList(next.roots);
      if (next.removed.size) identity.consumedKeys.consume(next.removed);
      for (const key of next.removed) {
        identity.liveTags.delete(key);
        current.nodes.delete(key);
        current.locations.delete(key);
      }
      for (const [key, node] of next.nodes) {
        identity.liveTags.set(key, node.tag);
        current.nodes.set(key, node);
      }
      for (const [key, location] of next.locations) current.locations.set(key, location);
      this.domains.set(message.domainId, committed);
      return accepted;
    } catch (cause) {
      if (cause instanceof ProtocolViolation) return fatal(cause.message);
      throw cause;
    }
  }

  onEvent(
    message: RenderEventV1,
    onApplicable?: (message: RenderEventV1) => void,
  ): DataInboundDisposition {
    if (!this.currentCarrier) return accepted;
    const domain = this.domains.get(message.domainId);
    if (!this.registrySeen || domain === undefined || !domain.baselined) return accepted;
    if (!this.identities.get(message.domainId)?.liveTags.has(message.targetKey)) return accepted;
    onApplicable?.(message);
    return accepted;
  }

  isPresentationTargetCurrent(domainId: string, targetKey: string): boolean {
    if (!this.currentCarrier || !this.registrySeen) return false;
    if ([...this.domains.values()].some((domain) => !domain.baselined)) return false;
    const domain = this.domains.get(domainId);
    return domain !== undefined &&
      domain.baselined &&
      this.identities.get(domainId)?.liveTags.has(targetKey) === true;
  }

  snapshotForQualification(): RenderStoreSnapshot {
    const domains = [...this.domains.values()].map((domain) => ({
      domainId: domain.domainId,
      baselined: domain.baselined,
      revision: domain.revision,
      zIndex: domain.zIndex,
      roots: domain.roots as readonly RenderNodeV1[],
    }));
    const logicalOrder = domains.filter((domain) => domain.baselined).sort((left, right) =>
      left.zIndex !== right.zIndex
        ? left.zIndex - right.zIndex
        : left.domainId === right.domainId
        ? 0
        : utf8Less(left.domainId, right.domainId) ? -1 : 1)
      .map(({ domainId }) => domainId);
    return Object.freeze({
      generation: this.generation,
      currentCarrier: this.currentCarrier,
      registrySeen: this.registrySeen,
      stalePresentationCache: this.stalePresentationCache,
      logicalOrder: Object.freeze(logicalOrder),
      domains: Object.freeze(domains),
    });
  }

  readPresentationFacts(): RenderPresentationFacts {
    return Object.freeze({
      generation: this.generation,
      currentCarrier: this.currentCarrier,
      registrySeen: this.registrySeen,
      domains: Object.freeze([...this.domains.values()].map((domain) => Object.freeze({
        domainId: domain.domainId,
        baselined: domain.baselined,
        zIndex: domain.zIndex,
        roots: domain.roots as readonly RenderNodeV1[],
      }))),
    });
  }

  private commitUpdateOnlyPatch(current: DomainReplica, message: RenderPatchV1): void {
    if (message.ops.length === 0) {
      if (message.zIndex === undefined) violation("empty Patch");
      this.domains.set(current.domainId, {
        domainId: current.domainId,
        baselined: true,
        revision: message.revision,
        zIndex: message.zIndex,
        roots: current.roots,
        nodes: current.nodes,
        locations: current.locations,
      });
      return;
    }
    const clones = new Map<string, MutableNode>();
    const copiedChildren = new Map<string, RenderNodeV1[]>();
    const copiedAttrs = new Set<string>();
    const copiedData = new Set<string>();
    let roots: RenderNodeV1[] | undefined;

    const ensurePath = (targetKey: string): MutableNode => {
      const path: string[] = [];
      let cursor: string | null = targetKey;
      while (cursor !== null) {
        path.push(cursor);
        const location = current.locations.get(cursor);
        if (location === undefined) violation("Updated Render node is missing");
        cursor = location.parentKey;
      }
      for (let index = path.length - 1; index >= 0; index -= 1) {
        const key = path[index]!;
        if (clones.has(key)) continue;
        const original = current.nodes.get(key);
        const location = current.locations.get(key);
        if (original === undefined || location === undefined) violation("Updated Render node is missing");
        const clone: MutableNode = {
          key: original.key,
          tag: original.tag,
          attrs: original.attrs,
          data: original.data,
          children: original.children,
        };
        clones.set(key, clone);
        if (location.parentKey === null) {
          roots ??= current.roots.slice();
          roots[location.index] = clone;
        } else {
          const parent = clones.get(location.parentKey);
          if (parent === undefined) throw new Error("Render parent path index is inconsistent");
          let children = copiedChildren.get(location.parentKey);
          if (!children) {
            children = parent.children.slice();
            copiedChildren.set(location.parentKey, children);
            parent.children = children;
          }
          children[location.index] = clone;
        }
      }
      const node = clones.get(targetKey);
      if (node === undefined) violation("Updated Render node is missing");
      return node;
    };
    const copyContainer = <T extends Record<string, string> | Record<string, JsonValue>>(container: T): T => {
      const copy = Object.create(null) as T;
      for (const key of Object.keys(container)) (copy as Record<string, string | JsonValue>)[key] = container[key] as string | JsonValue;
      return copy;
    };
    for (const op of message.ops) {
      if (op.op !== "update") violation("Update-only Patch expected");
      const node = ensurePath(op.key);
      if (op.attrs !== undefined) {
        if (!copiedAttrs.has(node.key)) {
          node.attrs = copyContainer(node.attrs);
          copiedAttrs.add(node.key);
        }
        applyDelta(node.attrs, op.attrs);
      }
      if (op.data !== undefined) {
        if (!copiedData.has(node.key)) {
          node.data = copyContainer(node.data);
          copiedData.add(node.key);
        }
        applyDelta(node.data, op.data);
      }
    }
    for (const [key, node] of clones) {
      if (copiedAttrs.has(key)) Object.freeze(node.attrs);
      if (copiedData.has(key)) Object.freeze(node.data);
      if (copiedChildren.has(key)) Object.freeze(node.children);
      Object.freeze(node);
    }
    if (roots) sealRootList(roots);
    for (const [key, node] of clones) current.nodes.set(key, node);
    this.domains.set(current.domainId, {
      domainId: current.domainId,
      baselined: true,
      revision: message.revision,
      zIndex: message.zIndex ?? current.zIndex,
      roots: roots ?? current.roots,
      nodes: current.nodes,
      locations: current.locations,
    });
  }
}
