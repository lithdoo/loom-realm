import { utf8ByteLength } from "./limits.js";
import { jsonTokens, parseJsonText } from "./json-text.js";
import { JsonStreamReader } from "./json-stream.js";
import type { JsonValue } from "./json-value.js";

// No dependency on a particular platform or carrier implementation.
interface Carrier<T, Closed> {
  send(message: T): Promise<void>;
  messages(): AsyncIterable<T>;
  readonly closed: Promise<Closed>;
  close(): Promise<void>;
}

interface Reader<T> {
  push(part: string): void;
  finish(): T;
}

const PREFIX = "\x1eLR1:";
const UNITS = 128 * 1024;

function* chunks(tokens: Iterable<string>): Generator<string> {
  let part = "";
  for (const token of tokens) {
    let pos = 0;
    while (pos < token.length) {
      if (part.length === UNITS) {
        yield part;
        part = "";
      }
      const end = Math.min(token.length, pos + UNITS - part.length);
      part += token.slice(pos, end);
      pos = end;
    }
  }
  yield part;
}

function channel<T, Closed>(
  raw: Carrier<string, Closed>,
  tokens: (value: T) => Iterable<string>,
  direct: (text: string) => T,
  reader: () => Reader<T>,
  mode: "text" | "json",
): Carrier<T, Closed> {
  let logical = Promise.resolve();
  let physical = Promise.resolve();
  let writing = 0;
  let interrupted: Error | undefined;
  let rejectWrite: ((cause: unknown) => void) | undefined;
  let endRead: (() => void) | undefined;
  let nextStream = 1;
  let receipt: { id: number; index: number; resolve(): void; reject(error: unknown): void } | undefined;
  let ended = false;
  let failure: unknown;
  let claimed = false;
  let pending = 0;
  let wake: (() => void) | undefined;
  const inbox: Array<{ value: T; bytes: number }> = [];
  let queuedBytes = 0;

  function interrupt(): void {
    if (interrupted) return;
    interrupted = new Error("Carrier closed during transfer");
    receipt?.reject(interrupted);
    receipt = undefined;
    // Preserve the evidence of an already accepted send or delivered unit.
    // A transport that reports closure without settling its pending I/O
    // must still release all callers and the frame reader.
    const reject = rejectWrite;
    const end = endRead;
    void Promise.resolve().then(() => { reject?.(interrupted); end?.(); });
  }

  function stop(error?: unknown): void {
    if (ended) return;
    ended = true;
    failure = error;
    interrupt();
    wake?.();
  }

  // ACK traffic must not wait behind the logical message it unblocks.
  function write(text: string): Promise<void> {
    const dispatch = () => {
      if (interrupted) throw failure ?? interrupted;
      return new Promise<void>((resolve, reject) => {
        rejectWrite = reject;
        raw.send(text).then(resolve, reject);
      });
    };
    let sent: Promise<void>;
    try { sent = writing ? physical.then(dispatch) : dispatch(); }
    catch (error) { return Promise.reject(error); }
    writing += 1;
    const done = () => { writing -= 1; rejectWrite = undefined; };
    physical = sent.then(done, done);
    return sent;
  }

  async function transmit(value: T): Promise<void> {
    if (interrupted) throw failure ?? interrupted;
    const parts = chunks(tokens(value));
    let current = parts.next().value as string;
    let next = parts.next();
    if (next.done && !current.startsWith(PREFIX)) return write(current);
    const id = nextStream++;
    if (!Number.isSafeInteger(id)) throw new Error("Physical stream identity exhausted");
    for (let index = 0; ; index++) {
      const last = !!next.done;
      const unit = PREFIX + JSON.stringify([id, index, last, current]);
      if (last) return write(unit);
      const ack = new Promise<void>((resolve, reject) => { receipt = { id, index, resolve, reject }; });
      await Promise.all([write(unit), ack]);
      current = next.value as string;
      next = parts.next();
    }
  }

  function deliver(value: T, bytes: number): void {
    // Only completed messages waiting behind a busy consumer count as
    // backlog. One idle transfer may be arbitrarily larger than the window.
    const countWindow = mode === "text" ? 64 : 128;
    const byteWindow = mode === "text" ? 1024 * 1024 : 32 * 1024 * 1024;
    if (inbox.length && (inbox.length >= countWindow || queuedBytes + bytes > byteWindow)) {
      throw new Error("Framed carrier receiver stalled");
    }
    inbox.push({ value, bytes });
    queuedBytes += bytes;
    wake?.();
  }

  async function receive(): Promise<void> {
    let incoming: { id: number; index: number; bytes: number; sink: Reader<T> } | undefined;
    let previous = 0;
    const input = raw.messages()[Symbol.asyncIterator]();
    while (!ended) {
      // Drain already-buffered units on orderly close. Each wait has only
      // one cancellation hook, rather than racing every unit against closed.
      const unit = await new Promise<IteratorResult<string>>((resolve, reject) => {
        const end = () => resolve({ done: true, value: undefined });
        endRead = end;
        input.next().then(resolve, reject);
        if (interrupted) void Promise.resolve().then(end);
      });
      endRead = undefined;
      if (ended || unit.done) break;
      const text = unit.value;
      if (typeof text !== "string") throw new TypeError("Invalid physical message");
      if (!text.startsWith(PREFIX)) {
        if (incoming) throw new TypeError("Interleaved physical message");
        deliver(direct(text), utf8ByteLength(text));
        continue;
      }
      if (text.length > 6 * UNITS + 128) throw new TypeError("Invalid physical frame length");
      const frame = JSON.parse(text.slice(PREFIX.length)) as unknown;
      if (!Array.isArray(frame)) throw new TypeError("Invalid physical frame");
      const [id, index, last, part] = frame;
      if (frame.length === 2) {
        if (!receipt || receipt.id !== id || receipt.index !== index)
          throw new TypeError("Unexpected physical acknowledgment");
        receipt.resolve();
        receipt = undefined;
        continue;
      }
      if (frame.length !== 4 || !Number.isSafeInteger(id) || id <= previous ||
          !Number.isSafeInteger(index) || typeof last !== "boolean" ||
          typeof part !== "string" || !part.length || part.length > UNITS)
        throw new TypeError("Invalid physical frame");
      incoming ??= { id, index: 0, bytes: 0, sink: reader() };
      if (id !== incoming.id || index !== incoming.index++) throw new TypeError("Out-of-order physical frame");
      incoming.sink.push(part);
      incoming.bytes += utf8ByteLength(part);
      if (last) {
        deliver(incoming.sink.finish(), incoming.bytes);
        incoming = undefined;
        previous = id;
      } else {
        await write(PREFIX + JSON.stringify([id, index]));
      }
    }
    if (incoming) throw new TypeError("Truncated physical message");
    stop();
  }

  function abort(error: unknown): void {
    if (error === interrupted && interrupted) { stop(); return; }
    stop(error);
    void raw.close().catch(() => undefined);
  }
  // Service ACKs independently of application consumption in both directions.
  void receive().catch(abort);
  void raw.closed.then(interrupt, abort);

  return Object.freeze({
    closed: raw.closed,
    close: () => { stop(); return raw.close(); },
    send(value: T) {
      if (interrupted) return Promise.reject(failure ?? interrupted);
      // JSON clients bound in-flight correlations and servers await sends
      // per listener. A fan-out to live subscribers is not a stalled writer.
      if (mode === "text" && pending >= 256) return Promise.reject(new Error("Framed carrier writer stalled"));
      // A direct local send retains the underlying acceptance promise, so
      // an immediate peer close cannot overtake the hello response evidence.
      const directSend = mode === "text" && pending === 0 && typeof value === "string" &&
        value.length <= UNITS && !value.startsWith(PREFIX);
      const sent = directSend ? write(value) : logical.then(() => transmit(value));
      pending += 1;
      logical = sent.then(() => { pending -= 1; }, (error) => { pending -= 1; abort(error); });
      return sent;
    },
    async *messages() {
      if (claimed) throw new Error("Framed carrier already has a reader");
      claimed = true;
      for (;;) {
        const message = inbox.shift();
        if (message) {
          queuedBytes -= message.bytes;
          yield message.value;
        } else if (ended) {
          if (failure !== undefined) throw failure;
          return;
        } else {
          await new Promise<void>((resolve) => { wake = resolve; });
          wake = undefined;
        }
      }
    },
  });
}

/** Text carriers retain their existing API and direct small-message format. */
export function createFramedCarrier<C>(raw: Carrier<string, C>): Carrier<string, C> {
  return channel(raw, (text) => [text], (text) => text, () => {
    const parts: string[] = [];
    return { push(part: string) { parts.push(part); }, finish: () => parts.join("") };
  }, "text");
}

/** For immutable JSON snapshots, never build a whole serialized message. */
export function createFramedJsonChannel<C>(raw: Carrier<string, C>): Carrier<JsonValue, C> {
  return channel(raw, (value) => jsonTokens(value), parseJsonText, () => new JsonStreamReader(), "json");
}
