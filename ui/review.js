// <akb-review src="/knowledge">: the review screen as one element, for any page or framework. No dependencies.
// Text from the knowledge base only ever becomes text nodes, never markup.
const css = `
:host { --ink: #1d2126; --soft: #59626d; --line: #d9dde2; --page: #f4f5f7; --card: #fff; --act: #1f5fbf; --act-ink: #fff; --add: #e3f4e6; --add-ink: #14532d; --cut: #fbe6e4; --cut-ink: #8a1c13; --warn: #fdf3d7; --warn-ink: #6b4700;
  display: block; color: var(--ink); background: var(--page); font: 16px/1.5 system-ui, sans-serif; }
@media (prefers-color-scheme: dark) { :host { --ink: #e8eaed; --soft: #a7afb9; --line: #3a4048; --page: #16181b; --card: #1f2226; --act: #8ab4f8; --act-ink: #10141a; --add: #17351f; --add-ink: #a9e5b8; --cut: #43201d; --cut-ink: #ffb9b1; --warn: #3b3015; --warn-ink: #f3d889; } }
:host([page]) { min-height: 100dvh; }
* { box-sizing: border-box; }
.wrap { max-width: 56rem; margin: 0 auto; padding: 1rem; }
nav { display: flex; flex-wrap: wrap; gap: .25rem; border-bottom: 1px solid var(--line); margin-bottom: 1rem; }
nav button { border: 0; border-bottom: 3px solid transparent; border-radius: 0; background: none; color: var(--soft); padding: .5rem .75rem; }
nav button[aria-current] { color: var(--ink); border-color: var(--act); font-weight: 600; }
button, input, textarea { font: inherit; color: inherit; }
button { min-height: 2.75rem; padding: .4rem 1rem; border: 1px solid var(--line); border-radius: .4rem; background: var(--card); cursor: pointer; }
button.go { background: var(--act); border-color: var(--act); color: var(--act-ink); font-weight: 600; }
button.link { min-height: 1.5rem; padding: 0; border: 0; background: none; color: var(--act); text-decoration: underline; text-align: left; overflow-wrap: anywhere; }
button[disabled] { opacity: .6; cursor: progress; }
:focus-visible { outline: 3px solid var(--act); outline-offset: 2px; }
[tabindex="-1"]:focus { outline: none; }
.card { background: var(--card); border: 1px solid var(--line); border-radius: .6rem; padding: 1rem; margin: 0 0 1rem; }
h1, h2, h3 { font-size: 1.15rem; line-height: 1.3; margin: 0 0 .25rem; overflow-wrap: anywhere; }
h1 { font-size: 1.35rem; } h3 { font-size: 1rem; }
p { margin: .25rem 0; overflow-wrap: anywhere; }
.soft { color: var(--soft); }
.tag { display: inline-block; padding: 0 .5rem; border: 1px solid var(--line); border-radius: 1rem; font-size: .875rem; color: var(--soft); }
.tag.public, .note { background: var(--warn); color: var(--warn-ink); border-color: transparent; }
.note { padding: .5rem .75rem; border-radius: .4rem; margin: .5rem 0; }
.entry { border-top: 1px solid var(--line); margin-top: .75rem; padding-top: .75rem; }
dl { margin: .5rem 0; }
dt { color: var(--soft); font-size: .875rem; margin-top: .5rem; }
dd { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.long { max-height: 24rem; overflow: auto; border: 1px solid var(--line); border-radius: .4rem; padding: .5rem; }
del { background: var(--cut); color: var(--cut-ink); } ins { background: var(--add); color: var(--add-ink); } del + ins { margin-left: .2em; }
.acts { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem; margin-top: 1rem; }
label { display: block; margin-top: .75rem; } textarea, input { width: 100%; padding: .5rem; border: 1px solid var(--soft); border-radius: .4rem; background: var(--card); }
form.find { display: flex; gap: .5rem; align-items: end; margin-bottom: 1rem; } form.find label { flex: 1; margin: 0; }
summary { color: var(--act); cursor: pointer; padding: .25rem 0; } .line { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
ul { margin: .25rem 0; padding-left: 1.25rem; }
`;
const h = (tag, props, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) if (k.startsWith("on")) e.addEventListener(k.slice(2), v); else if (k in e && k !== "list") e[k] = v; else if (v !== false && v !== undefined) e.setAttribute(k, v);
  e.append(...kids.flat(9).filter((x) => x !== null && x !== undefined && x !== false));
  return e;
};
const when = (t) => h("time", { dateTime: t, title: t }, new Date(t).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }));
const many = (n, one, more = `${one}s`) => `${n} ${n === 1 ? one : more}`;

