import { WASM } from "./kernel-wasm.ts";

/** Operation numbers; they match `call` in kernel/src/lib.rs. */
const OP = { add: 1, remove: 2, vector: 3, search: 4, nearest: 5, lookalikes: 6, competing: 7, versioned: 8, topic: 9, name: 10, saveSearch: 11, loadSearch: 12 } as const;
/** The audience of an entry with nothing in force, as in kernel/src/index.rs. */
const NOBODY = 2 ** 32 - 1;
type Exports = { memory: WebAssembly.Memory; reserve(n: number): number; call(op: number): number; reply_len(): number };
const isKernel = (x: WebAssembly.Exports): x is WebAssembly.Exports & Exports => x.memory instanceof WebAssembly.Memory && ["reserve", "call", "reply_len"].every((f) => typeof x[f] === "function");
export type Doc = { audience: number; space: number; kind: number; head: string; body: string; claim?: string };
export type Scope = { audiences: number[]; spaces: number[] };
export type Hit = { doc: number; score: number };

let compiled: WebAssembly.Module | undefined;
const utf8 = new TextEncoder(), text = new TextDecoder();
const ND = /\p{Nd}/u;
/** The value of a digit in any script. Each script's ten digits sit side by side. */
const digitOf = (d: string) => { const c = d.codePointAt(0)!; let z = c; while (z > c - 9 && ND.test(String.fromCodePoint(z - 1))) z--; return String(c - z); };
/** One form for text that looks the same: no accents, invisible characters, full-width letters or other scripts' digits. */
const fold = (s: string) => /^[\x00-\x7f]*$/.test(s) ? s : s.normalize("NFKD").replace(/[\u0300-\u036f\p{Default_Ignorable_Code_Point}]+/gu, "").replace(/(?![0-9])\p{Nd}/gu, digitOf).normalize("NFC");

