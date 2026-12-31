import { isCommittedRootList } from "./render-store.js";
import type { RenderEventV1, RenderNodeV1 } from "@loomrealm/data";
import type { JsonValue } from "@loomrealm/wire";
import {
  createPresentationResourceClient,
  type PresentationResourceClient,
} from "./presentation-resource-client.js";
import type { RendererResourceClient } from "./resource-client.js";
import type {
  DeepReadonly,
  PresentationDomainView,
  PresentationSubsystemView,
  RendererPresentationEffect,
  RendererPresentationNodeEvent,
  RendererPresentationRenderEvent,
  RendererPresentationSource,
  RendererPresentationView,
} from "./presentation-seam.js";

type JsonObject = RenderEventV1["data"];

export interface CustomEventOptions {
  readonly broadcast?: boolean | "top-frame";
  readonly channel?: string;
}

export interface WebPresentationContext {
  readonly resources: PresentationResourceClient;
  emitCustomEvent(
    name: string,
    data?: Readonly<Record<string, JsonValue>>,
    options?: CustomEventOptions,
  ): void;
}

export interface RenderContextReceiver {
  receiveRenderContext(context: WebPresentationContext): void;
}

export interface RenderDataReceiver {
  receiveRenderData(data: DeepReadonly<JsonObject>): void;
}

export interface WebPresentationRenderEvent {
  readonly name: string;
  readonly data: JsonObject;
}

export interface RenderEventReceiver {
  receiveRenderEvent(
    event: DeepReadonly<WebPresentationRenderEvent>,
  ): void;
}

export interface WebProjectorOptions {
  readonly document: Document;
  readonly resourceClient: RendererResourceClient;
  readonly reportFailure?: (cause: unknown) => void;
}

interface DesiredNode {
  readonly identity: string;
  readonly sessionId: string;
  readonly subsystemKey: string;
  readonly generation: number;
  readonly domainId: string;
  readonly zIndex: number;
  readonly order: number;
  readonly node: RenderNodeV1;
  readonly parentIdentity: string | null;
  readonly childIdentities: readonly string[];
}

interface LiveElement {
  readonly identity: string;
  readonly sessionId: string;
  readonly subsystemKey: string;
  readonly generation: number;
  readonly domainId: string;
  readonly targetKey: string;
  zIndex: number;
  order: number;
  readonly tag: string;
  readonly element: HTMLElement;
  readonly context: WebPresentationContext;
  managedAttributes: Set<string>;
  deliveredData: unknown;
  dataAttempted: boolean;
}

const noData = Symbol("loomrealm.renderer.no-presentation-data");
const EMPTY_JSON_OBJECT = Object.freeze({}) as Readonly<Record<string, JsonValue>>;

function identity(sessionId: string, subsystemKey: string, generation: number, domainId: string, key: string): string {
  return JSON.stringify([sessionId, subsystemKey, generation, domainId, key]);
}