/** A key with its space, unless that is the shared one. */
const nameOf = (x) => x.space === "main" ? x.key : `${x.space}/${x.key}`;

/** How far one comparison goes before it gives up: places looked at in all, and changes in one text. Enough for the longest text an entry may have, and never a page that hangs. */
const WORK = 3e7, CHANGES = 2000;
/** Unchanged lines kept in sight beside a change, the rest of its own line among them, and how many more there must be before they fold. */
const BESIDE = 3, FOLDS = 4;
/** A text longer than this scrolls in a box of its own. */
const LONG = 1500;
const lines = (t) => t.match(/[^\n]*\n|[^\n]+/g) ?? [];

/** The shortest way from one list of pieces to another, after Myers. What would take too long comes back uncompared: both sides whole. */
function steps(a, b, work) {
  const out = [], put = (how, list) => { if (list.length) out.push({ how, text: list.join("") }); };
  let s = 0, e = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s++;
  while (e < a.length - s && e < b.length - s && a[a.length - 1 - e] === b[b.length - 1 - e]) e++;
  const x = a.slice(s, a.length - e), y = b.slice(s, b.length - e), n = x.length, m = y.length, end = () => { put("same", a.slice(a.length - e)); return out; };
  put("same", a.slice(0, s));
  if (!n || !m) { put("cut", x); put("add", y); return end(); }
  // Numbers compare faster than texts.
  const ids = new Map(), id = (t) => { let i = ids.get(t); if (i === undefined) ids.set(t, i = ids.size); return i; }, p = x.map(id), q = y.map(id);
  const most = Math.min(n + m, CHANGES), at = most + 1, far = new Int32Array(2 * most + 3), trail = [], down = (v, o, k, d) => k === -d || (k !== d && v[o + k - 1] < v[o + k + 1]);
  let met = false;
  for (let d = 0; d <= most && !met && work.left > 0; d++) {
    trail.push(far.slice(at - d, at + d + 1));
    for (let k = -d; k <= d && !met; k += 2) {
      const from = down(far, at, k, d) ? far[at + k + 1] : far[at + k - 1] + 1;
      let i = from;
      while (i < n && i - k < m && p[i] === q[i - k]) i++;
      far[at + k] = i; work.left -= i - from + 1; met = i >= n && i - k >= m;
    }
  }
  if (!met) { out.push({ how: "cut", text: x.join(""), whole: true }, { how: "add", text: y.join(""), whole: true }); return end(); }
  const back = [];
  let i = n, j = m;
  for (let d = trail.length - 1; d > 0; d--) {
    const v = trail[d], k = i - j, by = down(v, d, k, d), to = by ? v[d + k + 1] : v[d + k - 1], tj = to - (by ? k + 1 : k - 1);
    while (i > to && j > tj) { back.push(["same", x[--i]]); j--; }
    back.push(by ? ["add", y[--j]] : ["cut", x[--i]]);
  }
  while (i > 0) back.push(["same", x[--i]]);
  // Between two unchanged pieces, first what went and then what came.
  let cut = [], add = [], same = [];
  for (const [how, t] of back.reverse()) {
    if (how === "same") { put("cut", cut); put("add", add); cut = []; add = []; same.push(t); }
    else { put("same", same); same = []; (how === "cut" ? cut : add).push(t); }
  }
  put("same", same); put("cut", cut); put("add", add);
  return end();
}
/** What went and came: by line, and inside the lines that differ by word. A part marked whole was too different to compare. */
export function words(before, after) {
  const work = { left: WORK }, rows = steps(lines(before), lines(after), work), out = [];
  const put = (p) => { const last = out.at(-1); if (last?.how === p.how && !last.whole && !p.whole) last.text += p.text; else out.push({ ...p }); };
  for (let i = 0; i < rows.length; i++) {
    const p = rows[i], next = rows[i + 1];
    if (p.how === "cut" && next?.how === "add" && !p.whole) { steps(p.text.split(/(\s+)/), next.text.split(/(\s+)/), work).forEach(put); i++; }
    else put(p);
  }
  return out;
}
const opens = (name, text) => h("details", {}, h("summary", {}, name), h("span", {}, text));
/** An unchanged stretch: what stands beside a change stays, and the rest folds. */
function calm(text, first, last) {
  const all = lines(text), head = first ? 0 : BESIDE, tail = last ? 0 : BESIDE, n = all.length - head - tail;
  return n < FOLDS ? text : [all.slice(0, head).join(""), opens(many(n, "unchanged line"), all.slice(head, head + n).join("")), all.slice(head + n).join("")];
}
const changed = (parts) => parts.map((p, i) => p.how === "same" ? calm(p.text, i === 0, i === parts.length - 1)
  : p.whole ? [p.how === "cut" && h("p", { className: "note" }, "Too much differs here to mark each change. Compare the two yourself."), opens(p.how === "cut" ? "Before" : "After", p.text)]
  : h(p.how === "cut" ? "del" : "ins", {}, p.text));