/** Where a request starts. Shared, since each is copied into the kernel before the next is written; one that outgrows it gets its own. */
const START = new Uint8Array(1024);
/** A request being written: little-endian numbers and length-prefixed text. */
class Request {
  buf = START; at = 0; #view = new DataView(this.buf.buffer);
  #room(n: number) { if (this.at + n > this.buf.length) { const b = new Uint8Array(Math.max(this.buf.length * 2, this.at + n)); b.set(this.buf); this.buf = b; this.#view = new DataView(b.buffer); } }
  num(n: number) { this.#room(4); this.#view.setUint32(this.at, n, true); this.at += 4; return this; }
  float(n: number) { this.#room(4); this.#view.setFloat32(this.at, n, true); this.at += 4; return this; }
  text(s: string) { this.#room(4 + s.length * 3); const { written } = utf8.encodeInto(s, this.buf.subarray(this.at + 4)); this.num(written); this.at += written; return this; }
  nums(v: ArrayLike<number>) { this.num(v.length); for (let i = 0; i < v.length; i++) this.num(v[i]!); return this; }
  floats(v: Float32Array) { this.num(v.length); this.#room(v.length * 4); this.buf.set(new Uint8Array(v.buffer, v.byteOffset, v.byteLength), this.at); this.at += v.byteLength; return this; }
  scope(s: Scope) { return this.nums(s.audiences).nums(s.spaces); }
}

/** One search index in WebAssembly. Memory is freed when the object is collected. */
export class Kernel {
  #x: Exports;
  /** Set once an operation failed, which leaves its memory in an unknown state. Make a new one. */
  dead = false;
  constructor() {
    compiled ??= new WebAssembly.Module(Buffer.from(WASM, "base64"));
    const x = new WebAssembly.Instance(compiled).exports;
    if (!isKernel(x)) throw new Error("the compiled kernel does not fit this code; run npm run build:kernel");
    this.#x = x;
  }
  #call(op: number, r: { buf: Uint8Array; at: number }): DataView {
    try {
      const to = this.#x.reserve(r.at);
      new Uint8Array(this.#x.memory.buffer).set(r.buf.subarray(0, r.at), to >>> 0);
      const from = this.#x.call(op) >>> 0;
      return new DataView(this.#x.memory.buffer, from, this.#x.reply_len());
    } catch (e) { this.dead = true; throw e; }
  }
  #hits(v: DataView): Hit[] { return Array.from({ length: v.getUint32(0, true) }, (_, i) => ({ doc: v.getUint32(4 + i * 8, true), score: v.getFloat32(8 + i * 8, true) })); }
  #text(v: DataView) { return text.decode(new Uint8Array(v.buffer, v.byteOffset + 4, v.getUint32(0, true))); }

  add(docs: Doc[]): number[] {
    const r = new Request().num(docs.length);
    for (const d of docs) r.num(d.audience).num(d.space).num(d.kind).text(fold(d.head)).text(fold(d.body)).text(fold(d.claim ?? ""));
    const v = this.#call(OP.add, r);
    return docs.map((_, i) => v.getUint32(i * 4, true));
  }
  /** What documents are about, for `lookalikes` and `competing`, the number of the entry each belongs to, and the audience of what that entry says now (none before it starts). May come any time after they were added. No claim takes the name away. */
  name(docs: { doc: number; kind: number; entry: number; shown?: number; claim: string }[]) {
    const r = new Request().num(docs.length);
    for (const d of docs) r.num(d.doc).num(d.kind).num(d.entry).num(d.shown ?? NOBODY).text(fold(d.claim));
    this.#call(OP.name, r);
  }
  remove(docs: number[]) { this.#call(OP.remove, new Request().nums(docs)); }
  setVector(doc: number, v: Float32Array) { this.#call(OP.vector, new Request().num(doc).floats(v)); }
  /** Copy the lexical index. Only plain documents numbered from zero in scope 0/0 qualify. Otherwise returns no bytes. */
  saveSearch(): Uint8Array {
    const v = this.#call(OP.saveSearch, new Request());
    return new Uint8Array(v.buffer, v.byteOffset, v.byteLength).slice();
  }
  /** Replace the index with a host-verified copy. Invalid data leaves the index empty. */
  loadSearch(data: Uint8Array): boolean {
    return this.#call(OP.loadSearch, { buf: data, at: data.byteLength }).getUint32(0, true) === 1;
  }
  search(query: string, scope: Scope, limit: number, prefixes = false) { return this.#hits(this.#call(OP.search, new Request().num(limit).num(+prefixes).scope(scope).text(fold(query)))); }
  nearest(v: Float32Array, scope: Scope, limit: number, floor: number) { return this.#hits(this.#call(OP.nearest, new Request().num(limit).float(floor).scope(scope).floats(v))); }
  /** Existing entries whose name says the same thing as `claim`, closest first: all that `scope` may read, so leave out what does not count before stopping at a few. How rare a word is counts the names in `scope` alone. */
  lookalikes(scope: Scope, space: number, kind: number, claim: string, threshold: number) { return this.#hits(this.#call(OP.lookalikes, new Request().num(space).num(kind).float(threshold).scope(scope).text(fold(claim)))); }
  /** Pairs of entries that say the same thing to `scope`, closest first: `limit` of them and all that tie with the last. `stopped` means there are more than `total`. */
  competing(scope: Scope, threshold: number, limit: number): { total: number; stopped: boolean; pairs: [number, number, number][] } {
    const v = this.#call(OP.competing, new Request().float(threshold).num(limit).scope(scope));
    return { total: v.getUint32(0, true), stopped: v.getUint32(4, true) === 1, pairs: Array.from({ length: v.getUint32(8, true) }, (_, i) => [v.getUint32(12 + i * 12, true), v.getUint32(16 + i * 12, true), v.getFloat32(20 + i * 12, true)]) };
  }
  versioned(name: string, key: boolean, dates: boolean, allowed: string[]): string {
    const r = new Request().num(key ? 1 : 0).num(dates ? 1 : 0).text(fold(name)).num(allowed.length);
    for (const a of allowed) r.text(fold(a));
    return this.#text(this.#call(OP.versioned, r));
  }
  topic(name: string): string { return this.#text(this.#call(OP.topic, new Request().text(fold(name)))); }
}

let shared: Kernel | undefined;
const tool = () => shared && !shared.dead ? shared : shared = new Kernel();
/** The part of a name that is really a version or a date, or "" when the name is clean. */
export const versionIn = (name: string, o: { key?: boolean; dates?: boolean; allow?: string[] } = {}) => tool().versioned(name, o.key ?? false, o.dates ?? true, o.allow ?? []);
/** One spelling for names that differ only in separators, case or plural: returns.window and return-windows. */
export const topicOf = (name: string) => tool().topic(name);
