// Exact, per-wire-domain membership. A run describes the rows
//   (first + i * step, [serial + i * advance, serial + i * advance + width))
// for i = 0..repeats. Neither a gap between rows nor a serial in a different
// row is consumed. A single counter uses first = 0.
interface Row {
  readonly first: number;
  readonly serial: number;
}

interface Run extends Row {
  readonly width: number;
  step: number;
  advance: number;
  repeats: number;
}

interface Pattern {
  readonly runs: Run[];
  columns?: Run[];
  slots?: Map<number, Run[]>;
}

// Bound lookup and pattern detection even for adversarial, irregular keys.
// Overflow goes into exact string storage, never an eviction policy.
const maxRunsPerPattern = 32;
const observationsPerRun = 5;

type References = Map<string, readonly number[]>;

// Normalize only whole, canonical decimal fields. Padded and oversized
// fields stay literal, so their spelling can never alias a counter.
function split(key: string, references: References, commit: boolean) {
  const fields: { start: number; end: number; value: number }[] = [];
  const layout = key.replace(/[0-9]+/g, (digits, start: number) => {
    if (digits.length > 16 || (digits.length > 1 && digits[0] === "0")) return digits;
    const value = Number(digits);
    if (!Number.isSafeInteger(value)) return digits;
    fields.push({ start, end: start + digits.length, value });
    return "0";
  });
  const last = fields.length - 1;
  if (last < 0) return;
  if (last < 2) return {
    pattern: layout,
    first: fields[last - 1]?.value ?? 0,
    serial: fields[last]!.value,
  };

  // A numbered suffix can be constant while an earlier counter advances.
  // Compare with one immutable reference per layout. Only a successful
  // removal may establish it; lookups (including rejected edits) never do.
  let reference = references.get(layout);
  if (!reference) {
    if (!commit) return;
    reference = fields.map(field => field.value);
    references.set(layout, reference);
  }
  // Prefer the two rightmost changing fields. Keep all others verbatim.
  // Include the field positions so a literal zero cannot impersonate a
  // selected counter. Simple layouts above have at most two numeric fields.
  let right = last;
  while (right >= 0 && fields[right]!.value === reference[right]) right--;
  let left = right - 1;
  while (left >= 0 && fields[left]!.value === reference[left]) left--;
  if (left < 0) {
    // With just one change, keep its next field alongside it. The first
    // observation and changes at the end use the last two fields.
    left = right < 0 ? last - 1 : Math.min(right, last - 1);
    right = left + 1;
  }
  const a = fields[left]!;
  const b = fields[right]!;
  return {
    pattern: `${left},${right}:` + key.slice(0, a.start) + "0" +
      key.slice(a.end, b.start) + "0" + key.slice(b.end),
    first: a.value,
    serial: b.value,
  };
}

// RenderManager issues d + a base-36 serial. Other valid Domain IDs,
// including padded, uppercase and arbitrarily large ones, remain opaque.
function splitDomainId(key: string) {
  if (key[0] !== "d" || key.length > 12) return;
  const serial = Number.parseInt(key.slice(1), 36);
  if (Number.isSafeInteger(serial) && serial > 0 && key === "d" + serial.toString(36)) {
    return { pattern: "d", first: 0, serial };
  }
}

function contains(run: Run, first: number, serial: number): boolean {
  const offset = first - run.first;
  if (run.step === 0) {
    // A fixed first field with a serial advancing between removals.
    const delta = serial - run.serial;
    const within = delta % run.advance;
    return offset === 0 && delta >= 0 && within < run.width &&
      delta - within <= run.advance * run.repeats;
  }
  if (offset < 0 || offset > run.step * run.repeats || offset % run.step !== 0) return false;
  const delta = serial - run.serial - (offset / run.step) * run.advance;
  return delta >= 0 && delta < run.width;
}

