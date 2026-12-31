import { JsonTextSyntaxError } from "./errors.js";
import { assertParsedWireValues } from "./json-text.js";
import type { JsonValue } from "./json-value.js";

interface Container {
  readonly value: Record<string, JsonValue> | JsonValue[];
  phase: "first" | "next" | "colon" | "value" | "done";
  key?: string;
}

// A physical chunk can end anywhere, even inside an escape or surrogate
// pair. Keep only the current scalar text and the in-progress JSON tree.
// The result remains private until both framing and grammar are complete.
export class JsonStreamReader {
  private readonly stack: Container[] = [];
  private root: JsonValue | undefined;
  private scalar = "";
  private quoted = false;
  private escaped = false;
  private hexDigits = 0;
  private readonly stringPieces: string[] = [];

  constructor(private readonly visitString?: (text: string) => void) {}

  push(chunk: string): void {
    if (typeof chunk !== "string") this.invalid();
    let start = 0;
    for (let i = 0; i < chunk.length; i++) {
      const char = chunk[i]!;
      if (this.quoted) {
        if (this.hexDigits) this.hexDigits--;
        else if (this.escaped) {
          this.escaped = false;
          if (char === "u") this.hexDigits = 4;
        }
        else if (char === "\\") this.escaped = true;
        else if (char === '"') this.quoted = false;
        if (this.quoted && !this.escaped && !this.hexDigits &&
            this.scalar.length + i - start >= 64 * 1024) {
          // Decode complete escape sequences before the encoded string can
          // exceed the engine's string range. Unicode checks visit the result.
          const raw = this.scalar + chunk.slice(start, i + 1) + '"';
          try { this.stringPieces.push(JSON.parse(raw) as string); }
          catch { this.invalid(); }
          start = i + 1;
          this.scalar = '"';
        }
        continue;
      }
      if (char === '"') {
        this.quoted = true;
        continue;
      }
      if (!"{}[],:".includes(char)) continue;
      this.scalar += chunk.slice(start, i);
      this.flush();
      start = i + 1;
      const parent = this.stack.at(-1);
      if (char === "[" || char === "{") {
        const value = char === "[" ? [] : {};
        this.accept(value);
        this.stack.push({ value, phase: "first" });
      } else if (char === "]" || char === "}") {
        if (!parent || (parent.phase !== "first" && parent.phase !== "done") ||
            Array.isArray(parent.value) !== (char === "]")) this.invalid();
        this.stack.pop();
      } else if (char === ",") {
        if (parent?.phase !== "done") this.invalid();
        parent.phase = "next";
      } else {
        if (parent?.phase !== "colon") this.invalid();
        parent.phase = "value";
      }
    }
    this.scalar += chunk.slice(start);
  }

  finish(): JsonValue {
    this.flush();
    if (this.stack.length || this.quoted || this.root === undefined) this.invalid();
    assertParsedWireValues(this.root, this.visitString);
    return this.root;
  }

  private flush(): void {
    // Match JSON.parse source semantics. Repeated keys replace earlier
    // members, so representation checks apply only to the completed tree.
    if (/[^\x20\t\r\n]/u.test(this.scalar)) {
      let value: JsonValue;
      try { value = JSON.parse(this.scalar) as JsonValue; }
      catch { this.invalid(); }
      if (this.stringPieces.length) {
        if (typeof value !== "string") this.invalid();
        this.stringPieces.push(value);
        value = this.stringPieces.join("");
        this.stringPieces.length = 0;
      }
      this.accept(value);
    }
    this.scalar = "";
  }

  private accept(value: JsonValue): void {
    const parent = this.stack.at(-1);
    if (!parent) {
      if (this.root !== undefined) this.invalid();
      this.root = value;
      return;
    }
    if (parent.phase === "first" || parent.phase === "next") {
      if (Array.isArray(parent.value)) {
        parent.value.push(value);
      } else {
        if (typeof value !== "string") this.invalid();
        parent.key = value;
        parent.phase = "colon";
        return;
      }
    } else if (parent.phase === "value") {
      Object.defineProperty(parent.value, parent.key!, {
        value, enumerable: true, writable: true, configurable: true,
      });
    } else this.invalid();
    parent.phase = "done";
  }

  private invalid(): never { throw new JsonTextSyntaxError(); }
}
