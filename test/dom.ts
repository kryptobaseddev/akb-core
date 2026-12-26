// As much of a page as ui/review.js uses, so its behaviour can be tested without a browser. It follows the rules those tests
// rest on: what is taken out of the page or disabled loses focus, and only what can hold focus gets it. It draws nothing.
type Kid = El | string;
type Handler = (e: { currentTarget: El; preventDefault(): void }) => void;
let focused: El | undefined;

export class El {
  tag: string; kids: Kid[] = []; parent: El | undefined; shadowRoot: El | undefined;
  attributes = new Map<string, string>(); handlers = new Map<string, Handler[]>();
  className = ""; type = ""; name = ""; value = ""; title = ""; role: string | null = null; dateTime = ""; id = "";
  rows = 0; maxLength = -1; tabIndex: number | undefined; #disabled = false; spellcheck = true; autocapitalize = "";
  constructor(tag = "") { this.tag = tag; }

  /** What had focus when it was disabled does not have it back when it is enabled again. */
  get disabled() { return this.#disabled; }
  set disabled(v: boolean) { this.#disabled = v; if (v && focused === this) focused = undefined; }
  get firstChild() { return this.kids[0] ?? null; }
  get children() { return this.kids.filter((k) => typeof k !== "string"); }
  get textContent(): string { return this.kids.map((k) => typeof k === "string" ? k : k.textContent).join(""); }
  set textContent(t: string) { this.replaceChildren(t); }
  get activeElement() { return focused && this.contains(focused) ? focused : null; }

  contains(e: El | null | undefined) { for (let x = e; x; x = x.parent) if (x === this) return true; return false; }
  append(...kids: Kid[]) { for (const k of kids) { if (typeof k !== "string") { k.remove(); k.parent = this; } this.kids.push(k); } }
  replaceChildren(...kids: Kid[]) { for (const k of this.children) k.remove(); this.kids = []; this.append(...kids); }
  replaceWith(...kids: Kid[]) { const p = this.parent; if (!p) return; const at = p.kids.indexOf(this), after = p.kids.slice(at + 1); if (focused && this.contains(focused)) focused = undefined; this.parent = undefined; p.kids = p.kids.slice(0, at); p.append(...kids); p.kids.push(...after); }
  remove() { if (focused && this.contains(focused)) focused = undefined; if (this.parent) this.parent.kids = this.parent.kids.filter((k) => k !== this); this.parent = undefined; }

  setAttribute(k: string, v: unknown) { this.attributes.set(k, String(v)); }
  getAttribute(k: string) { return this.attributes.get(k) ?? null; }
  hasAttribute(k: string) { return this.attributes.has(k); }
  removeAttribute(k: string) { this.attributes.delete(k); }
  attachShadow() { return this.shadowRoot = new El("#root"); }

  /** Knows a tag, or [role=x]. */
  querySelectorAll(what: string): El[] { const role = /^\[role=(\w+)\]$/.exec(what)?.[1]; return this.children.flatMap((k) => [...(role ? k.role === role : k.tag === what) ? [k] : [], ...k.querySelectorAll(what)]); }
  querySelector(what: string) { return this.querySelectorAll(what)[0] ?? null; }

  addEventListener(what: string, f: Handler) { this.handlers.set(what, [...this.handlers.get(what) ?? [], f]); }
  #fire(what: string) { for (const f of this.handlers.get(what) ?? []) f({ currentTarget: this, preventDefault() {} }); }
  focus() { if (!this.disabled && (this.tabIndex !== undefined || ["button", "input", "textarea"].includes(this.tag))) focused = this; }
  /** Enter on a button: it has focus first, and sends its form when it is made for that. */
  press() {
    if (this.disabled) throw new Error(`"${this.textContent}" is disabled`);
    this.focus(); this.#fire("click");
    if (this.type === "submit") { let f = this.parent; while (f && f.tag !== "form") f = f.parent; f?.#fire("submit"); }
  }
}

/** The element of ui/review.js on this stand-in, asking its server through `request`. */
export async function screenOn(src: string, request: (url: string, init?: RequestInit) => Promise<Response>) {
  Object.assign(globalThis, { HTMLElement: El, CSSStyleSheet: class { replaceSync() {} }, document: { createElement: (tag: string) => new El(tag) } });
  // Another address, so this is a fresh copy that finds a page, whoever loaded the file before.
  const { AkbReviewElement } = await import(new URL("../ui/review.js?page", import.meta.url).href) as { AkbReviewElement: new () => El & { request: typeof request; connectedCallback(): void } };
  const el = new AkbReviewElement();
  el.setAttribute("src", src); el.request = request; el.connectedCallback();
  const root = el.shadowRoot!;
  /** Waits until this holds, and gives it. */
  const until = async <T>(what: string, find: () => T | null | undefined | false): Promise<T> => {
    for (const end = Date.now() + 10_000; Date.now() < end; await new Promise((r) => setTimeout(r, 1))) { const x = find(); if (x) return x; }
    throw new Error(`${what} never came; the screen says: ${root.textContent}`);
  };
  const button = (name: string | RegExp) => root.querySelectorAll("button").find((b) => typeof name === "string" ? b.textContent === name : name.test(b.textContent));
  return { root, until, button, text: () => root.textContent,
    says: (t: string) => until(`"${t}"`, () => root.textContent.includes(t)),
    press: async (name: string | RegExp) => (await until(`the button ${name}`, () => button(name))).press(),
    /** What has focus, or null when it was lost. */ focus: () => root.activeElement };
}
export const leave = () => { focused = undefined; for (const k of ["HTMLElement", "CSSStyleSheet", "document"]) Reflect.deleteProperty(globalThis, k); };
