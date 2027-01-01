import type { JsonValue } from "@loomrealm/wire";
import type { RenderNodeV1, RenderPatchOpV1 } from "@loomrealm/data";

interface Location {
  readonly parentKey: string | null;
  readonly index: number;
}

interface RenderIndex {
  readonly nodes: ReadonlyMap<string, RenderNodeV1>;
  readonly locations: ReadonlyMap<string, Location>;
}

type Draft = { -readonly [K in keyof RenderNodeV1]: RenderNodeV1[K] };

/**
 * Stateless semantic step for both endpoints. Inputs have already passed
 * shape validation and inserted nodes / set values are detached and frozen.
 * No committed index is written until the caller accepts the entire result.
 */
export function stageRenderPatch(
  roots: readonly RenderNodeV1[],
  current: RenderIndex,
  consumed: Pick<ReadonlySet<string>, "has">,
  ops: readonly RenderPatchOpV1[],
  fail: (message: string) => never,
): RenderIndex & { readonly roots: readonly RenderNodeV1[]; readonly removed: ReadonlySet<string> } {
  const nodes = new Map<string, RenderNodeV1>();
  const locations = new Map<string, Location>();
  const removed = new Set<string>();
  const drafts = new Map<string, Draft>();
  const lists = new Map<string | null, RenderNodeV1[]>();
  const lookup = (key: string) => removed.has(key) ? undefined : nodes.get(key) ?? current.nodes.get(key);
  const locate = (key: string) => removed.has(key) ? undefined : locations.get(key) ?? current.locations.get(key);

  // The parent must already be writable. Each list is copied at most once,
  // even when several siblings move or receive updates in the same batch.
  function list(parentKey: string | null): RenderNodeV1[] {
    const existing = lists.get(parentKey);
    if (existing) return existing;
    const parent = parentKey === null ? null : drafts.get(parentKey)!;
    const copy = (parent === null ? roots : parent.children).slice();
    if (parent !== null) parent.children = copy;
    lists.set(parentKey, copy);
    return copy;
  }

  function edit(key: string): Draft {
    const path: string[] = [];
    let cursor: string | null = key;
    while (cursor !== null && !drafts.has(cursor)) {
      path.push(cursor);
      cursor = locate(cursor)!.parentKey;
    }
    for (let i = path.length - 1; i >= 0; i--) {
      const id = path[i]!;
      const draft = { ...lookup(id)! };
      const { parentKey, index } = locate(id)!;
      list(parentKey)[index] = draft;
      drafts.set(id, draft);
      nodes.set(id, draft);
    }
    return drafts.get(key)!;
  }

  function siblings(parentKey: string | null): RenderNodeV1[] {
    if (parentKey !== null) {
      if (!lookup(parentKey)) fail("Missing Patch destination parent");
      edit(parentKey);
    }
    return list(parentKey);
  }

  function reindex(children: readonly RenderNodeV1[], parentKey: string | null, start: number): void {
    for (let index = start; index < children.length; index++) {
      locations.set(children[index]!.key, { parentKey, index });
    }
  }

  function attach(node: RenderNodeV1, parentKey: string | null, beforeKey: string | null): void {
    const target = siblings(parentKey);
    let index = target.length;
    if (beforeKey !== null) {
      const before = locate(beforeKey);
      if (!before || before.parentKey !== parentKey) fail("beforeKey is not a destination sibling");
      index = before.index;
    }
    target.splice(index, 0, node);
    reindex(target, parentKey, index);
  }

  function delta<T extends JsonValue>(
    source: Readonly<Record<string, T>>,
    change: { readonly set?: Readonly<Record<string, T>>; readonly remove?: readonly string[] },
  ): Readonly<Record<string, T>> {
    const copy: Record<string, T> = Object.assign(Object.create(null), source);
    for (const key of change.remove ?? []) {
      if (!Object.hasOwn(copy, key)) fail("Delta removes missing member");
      delete copy[key];
    }
    return Object.freeze(Object.assign(copy, change.set));
  }

  for (const op of ops) {
    if (op.op === "insert") {
      // Resolve against the old candidate so a subtree cannot name itself
      // as its own destination. Index descendants without copying their data.
      attach(op.node, op.parentKey, op.beforeKey);
      const stack = [op.node];
      while (stack.length) {
        const node = stack.pop()!;
        if (lookup(node.key) || removed.has(node.key) || consumed.has(node.key)) {
          fail("Inserted Render node key was already used");
        }
        nodes.set(node.key, node);
        reindex(node.children, node.key, 0);
        for (const child of node.children) stack.push(child);
      }
      continue;
    }
    const node = lookup(op.key);
    if (!node) fail("Patch target Render node is missing");
    if (op.op === "update") {
      const draft = edit(op.key);
      if (op.attrs) draft.attrs = delta(draft.attrs, op.attrs);
      if (op.data) draft.data = delta(draft.data, op.data);
      continue;
    }
    const { parentKey, index } = locate(op.key)!;
    const source = siblings(parentKey);
    source.splice(index, 1);
    reindex(source, parentKey, index);
    if (op.op === "move") {
      if (op.parentKey === op.key || op.beforeKey === op.key) fail("Render node cannot move relative to itself");
      // Walking the destination ancestry avoids scanning the moved subtree.
      let parent = op.parentKey;
      while (parent !== null) {
        if (parent === op.key) fail("Render node cannot move under descendant");
        parent = locate(parent)?.parentKey ?? null;
      }
      attach(node, op.parentKey, op.beforeKey);
    } else {
      const stack = [node];
      while (stack.length) {
        const child = stack.pop()!;
        removed.add(child.key);
        nodes.delete(child.key);
        locations.delete(child.key);
        for (const nested of child.children) stack.push(nested);
      }
    }
  }

  // Unchanged edges are valid by induction. Check the final references of
  // changed edges and cloned paths before handing either endpoint any edits.
  const next = lists.get(null) ?? roots;
  function check(key: string): void {
    const { parentKey, index } = locate(key)!;
    const children = parentKey === null ? next : lookup(parentKey)!.children;
    if (children[index] !== lookup(key)) throw new Error("Render location index is inconsistent");
  }
  for (const key of locations.keys()) check(key);
  for (const key of nodes.keys()) if (!locations.has(key)) check(key);
  for (const children of lists.values()) Object.freeze(children);
  for (const draft of drafts.values()) Object.freeze(draft);
  return { roots: next, nodes, locations, removed };
}