function field(f, fresh) {
  const long = (f.before ?? "").length + (f.after ?? "").length > LONG;
  const body = fresh ? [f.after] : f.before === null ? [h("ins", {}, f.after)] : f.after === null ? [h("del", {}, f.before)] : changed(words(f.before, f.after));
  return [h("dt", {}, f.field), h("dd", {}, f.exact && !fresh && h("p", { className: "note" }, "These differ, but would read the same. Both are shown as they are stored."), long ? h("div", { className: "long", tabIndex: 0, role: "group", "aria-label": f.field }, body) : body)];
}
/** Says what the mark means, where one shows. */
const gone = (texts) => texts.some((t) => t?.includes("[unavailable]")) && h("p", { className: "note" }, "[unavailable] stands where a fact is gone, or is one you may not see.");
const fields = (list, fresh = false) => list.length ? [gone(list.flatMap((f) => [f.before, f.after])), h("dl", {}, list.map((f) => field(f, fresh)))] : null;
const WHAT = { create: "New", supersede: "Replacement", update: "Change", retire: "Remove", verify: "Confirm", schema: "Rules" };

const Base = globalThis.HTMLElement ?? class {};
export class AkbReviewElement extends Base {
  static observedAttributes = ["src"];
  /** Set this to send your own headers, such as a token: (url, init) => fetch(url, …). */
  request = (url, init) => fetch(url, init);
  #view = "pending"; #turn = 0; #main; #nav; #say; #count = null;