function lexical(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

export function structurallyEqualJson(left: unknown, right: unknown): boolean {
  const pairs: [unknown, unknown][] = [[left, right]];
  while (pairs.length) {
    const [a, b] = pairs.pop()!;
    if (Object.is(a, b)) continue;
    if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
    if (Array.isArray(a)) {
      if (!Array.isArray(b) || a.length !== b.length) return false;
      for (let i = a.length - 1; i >= 0; i--) pairs.push([a[i], b[i]]);
    } else {
      if (Array.isArray(b)) return false;
      const keys = Object.keys(a);
      if (keys.length !== Object.keys(b).length) return false;
      for (const key of keys) {
        if (!Object.hasOwn(b, key)) return false;
        pairs.push([(a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]]);
      }
    }
  }
  return true;
}

function collectDomain(
  output: Map<string, DesiredNode>,
  sessionId: string,
  subsystemKey: string,
  generation: number,
  domain: PresentationDomainView,
  changes?: { previous: PresentationDomainView; removed: Set<string> },
): void {
  const id = (key: string) => identity(sessionId, subsystemKey, generation, domain.domainId, key);
  // Keep post-order delivery without tying render depth to the JS call stack.
  type Pending = {
    node: RenderNodeV1;
    parentIdentity: string | null;
    order: number;
    old?: RenderNodeV1;
  };
  const stack: (Pending | DesiredNode)[] = [];
  for (let i = domain.roots.length - 1; i >= 0; i--) {
    stack.push({ node: domain.roots[i]!, parentIdentity: null, order: i, old: changes?.previous.roots[i] });
  }
  while (stack.length) {
    const item = stack.pop()!;
    if ("identity" in item) {
      output.set(item.identity, item);
      continue;
    }
    const { node, old, parentIdentity, order } = item;
    if (node === old) continue;
    const ownIdentity = id(node.key);
    const children = old?.children === node.children ? [] : node.children;
    const prior = old && old.children !== node.children ? new Map(old.children.map(child => [child.key, child])) : undefined;
    stack.push({
      identity: ownIdentity,
      sessionId,
      subsystemKey,
      generation,
      domainId: domain.domainId,
      zIndex: domain.zIndex,
      order,
      node,
      parentIdentity,
      childIdentities: children.map(child => id(child.key)),
    });
    for (let i = children.length - 1; i >= 0; i--) {
      const child = children[i]!;
      stack.push({ node: child, parentIdentity: ownIdentity, order: i, old: prior?.get(child.key) });
      prior?.delete(child.key);
    }
    // A child absent here may be reparented elsewhere. Defer removal until
    // all changed branches have contributed their desired identities.
    if (prior?.size && changes) {
      const obsolete = [...prior.values()];
      while (obsolete.length) {
        const removed = obsolete.pop()!;
        changes.removed.add(id(removed.key));
        for (const child of removed.children) obsolete.push(child);
      }
    }
  }
}

function authorityKey(sessionId: string, subsystemKey: string, generation: number): string {
  return JSON.stringify([sessionId, subsystemKey, generation]);
}

// Store roots are immutable, but a presentation adapter can reuse or mutate
// the surrounding records. Retain only the scalar metadata and trusted roots.
function projectionSnapshot(view: RendererPresentationView): RendererPresentationView | null {
  const { sessionId, subsystems } = view;
  const snapshot: PresentationSubsystemView[] = [];
  for (const { subsystemKey, generation, eligible, domains } of subsystems) {
    const copies: PresentationDomainView[] = [];
    if (eligible) {
      for (const { domainId, zIndex, roots } of domains) {
        if (!isCommittedRootList(roots)) return null;
        copies.push({ domainId, zIndex, roots });
      }
    }
    snapshot.push({ subsystemKey, generation, eligible, domains: copies });
  }
  return { sessionId, subsystems: snapshot };
}

export class WebProjector implements RendererPresentationEffect {
  private readonly live = new Map<string, LiveElement>();
  private readonly resources: PresentationResourceClient;
  private presentationEmitNodeEvent: ((event: RendererPresentationNodeEvent) => void) | null = null;
  #projected: RendererPresentationView | null = null;
  #projecting = false;
  private failed = false;
  private ended = false;
  private readonly lifetime = new AbortController();

  constructor(private readonly options: WebProjectorOptions) {
    if (options.document === null || typeof options.document !== "object") throw new TypeError("Invalid Projector document");
    this.resources = createPresentationResourceClient(options.resourceClient, this.lifetime.signal);
  }

  reevaluate(
    source: RendererPresentationSource,
    emitNodeEvent: (event: RendererPresentationNodeEvent) => void,
  ): void {
    if (this.ended) return;
    this.presentationEmitNodeEvent = emitNodeEvent ?? null;
    if (this.failed) return;
    const view = source.read();
    const previous = this.#projected;
    this.#projected = null;
    if (view === null) return;
    const nested = this.#projecting;
    this.#projecting = true;
    try {
      // A nested call clears the pending snapshot. Neither pass can then
      // assume that its own view describes the final DOM.
      const snapshot = nested ? null : projectionSnapshot(view);
      this.#projected = snapshot;
      if (!previous || !snapshot || !this.#applyUpdates(previous, snapshot)) this.reconcile(snapshot ?? view);
    } catch (cause) {
      this.#projected = null;
      this.options.reportFailure?.(cause);
    } finally {
      this.#projecting = nested;
      if (this.failed || this.ended) this.#projected = null;
    }
  }

  deliverRenderEvent(
    event: DeepReadonly<RendererPresentationRenderEvent>,
  ): void {
    if (this.ended || this.failed) return;
    const record = this.live.get(identity(
      event.sessionId,
      event.subsystemKey,
      event.generation,
      event.domainId,
      event.targetKey,
    ));
    if (record === undefined) return;
    const receiver = record.element as HTMLElement & Partial<RenderEventReceiver>;
    if (typeof receiver.receiveRenderEvent !== "function") return;
    const businessEvent = Object.freeze({
      name: event.name,
      data: event.data,
    });
    try {
      receiver.receiveRenderEvent(businessEvent);
    } catch (cause) {
      this.options.reportFailure?.(cause);
      throw cause;
    }
  }

  teardown(): void {
    this.presentationEmitNodeEvent = null;
    if (this.ended) return;
    this.ended = true;
    this.#projected = null;
    this.lifetime.abort();
    for (const record of this.live.values()) record.element.remove();
    this.live.clear();
  }

  structuralFailed(): boolean {
    return this.failed;
  }

  private reconcile(view: RendererPresentationView): void {
    const desired = new Map<string, DesiredNode>();
    const authorities = new Set<string>();
    const eligible = new Set<string>();
    for (const subsystem of view.subsystems) {
      const key = authorityKey(view.sessionId, subsystem.subsystemKey, subsystem.generation);
      authorities.add(key);
      if (!subsystem.eligible) continue;
      eligible.add(key);
      for (const domain of subsystem.domains) {
        collectDomain(desired, view.sessionId, subsystem.subsystemKey, subsystem.generation, domain);
      }
    }

    const retained = new Set<string>();
    for (const record of this.live.values()) {
      const key = authorityKey(record.sessionId, record.subsystemKey, record.generation);
      if (authorities.has(key) && !eligible.has(key)) retained.add(record.identity);
    }

    this.#commit(desired, retained);
  }

  #commit(desired: Map<string, DesiredNode>, retained: Set<string>, removed?: Set<string>): void {
    for (const candidate of desired.values()) {
      const existing = this.live.get(candidate.identity);
      if (existing !== undefined && existing.tag !== candidate.node.tag) {
        return this.fail(new Error("Live Render node tag changed during projection"));
      }
      if (existing === undefined && this.options.document.defaultView?.customElements.get(candidate.node.tag) === undefined) {
        return this.fail(new Error(`Unregistered Custom Element: ${candidate.node.tag}`));
      }
    }

    const created = new Map<string, LiveElement>();
    for (const candidate of desired.values()) {
      if (this.live.has(candidate.identity)) continue;
      const element = this.options.document.createElement(candidate.node.tag);
      let record: LiveElement;
      const context: WebPresentationContext = Object.freeze({
        resources: this.resources,
        emitCustomEvent: (
          name: string,
          data?: Readonly<Record<string, JsonValue>>,
          options?: CustomEventOptions,
        ) => {
          this.emitNodeEvent(
            record,
            name,
            data === undefined ? EMPTY_JSON_OBJECT : data,
            options,
          );
        },
      });
      record = {
        identity: candidate.identity,
        sessionId: candidate.sessionId,
        subsystemKey: candidate.subsystemKey,
        generation: candidate.generation,
        domainId: candidate.domainId,
        targetKey: candidate.node.key,
        zIndex: candidate.zIndex,
        order: candidate.order,
        tag: candidate.node.tag,
        element,
        context,
        managedAttributes: new Set(),
        deliveredData: noData,
        dataAttempted: false,
      };
      created.set(candidate.identity, record);
      try {
        const receiver = element as HTMLElement & { receiveRenderContext?: (context: WebPresentationContext) => void };
        receiver.receiveRenderContext?.(record.context);
      } catch (cause) {
        this.options.reportFailure?.(cause);
      }
    }

    for (const key of removed ?? this.live.keys()) {
      if (!desired.has(key) && !retained.has(key)) {
        this.live.get(key)?.element.remove();
        this.live.delete(key);
      }
    }
    for (const [key, record] of created) this.live.set(key, record);
    for (const candidate of desired.values()) {
      const record = this.live.get(candidate.identity) as LiveElement;
      record.zIndex = candidate.zIndex;
      record.order = candidate.order;
    }

    if (!removed) this.#positionRoots(desired, retained);

    // Parent-first placement breaks old ancestry before a retained element
    // moves beneath a former descendant. Delivery below stays child-first.
    for (const candidate of [...desired.values()].reverse()) {
      const container = this.live.get(candidate.identity)?.element;
      if (container === undefined) throw new Error("Missing projected container");
      let childBefore: ChildNode | null = null;
      for (let index = candidate.childIdentities.length - 1; index >= 0; index -= 1) {
        const child = this.live.get(candidate.childIdentities[index] as string)?.element;
        if (child === undefined) throw new Error("Missing projected child");
        if (child.nextSibling !== childBefore || child.parentNode !== container) container.insertBefore(child, childBefore);
        childBefore = child;
      }
    }

    for (const candidate of desired.values()) {
      const record = this.live.get(candidate.identity) as LiveElement;
      this.#deliver(record, candidate.node);
    }
  }

  #positionRoots(desired: Map<string, DesiredNode>, retained: Set<string>): void {
    const roots = [...this.live.values()].filter((record) => {
      const candidate = desired.get(record.identity);
      return candidate?.parentIdentity === null || (retained.has(record.identity) && record.element.parentNode === this.options.document.body);
    }).sort((left, right) => lexical(left.subsystemKey, right.subsystemKey) || left.zIndex - right.zIndex ||
      lexical(left.domainId, right.domainId) || left.order - right.order);
    let before: ChildNode | null = null;
    for (let index = roots.length - 1; index >= 0; index -= 1) {
      const root = roots[index] as LiveElement;
      if (retained.has(root.identity)) {
        before = root.element;
        continue;
      }
      if (root.element.nextSibling !== before || root.element.parentNode !== this.options.document.body) {
        this.options.document.body.insertBefore(root.element, before);
      }
      before = root.element;
    }
  }

  // Store snapshots copy only paths to updated nodes. Check the entire changed
  // frontier before any DOM write so a later structural change can fall back
  // without partially delivering the patch. Keep child-before-parent order.
  #applyUpdates(previous: RendererPresentationView, view: RendererPresentationView): boolean {
    if (previous.sessionId !== view.sessionId || previous.subsystems.length !== view.subsystems.length) return false;
    const updates: [LiveElement, RenderNodeV1][] = [];
    let structural = false;
    for (const [i, subsystem] of view.subsystems.entries()) {
      const prior = previous.subsystems[i];
      if (!prior || subsystem.subsystemKey !== prior.subsystemKey || subsystem.generation !== prior.generation ||
          subsystem.eligible !== prior.eligible || subsystem.domains.length !== prior.domains.length) return false;
      if (!subsystem.eligible) continue;
      for (const [j, domain] of subsystem.domains.entries()) {
        const old = prior.domains[j];
        if (!old || domain.domainId !== old.domainId || domain.zIndex !== old.zIndex) return false;
        if (domain.roots === old.roots) continue;
        const visit = (before: readonly RenderNodeV1[], after: readonly RenderNodeV1[]): boolean => {
          type Step = { a: RenderNodeV1; b: RenderNodeV1; deliver: boolean };
          const stack: Step[] = [];
          const enqueue = (left: readonly RenderNodeV1[], right: readonly RenderNodeV1[]) => {
            if (left === right) return true;
            if (left.length !== right.length) return false;
            for (let k = right.length - 1; k >= 0; k--) {
              const a = left[k], b = right[k];
              if (a === b) continue;
              if (!a || !b || a.key !== b.key || a.tag !== b.tag) return false;
              stack.push({ a, b, deliver: false });
            }
            return true;
          };
          if (!enqueue(before, after)) return false;
          while (stack.length) {
            const { a, b, deliver } = stack.pop()!;
            if (!deliver) {
              if (a.attrs !== b.attrs || a.data !== b.data) stack.push({ a, b, deliver: true });
              if (!enqueue(a.children, b.children)) return false;
              continue;
            }
            const record = this.live.get(identity(view.sessionId, subsystem.subsystemKey, subsystem.generation, domain.domainId, b.key));
            if (!record || record.tag !== b.tag) return false;
            updates.push([record, b]);
          }
          return true;
        };
        if (structural || !visit(old.roots, domain.roots)) {
          // Root topology affects stacking across domains. Let the full
          // reconciliation handle that case, including retained authorities.
          if (old.roots.length !== domain.roots.length ||
              domain.roots.some((node, k) => node.key !== old.roots[k]?.key)) return false;
          structural = true;
        }
      }
    }
    if (structural) {
      const desired = new Map<string, DesiredNode>();
      const removed = new Set<string>();
      for (const [i, subsystem] of view.subsystems.entries()) {
        for (const [j, domain] of subsystem.domains.entries()) {
          const old = previous.subsystems[i]!.domains[j]!;
          if (domain.roots !== old.roots) {
            collectDomain(desired, view.sessionId, subsystem.subsystemKey, subsystem.generation, domain,
              { previous: old, removed });
          }
        }
      }
      this.#commit(desired, new Set(), removed);
      return true;
    }
    // An explicit re-evaluation without a new snapshot still repairs the DOM.
    if (!updates.length) return false;
    for (const [record, node] of updates) this.#deliver(record, node);
    return true;
  }

  #deliver(record: LiveElement, node: RenderNodeV1): void {
    const nextNames = new Set(Object.keys(node.attrs));
    for (const name of record.managedAttributes) if (!nextNames.has(name)) record.element.removeAttribute(name);
    for (const [name, value] of Object.entries(node.attrs)) {
      const text = String(value);
      if (record.element.getAttribute(name) !== text) record.element.setAttribute(name, text);
    }
    record.managedAttributes = nextNames;
    if (!record.dataAttempted || !structurallyEqualJson(record.deliveredData, node.data)) {
      record.dataAttempted = true;
      record.deliveredData = node.data;
      try {
        const receiver = record.element as HTMLElement & { receiveRenderData?: (data: Readonly<Record<string, unknown>>) => void };
        receiver.receiveRenderData?.(node.data);
      } catch (cause) {
        this.options.reportFailure?.(cause);
      }
    } else if (record.deliveredData !== node.data) {
      // Converge on the current immutable snapshot so later attrs-only updates
      // regain the reference fast path without notifying the receiver again.
      record.deliveredData = node.data;
    }
  }

  private emitNodeEvent(
    record: LiveElement,
    name: unknown,
    data: unknown,
    options: unknown,
  ): void {
    if (this.ended || this.failed || this.live.get(record.identity) !== record) return;
    this.presentationEmitNodeEvent?.({
      sessionId: record.sessionId,
      subsystemKey: record.subsystemKey,
      generation: record.generation,
      domainId: record.domainId,
      targetKey: record.targetKey,
      name,
      data,
      options,
    });
  }

  private fail(cause: unknown): void {
    this.failed = true;
    this.options.reportFailure?.(cause);
  }
}