function record(runs: Run[], row: Row, width: number): boolean {
  const { first, serial } = row;
  for (const run of runs) {
    if (!run.repeats || run.width !== width) continue;
    const next = run.repeats + 1;
    if (first - run.first === next * run.step && serial - run.serial === next * run.advance) {
      run.repeats = next;
      return true;
    }
  }
  // Short bursts can belong to interleaved progressions. For example,
  // 1,2,3,6,7,8,... should become three runs of step 5, not one run per
  // burst. Fold only rows we actually found, in their observed order.
  for (let i = runs.length - 1; i >= observationsPerRun - 2; i--) {
    const previous = runs[i]!;
    if (previous.repeats || previous.width !== width || previous.first > first) continue;
    const step = first - previous.first;
    const advance = serial - previous.serial;
    if (step === 0 && advance < width) continue;
    // Two varying counters can look aligned until a slot rotation wraps
    // or a serial skips between batches. Observe one more row before
    // committing such a diagonal, even for nonconsecutive observations.
    const required = step !== 0 && advance !== 0 ? observationsPerRun + 1 : observationsPerRun;
    const matched = [i];
    for (let j = i - 1; j >= 0; j--) {
      const start = runs[j]!;
      if (start.repeats || start.width !== width) continue;
      const distance = matched.length + 1;
      if (first - start.first !== distance * step || serial - start.serial !== distance * advance) continue;
      if (distance < required - 1) {
        matched.push(j);
        continue;
      }
      start.step = step;
      start.advance = advance;
      start.repeats = distance;
      for (const index of matched) runs.splice(index, 1);
      return true;
    }
  }
  if (runs.length >= maxRunsPerPattern) return false;
  runs.push({ first, serial, width, step: 1, advance: 0, repeats: 0 });
  return true;
}

export class RenderKeyHistory {
  private readonly literals = new Set<string>();
  private readonly patterns = new Map<string, Pattern>();
  private readonly references: References = new Map();

  constructor(private readonly splitKey = split) {}

  static domainIds(): RenderKeyHistory {
    return new RenderKeyHistory(splitDomainId);
  }

  has(key: string): boolean {
    if (this.literals.has(key)) return true;
    if (!this.patterns.size) return false;
    const row = this.splitKey(key, this.references, false);
    if (!row) return false;
    const pattern = this.patterns.get(row.pattern);
    if (!pattern) return false;
    for (const run of pattern.runs) if (contains(run, row.first, row.serial)) return true;
    if (pattern.columns) {
      for (const run of pattern.columns) if (contains(run, row.serial, row.first)) return true;
    }
    const slot = pattern.slots?.get(row.first);
    if (slot) for (const run of slot) if (contains(run, row.first, row.serial)) return true;
    return false;
  }

  // Called only at commit, with detached and validated keys. A snapshot
  // supplies the new live index; a staged patch already knows its removals.
  consume(keys: Iterable<string>, live?: ReadonlyMap<string, unknown>): void {
    const groups = new Map<string, (Row & { key: string })[]>();
    for (const key of keys) {
      if (live?.has(key)) continue;
      const row = this.splitKey(key, this.references, true);
      if (!row) {
        this.literals.add(key);
        continue;
      }
      const group = groups.get(row.pattern);
      const point = { key, first: row.first, serial: row.serial };
      if (group) group.push(point);
      else groups.set(row.pattern, [point]);
    }
    for (const [name, group] of groups) {
      let pattern = this.patterns.get(name);
      if (!pattern) {
        pattern = { runs: [] };
        this.patterns.set(name, pattern);
      }
      // A subtree may be visited in either order. Merge only consecutive
      // serials of the very same row, never its unobserved interior holes.
      if (group.length > 1) group.sort((a, b) => a.first - b.first || a.serial - b.serial);
      // A batch of "slot:visit" keys is a column. Transpose a dense
      // column into one row. Index sparse slots separately so they don't
      // compete for the same bounded run search. Later edits can arrive
      // in any grouping: membership checks all representations.
      const head = group[0]!;
      const bySlot = head.first !== group[group.length - 1]!.first &&
        group.every(point => point.serial === head.serial);
      if (bySlot && group.every((point, index) => point.first - head.first === index)) {
        const transposed = { first: head.serial, serial: head.first };
        if (record(pattern.columns ??= [], transposed, group.length)) continue;
      }
      for (let i = 0; i < group.length;) {
        const row = group[i]!;
        let runs = pattern.runs;
        if (bySlot) {
          const slots = pattern.slots ??= new Map();
          const existing = slots.get(row.first);
          runs = existing ?? [];
          if (!existing) slots.set(row.first, runs);
        }
        let end = i + 1;
        while (end < group.length && group[end]!.first === row.first &&
          group[end]!.serial - row.serial === end - i) end++;
        if (!record(runs, row, end - i)) {
          for (let j = i; j < end; j++) this.literals.add(group[j]!.key);
        }
        i = end;
      }
    }
  }

  clear(): void {
    this.literals.clear();
    this.patterns.clear();
    this.references.clear();
  }
}