  connectedCallback() {
    if (this.shadowRoot) return;
    const root = this.attachShadow({ mode: "open" }), sheet = new CSSStyleSheet();
    sheet.replaceSync(css); root.adoptedStyleSheets = [sheet];
    if (this.hasAttribute("page")) { const s = new CSSStyleSheet(); s.replaceSync("body { margin: 0 }"); document.adoptedStyleSheets = [...document.adoptedStyleSheets, s]; }
    this.#nav = h("nav", { "aria-label": "Knowledge review" }); this.#main = h("div", { tabIndex: -1 }); this.#say = h("p", { role: "status", className: "soft" });
    root.append(h("div", { className: "wrap" }, h("h1", {}, "Knowledge review"), this.#nav, this.#say, this.#main));
    this.show("pending");
  }
  attributeChangedCallback(_, old) { if (this.shadowRoot && old !== null) this.show(this.#view); }

  async #call(path, body) {
    let r;
    try { r = await this.request(`${(this.getAttribute("src") ?? "").replace(/\/+$/, "")}/api/${path}`, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : { headers: { accept: "application/json" } }); }
    catch { throw new Error("The server cannot be reached. Check your connection and try again."); }
    const out = await r.json().catch(() => null);
    if (!r.ok) throw Object.assign(new Error(out?.error ?? `The server answered ${r.status}.`), { code: out?.code });
    if (!out) throw new Error("The answer did not come from the review server. You may need to sign in again.");
    return out;
  }
  #tabs() {
    const tabs = { pending: `Waiting${this.#count === null ? "" : ` (${this.#count})`}`, published: "Published", attention: "Needs attention", entry: "Look up" };
    // The buttons stay the same ones, so whoever pressed one with the keyboard is still on it.
    if (!this.#nav.firstChild) this.#nav.append(...Object.keys(tabs).map((k) => h("button", { type: "button", name: k, onclick: () => this.show(k) })));
    for (const b of this.#nav.children) { b.textContent = tabs[b.name]; if (b.name === this.#view) b.setAttribute("aria-current", "page"); else b.removeAttribute("aria-current"); }
  }
  /** Shows something else. Focus that was in what goes away moves to what comes, not to the top of the page. */
  #put(...nodes) { const held = this.#main.contains(this.shadowRoot.activeElement); this.#main.replaceChildren(...nodes); if (held) this.#main.focus(); }
  /** Shows one of: pending, published, attention, entry (with a key). */
  async show(view, key) {
    const turn = ++this.#turn;
    this.#view = view; this.#tabs(); this.#say.textContent = "Loading…"; this.#main.setAttribute("aria-busy", "true");
    try {
      const made = await this[`_${view}`](key);
      if (turn !== this.#turn) return; // the reader has moved on
      this.#put(...[made].flat(9).filter(Boolean)); this.#say.textContent = "";
    } catch (e) {
      if (turn !== this.#turn) return;
      this.#say.textContent = "";
      this.#put(h("div", { className: "card", role: "alert" }, h("p", {}, e.message), h("div", { className: "acts" }, h("button", { type: "button", onclick: () => this.show(view, key) }, "Try again"))));
    }
    this.#main.removeAttribute("aria-busy"); this.#tabs();
  }
  #link(citation) { return h("button", { type: "button", className: "link", onclick: () => this.show("entry", citation) }, citation); }
  #entries(list) {
    return list.map((c) => h("section", { className: "entry" },
      h("h3", {}, `${WHAT[c.op] ?? c.op}: `, c.op === "schema" ? c.key : c.op === "create" || c.op === "supersede" ? nameOf(c) : this.#link(nameOf(c))),
      c.op !== "schema" && h("p", { className: "soft" }, c.title !== c.key ? `${c.title} ` : "", h("span", { className: "tag" }, c.kind), " ", h("span", { className: `tag ${c.audience === "public" ? "public" : ""}` }, c.audience === "public" ? "Public: anyone can read this" : c.audience)),
      c.notes.map((n) => h("p", { className: "note" }, n)), fields(c.fields, c.op === "create" || c.op === "supersede"),
      c.affects.length > 0 && h("p", { className: "soft" }, "Also affects: ", c.affects.map((a, i) => [i ? ", " : "", this.#link(a)]))));
  }
  #run(c) { return c.run ? h("p", { className: "soft" }, `Part of the run ${c.run}.`) : null; }
  #sources(list) { return h("p", { className: "soft" }, list.length ? `Source: ${list.map((s) => `${s.type} ${s.ref}${s.quote ? ` “${s.quote}”` : ""}`).join("; ")}` : "No source given."); }
  /** Runs one action. The card says how it went, and the reader stays where they are. False when it can be tried again, "gone" when there is nothing left to act on. */
  async #do(card, button, path, body, done) {
    const all = [...card.querySelectorAll("button")];
    for (const b of all) b.disabled = true;
    card.querySelector("[role=alert]")?.remove();
    const end = (text) => { const out = h("p", { tabIndex: -1 }, text); card.replaceChildren(h("h2", {}, card.querySelector("h2")?.textContent ?? ""), out); out.focus(); };
    try { end(done(await this.#call(path, body))); return true; }
    catch (e) {
      if (e.code === "NOT_PENDING") { end(`Too late: ${e.message}.`); return "gone"; }
      if (e.code === "NOT_FOUND") { end("This is no longer there, or you may no longer see it."); return "gone"; }
      for (const b of all) b.disabled = false;
      card.append(h("p", { className: "note", role: "alert" }, e.message)); button.focus(); return false;
    }
  }
  /** A question that opens in place: why, then go or go back. */
  #ask(card, acts, { label, go, must, run }) {
    const input = h("textarea", { rows: 3, maxLength: 5000 }), send = h("button", { type: "submit", className: "go" }, go), form = h("form", { onsubmit: (e) => {
      e.preventDefault();
      if (must && !input.value.trim()) { input.setAttribute("aria-invalid", "true"); hint.textContent = "Write a reason first."; input.focus(); return; }
      run(input.value.trim(), send);
    } }), hint = h("span", { className: "soft", role: "status" });
    form.append(h("label", {}, label, input), hint, h("div", { className: "acts" }, send, h("button", { type: "button", onclick: () => { form.replaceWith(acts); acts.querySelector("button")?.focus(); } }, "Cancel")));
    acts.replaceWith(form); input.focus();
  }
  async _pending() {
    const { changes } = await this.#call("pending");
    this.#count = changes.length;
    if (!changes.length) return h("div", { className: "card" }, h("h2", {}, "Nothing is waiting for review"), h("p", { className: "soft" }, "Changes that need a person will show up here."));
    return changes.map((c) => {
      const card = h("article", { className: "card" }), left = c.reviews_needed - c.approved_by.length, count = () => { this.#count = Math.max(0, this.#count - 1); this.#tabs(); };
      const decide = async (button, decision, comment) => { const how = await this.#do(card, button, "review", { id: c.id, decision, comment }, (r) => { if (r.status !== "pending") count(); return r.status === "published" ? "Approved and published." : r.status === "rejected" ? "Rejected. The author will see your reason." : r.status === "stale" ? `Approved, but not published: ${r.why}` : `Approved. It still needs ${many(r.needed - r.approvals, "more approval")}.`; }); if (how === "gone") count(); };
      const acts = h("div", { className: "acts" });
      if (!c.barred) acts.append(h("button", { type: "button", className: "go", onclick: (e) => decide(e.currentTarget, "approve", "") }, "Approve"),
        h("button", { type: "button", onclick: () => this.#ask(card, acts, { label: "A note to keep with your approval.", go: "Approve", run: (note, b) => decide(b, "approve", note) }) }, "Approve with a note…"),
        h("button", { type: "button", onclick: () => this.#ask(card, acts, { label: "What is wrong with it? The author will see this.", go: "Reject", must: true, run: (why, b) => decide(b, "reject", why) }) }, "Reject…"));
      else {
        acts.append(h("p", { className: "soft" }, c.mine ? "You wrote this, so someone else has to review it." : c.barred === "you already reviewed this" ? "You have approved this. It still needs others." : `You cannot review this: ${c.barred}.`));
        if (c.mine) acts.append(h("button", { type: "button", onclick: async (e) => { if (await this.#do(card, e.currentTarget, "withdraw", { id: c.id }, () => "Taken back. Nothing was changed.")) count(); } }, "Take it back"));
      }
      card.append(h("h2", {}, c.reason), h("p", { className: "soft" }, `${c.author}, `, when(c.created_at), `. Needs ${many(left, "approval")}${c.review_by.length ? ` from ${c.review_by.join(" or ")}` : ""}${c.approved_by.length ? `; approved by ${c.approved_by.join(", ")}` : ""}.`), this.#sources(c.evidence), ...[this.#run(c)].filter(Boolean),
        ...c.rivals.length ? [h("p", { className: "note" }, `${c.rivals.length === 1 ? "Another waiting change touches" : `${c.rivals.length} other waiting changes touch`} the same entry: ${c.rivals.map((r) => `“${r.reason}” by ${r.author}`).join("; ")}. Compare them before you decide.`)] : [],
        ...this.#entries(c.entries), acts);
      return card;
    });
  }
  async _published(before) {
    const { changes, may_undo, next } = await this.#call(`published${before ? `?before=${before}` : ""}`);
    if (!changes.length) return h("div", { className: "card" }, h("h2", {}, before ? "Nothing older" : "Nothing published yet"));
    const cards = changes.map((c) => {
      const card = h("article", { className: "card" }), acts = h("div", { className: "acts" });
      if (c.undone) acts.append(h("span", { className: "tag" }, "Undone"));
      else if (may_undo && !c.erased && !c.entries.some((e) => e.op === "schema")) acts.append(h("button", { type: "button", onclick: () => this.#ask(card, acts, { label: "Why undo this? It puts back what was there before, and both stay in the history.", go: "Undo", must: true, run: (reason, b) => this.#do(card, b, "undo", { id: c.id, reason }, () => "Undone. What was there before is in force again.") }) }, "Undo…"));
      card.append(h("h2", {}, c.reason), h("p", { className: "soft" }, `${c.author}, `, when(c.at), c.approved_by.length ? `. Approved by ${c.approved_by.join(", ")}.` : ". Published without review."), this.#sources(c.evidence), ...[this.#run(c)].filter(Boolean), ...this.#entries(c.entries), acts);
      return card;
    });
    if (next) cards.push(h("button", { type: "button", onclick: async (e) => { const b = e.currentTarget; b.disabled = true; try { const more = [await this._published(next)].flat(); b.replaceWith(...more); more[0].tabIndex = -1; more[0].focus(); } catch (x) { b.disabled = false; b.focus(); this.#say.textContent = x.message; } } }, "Show older"));
    return cards;
  }
  async _attention() {
    const a = await this.#call("attention"), group = (title, why, items, total = items.length, atLeast = false) => items.length > 0 && h("section", { className: "card" }, h("h2", {}, `${title} (${total > items.length ? `${items.length} of ` : ""}${atLeast ? "at least " : ""}${total})`), h("p", { className: "soft" }, why), h("ul", {}, items.map((i) => h("li", {}, i))));
    const made = [
      a.reports.length > 0 && a.reports.map((r) => { const card = h("article", { className: "card" }); card.append(h("h2", {}, r.key ? ["Reported ", r.kind, ": ", this.#link(nameOf(r))] : "Something is missing"), h("p", {}, r.note), h("p", { className: "soft" }, `Reported by ${r.from}. Not verified.`), h("div", { className: "acts" }, h("button", { type: "button", onclick: (e) => this.#do(card, e.currentTarget, "settle", { id: r.id }, () => "Settled.") }, "Mark as settled"))); return card; }),
      group("May no longer hold", "What these rest on has changed since someone last confirmed them.", a.basis.map((b) => [this.#link(b.entry), " rests on ", b.changed.join(", ")])),
      group("Overdue for review", "Nobody has confirmed these for longer than their kind allows.", a.overdue.map((c) => this.#link(c))),
      group("Public but unchecked", "Anyone can read these, and no person has checked them.", a.unchecked.map((c) => this.#link(c))),
      group("Two homes for one topic?", "These read alike. If they are one topic, one should replace the other.", a.alike.map((p) => [this.#link(p.entries[0]), " and ", this.#link(p.entries[1])]), a.alike_total, a.alike_at_least),
      group("Ending soon", "These stop applying within 30 days, and nothing follows them.", a.ending.map((x) => [this.#link(x.citation), ` ends ${x.ends.slice(0, 10)}`])),
      group("Your rejected changes", "What the reviewer said.", a.rejected.map((r) => `${r.reason}: ${r.comment || "no reason given"} (${r.by})`)),
      group("Your overtaken changes", "The entry changed before these were approved.", a.stale.map((s) => `${s.reason}: ${s.why ?? ""}`)),
    ].flat().filter(Boolean);
    return made.length ? made : h("div", { className: "card" }, h("h2", {}, "Nothing needs attention"));
  }
  async _entry(key) {
    const input = h("input", { type: "text", value: key ?? "", autocapitalize: "none", spellcheck: false, name: "key" });
    const find = h("form", { className: "find", onsubmit: (e) => { e.preventDefault(); if (input.value.trim()) this.show("entry", input.value.trim()); } }, h("label", {}, "Name or words", input), h("button", { type: "submit", className: "go" }, "Find"));
    if (!key) return find;
    let e;
    try { e = await this.#call(`find?words=${encodeURIComponent(key)}`); } catch (x) { return [find, h("div", { className: "card", role: "alert" }, h("p", {}, x.message))]; }
    if (e.matches) return [find, h("section", { className: "card" }, e.matches.length ? [h("h2", {}, "Closest matches"), e.more && h("p", { className: "soft" }, `These are the first ${e.matches.length}. Use more exact words, or the full name, to narrow it.`), gone(e.matches.map((m) => m.snippet)),
      h("ul", {}, e.matches.map((m) => h("li", {}, h("button", { type: "button", className: "link", onclick: () => this.show("entry", m.citation) }, m.title), h("p", { className: "soft" }, nameOf(m)), h("p", { className: "line" }, m.snippet))))]
      : h("p", {}, `Nothing you may see is called ${key} or matches it.`))];
    const n = e.entry;
    return [find, h("article", { className: "card" }, h("h2", {}, n ? `${n.title} (${n.citation})` : `${nameOf(e)} is not in force`),
      n && h("p", { className: "soft" }, h("span", { className: "tag" }, n.kind), " ", h("span", { className: `tag ${n.audience === "public" ? "public" : ""}` }, n.audience), " ", n.trust === "human" ? "Checked by a person." : "Not checked by a person."),
      e.reports.map((r) => h("p", { className: "note" }, `Reported ${r.kind} by ${r.by}, not verified: ${r.note}`)), n?.basis_changed.length > 0 && h("p", { className: "note" }, `What this rests on has changed: ${n.basis_changed.join(", ")}`),
      n && fields(n.fields, true), e.sources && this.#sources(e.sources), e.affects.length > 0 && h("p", { className: "soft" }, "Also affects: ", e.affects.map((a, i) => [i ? ", " : "", this.#link(a)]))),
      h("h2", {}, "History"), e.past.map((r, i) => h("article", { className: "card" }, h("h3", {}, `Version ${r.rev}, ${r.stands}`), h("p", { className: "soft" }, r.author ? `${r.author}, ` : "", when(r.at), r.approved_by.length ? `. Approved by ${r.approved_by.join(", ")}` : ""), r.reason && h("p", {}, r.reason), r.erased ? h("p", { className: "soft" }, "The text was erased.") : fields(r.fields, i === e.past.length - 1)))];
  }
}
if (globalThis.customElements && !customElements.get("akb-review")) customElements.define("akb-review", AkbReviewElement);
