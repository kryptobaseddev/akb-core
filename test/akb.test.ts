import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { z } from "zod";
import { Akb, AkbError, Schema, defineKind, defineSchema, exportBundle, importBundle, readBundle, sqlite, writeFolder, type Actor, type CoreKinds, type Op } from "../src/index.ts";
import { DRIVERS, tmp } from "./drivers.ts";

const owner: Actor = { id: "olivia", kind: "human", roles: ["owner"], audience: "restricted", spaces: ["main", "market:*", "user:*", "agent:*"] };
const editor: Actor = { id: "ed", kind: "human", roles: ["editor"], audience: "internal", spaces: ["main"] };
const curator: Actor = { id: "curator", kind: "agent", audience: "internal", spaces: ["main", "agent:curator", "user:*"] };
const sms: Actor = { id: "sms", kind: "agent", audience: "internal", spaces: ["user:42", "main"] };
const web: Actor = { id: "web", kind: "agent", audience: "public", spaces: ["main"] };
const doc = [{ type: "document" as const, ref: "memo-1" }], chat = [{ type: "conversation" as const, ref: "c-1" }];
const fails = (code: string, p: Promise<unknown>) => assert.rejects(p, (e) => { assert.ok(e instanceof AkbError, String(e)); assert.equal(e.code, code, e.message); return true; });

for (const [name, make] of Object.entries(DRIVERS)) describe(name, () => {
  async function fresh(opts: object = {}) {
    let now = Date.parse("2026-10-16T17:00:00Z");
    const kb = await Akb.open(await make(), { clock: () => new Date(now), ...opts });
    const tick = (days = 0) => { now += days * 864e5 + 1000; };
    const put = async (...ops: Op[]) => { tick(); return kb.submit(owner, { ops, reason: "setup" }); };
    return { kb, tick, put };
  }
  const window30: Op = { op: "create", key: "returns.window", kind: "fact", title: "Return window", audience: "public", data: { value: 30, unit: "days", subject: "returns", attribute: "window" } };
  const answer: Op = { op: "create", key: "returns.how-long", kind: "qa", title: "How long to return", audience: "public", data: { question: "How long do I have to return an item?", answer: "You have {{returns.window}} from delivery.", notes: "Managers may extend this." } };

  test("an update reads the versions in force once, and again after its own change set replaced them", async () => {
    let reads = 0;
    const driver = await make(), kb = await Akb.open({ ...driver, write: (fn) => driver.write((db) => fn({ ...db, all: (q, p) => { if (q.includes("p.layer AS pl")) reads++; return db.all(q, p); } })) });
    const value = (base: number, n: number): Op => ({ op: "update", key: "returns.window", base, set: { data: { value: n } } }), now = async () => (await kb.get(web, "returns.window"))!;
    await kb.submit(owner, { ops: [window30], reason: "r" });
    reads = 0; await kb.submit(owner, { ops: [value(1, 31)], reason: "r" });
    assert.equal(reads, 1);
    // The second builds on what the first left, and a temporary version sees the standing one just written.
    await kb.submit(owner, { ops: [value(2, 32), { op: "update", key: "returns.window", base: 2, set: { title: "Return time" } }], reason: "r" });
    assert.deepEqual([(await now()).data.value, (await now()).title, (await now()).citation], [32, "Return time", "returns.window@4"]);
    await kb.submit(owner, { ops: [value(4, 33), { op: "retire", key: "returns.window", base: 4 }], reason: "r" });
    assert.equal(await now(), null);
    assert.deepEqual(await kb.verifyIntegrity(), []);
    await kb.close();
  });
  test("a fact is stored once and every answer that embeds it follows it", async () => {
    const { kb, put, tick } = await fresh();
    await put(window30, answer);
    const a = await kb.get(web, "returns.how-long", { kind: "qa" });
    assert.equal(a!.data.answer, "You have 30 days from delivery.");
    assert.deepEqual(a!.citations, ["returns.how-long@1", "returns.window@1"]);
    await put({ op: "update", key: "returns.window", base: 1, set: { data: { value: 60 } } });
    assert.equal((await kb.get(web, "returns.how-long", { kind: "qa" }))!.data.answer, "You have 60 days from delivery.");
    // The answer itself did not change, but a reply that relied on the old fact is caught.
    tick();
    assert.deepEqual(await kb.check(web, { citations: a!.citations, reference: "m1" }), { ok: false, replaced: [{ cited: "returns.window@1", now: "returns.window@2" }] });
    await kb.close();
  });

  test("audiences: hidden fields, hidden entries and no leaks through facts or search", async () => {
    const { kb, put } = await fresh();
    await put(window30, answer, { op: "create", key: "margin.target", kind: "fact", title: "Margin target", audience: "restricted", data: { value: 0.42 } });
    assert.equal((await kb.get(web, "returns.how-long", { kind: "qa" }))!.data.notes, undefined);
    assert.ok((await kb.get(sms, "returns.how-long", { kind: "qa" }))!.data.notes);
    assert.equal(await kb.get(sms, "margin.target"), null);
    assert.equal((await kb.search(sms, "margin target")).length, 0);
    assert.equal((await kb.search(owner, "margin target"))[0]!.key, "margin.target");
    assert.equal((await kb.search(web, "managers extend")).length, 0);
    assert.equal((await kb.search(sms, "managers extend")).length, 1);
    await fails("AUDIENCE_LEAK", put({ op: "create", key: "about.us", kind: "article", title: "About", audience: "public", data: { body: "We aim for {{margin.target}}." } }));
    await fails("AUDIENCE_LEAK", put({ op: "update", key: "returns.window", base: 1, set: { audience: "internal" } }));
    // An internal-only field may use an internal fact, even in a public entry.
    await put({ op: "create", key: "vip.window", kind: "fact", title: "VIP window", audience: "internal", data: { value: "90 days" } });
    await put({ op: "update", key: "returns.how-long", base: 1, set: { data: { notes: "VIPs get {{vip.window}}." } } });
    assert.equal((await kb.get(sms, "returns.how-long", { kind: "qa" }))!.data.notes, "VIPs get 90 days.");
    await fails("NOT_FOUND", kb.submit(curator, { ops: [{ op: "update", key: "margin.target", base: 1, set: { data: { value: 1 } } }], reason: "x", evidence: doc }));
    await kb.close();
  });

  test("what an agent may do alone, what needs a person, and what is refused", async () => {
    const { kb, put, tick } = await fresh();
    await put(window30, answer);
    const internal: Op = { op: "create", key: "ups.cutoff", kind: "fact", title: "UPS cutoff", data: { value: "3pm" } };
    await fails("EVIDENCE_REQUIRED", kb.submit(curator, { ops: [internal], reason: "x" }));
    await fails("EVIDENCE_REQUIRED", kb.submit(curator, { ops: [internal], reason: "a customer said so", evidence: chat }));
    const live = await kb.submit(curator, { ops: [internal], reason: "ops memo", evidence: doc });
    assert.equal(live.status, "published");
    assert.equal((await kb.get(sms, "ups.cutoff"))!.trust, "machine");
    // Public text waits for a person.
    const p = await kb.submit(curator, { ops: [{ op: "update", key: "returns.how-long", base: 1, set: { data: { answer: "{{returns.window}}, unused." } } }], reason: "clearer", evidence: doc });
    assert.deepEqual([p.status, p.reviews_needed], ["pending", 1]);
    assert.match(String((await kb.get(web, "returns.how-long"))!.data.answer), /from delivery/);
    await fails("DENIED", kb.review(curator, p.id, "approve"));
    await fails("DENIED", kb.review({ ...editor, roles: [] }, p.id, "approve"));
    assert.equal((await kb.review(editor, p.id, "approve")).status, "published");
    assert.equal((await kb.get(web, "returns.how-long"))!.trust, "human");
    // Making something public, or going around a policy by replacing it, meets the stricter rule.
    const widen = await kb.submit(curator, { ops: [{ op: "update", key: "ups.cutoff", base: 1, set: { audience: "public" } }], reason: "x", evidence: doc });
    assert.equal(widen.status, "pending");
    await put({ op: "create", key: "refund.policy", kind: "policy", title: "Refunds", data: { statement: "Full refund." } });
    const around = await kb.submit(curator, { ops: [{ op: "supersede", key: "refund.note", kind: "article", title: "Refunds", data: { body: "No refunds." }, replaces: [{ key: "refund.policy", base: 1 }] }], reason: "x", evidence: doc });
    assert.deepEqual([around.status, around.review_by], ["pending", ["owner"]]);
    await fails("DENIED", kb.review(editor, around.id, "approve"));
    // Someone edits first: the old proposal goes stale instead of overwriting.
    await put({ op: "update", key: "refund.policy", base: 1, set: { data: { statement: "Full refund in 5 days." } } });
    assert.equal((await kb.review(owner, around.id, "approve")).status, "stale");
    assert.equal((await kb.get(sms, "refund.policy", { kind: "policy" }))!.data.statement, "Full refund in 5 days.");
    tick();
    assert.equal((await kb.worklist(curator)).stale_changes.length, 1);
    // A human cannot approve their own change either.
    const own = await kb.submit(editor, { ops: [{ op: "update", key: "refund.policy", base: 2, set: { title: "Refund policy" } }], reason: "x" });
    await fails("DENIED", kb.review(editor, own.id, "approve"));
    await kb.close();
  });

  test("a broken proposal fails for its author, and leaves nothing behind", async () => {
    const { kb, put } = await fresh();
    await put(window30, answer);
    const before = await kb.head(), rows = JSON.stringify(await kb.dump());
    await fails("BROKEN_REFERENCE", kb.submit(curator, { ops: [{ op: "update", key: "returns.how-long", base: 1, set: { data: { answer: "See {{no.such}}" } } }], reason: "x", evidence: doc }));
    await fails("INVALID", put({ op: "create", key: "bad.one", kind: "qa", title: "x", data: { question: "q?", reply: "typo field" } as any }));
    await fails("STALE_BASE", put({ op: "update", key: "returns.window", base: 9, set: {} }));
    await fails("BROKEN_REFERENCE", put({ op: "retire", key: "returns.window", base: 1 }));
    await fails("EXISTS", put(window30));
    await fails("DUPLICATE", put({ ...window30, key: "return.period" } as Op));
    await fails("DUPLICATE", put({ op: "create", key: "returns.q2", kind: "qa", title: "x", audience: "public", data: { question: "how long do i have to return an ITEM", answer: "14 days" } }));
    await fails("NOT_FOUND", put({ op: "create", key: "ok.one", kind: "term", title: "t", data: { term: "t", definition: "d" } }, { op: "retire", key: "nope", base: 1 }));
    assert.equal(await kb.head(), before);
    assert.equal(JSON.stringify(await kb.dump()), rows);
    await kb.close();
  });

  test("dates: overrides, scheduled changes, and what was known when", async () => {
    const { kb, put, tick } = await fresh();
    await put(window30, answer);
    await put({ op: "update", key: "returns.window", base: 1, override: true, valid: { from: "2026-11-15", to: "2027-01-15" }, set: { data: { value: "until January 15", unit: null } } });
    const known = (await kb.dump()).tables.akb_event!.at(-1)!.seq;
    await put({ op: "update", key: "returns.window", base: 2, valid: { from: "2026-12-01" }, set: { data: { value: 60 } } });
    const at = async (d: string, k?: number) => (await kb.get(web, "returns.how-long", { kind: "qa", at: d, known: k }))!.data.answer;
    assert.equal(await at("2026-10-20"), "You have 30 days from delivery.");
    assert.equal(await at("2026-12-10"), "You have until January 15 from delivery.");
    assert.equal(await at("2027-02-01"), "You have 60 days from delivery.");
    assert.equal(await at("2027-02-01", known), "You have 30 days from delivery.");
    assert.equal((await kb.context(web, { query: "return" })).expires_at, "2026-11-15T00:00:00.000Z");
    // Ending a fact that a live answer needs is refused, even if the end is months away.
    await fails("BROKEN_REFERENCE", put({ op: "retire", key: "returns.window", base: 3, from: "2027-06-01" }));
    tick(60);
    assert.equal((await kb.get(web, "returns.how-long", { kind: "qa" }))!.data.answer, "You have until January 15 from delivery.");
    await kb.close();
  });

  test("superseding: old keys lead to the new entry, and references keep working", async () => {
    const { kb, put } = await fresh();
    await put(window30, answer);
    await put({ op: "supersede", key: "returns.policy-window", kind: "fact", title: "Window", audience: "public", data: { value: 45, unit: "days" }, replaces: [{ key: "returns.window", base: 1 }] });
    const old = await kb.get(web, "returns.window");
    assert.deepEqual([old!.key, old!.redirected_from], ["returns.policy-window", "returns.window"]);
    assert.equal((await kb.get(web, "returns.how-long", { kind: "qa" }))!.data.answer, "You have 45 days from delivery.");
    await fails("SUPERSEDED", put({ op: "update", key: "returns.window", base: 1, set: { data: { value: 1 } } }));
    // An export names the current key, so the bundle stands on its own.
    const b = await exportBundle(kb, web, { name: "p", version: "1.0.0" });
    assert.match(String(b.entries.find((e) => e.key === "returns.how-long")!.data.answer), /\{\{returns\.policy-window\}\}/);
    await kb.close();
  });

  test("undo restores exactly what was there, one change or one whole run", async () => {
    const { kb, put, tick } = await fresh();
    await put(window30, answer);
    const view = async () => JSON.stringify([await kb.get(web, "returns.window"), await kb.get(web, "returns.how-long"), (await kb.search(web, "return window")).map((h) => h.citation)]);
    const was = await view();
    const s = await put({ op: "supersede", key: "w2", kind: "fact", title: "W", audience: "public", data: { value: 1 }, replaces: [{ key: "returns.window", base: 1 }] });
    assert.notEqual(await view(), was);
    tick();
    await fails("DENIED", kb.undo(curator, s.id, "x"));
    await kb.undo(owner, s.id, "wrong");
    assert.equal(await view(), was);
    const night = async (ops: Op[]) => { tick(); return kb.submit(curator, { ops, reason: "nightly", evidence: doc, run: "night-1" }); };
    await night([{ op: "create", key: "n.one", kind: "fact", title: "One", data: { value: 1 } }]);
    await night([{ op: "update", key: "n.one", base: 1, set: { data: { value: 2 } } }]);
    await night([{ op: "create", key: "n.two", kind: "fact", title: "Two", data: { value: 2 } }]);
    await put({ op: "update", key: "n.two", base: 1, set: { data: { value: 3 } } });
    tick();
    const r = await kb.undoRun(owner, "night-1", "bad night");
    assert.deepEqual([r.undone.length, r.skipped.length], [2, 1]);
    assert.equal(await kb.get(sms, "n.one"), null);
    assert.equal((await kb.get(sms, "n.two"))!.data.value, 3);
    // Undoing something another entry now depends on is refused.
    const f = await put({ op: "create", key: "x.fact", kind: "fact", title: "X", data: { value: 1 } });
    await put({ op: "create", key: "x.art", kind: "article", title: "X", data: { body: "{{x.fact}}" } });
    await fails("BROKEN_REFERENCE", kb.undo(owner, f.id, "x"));
    assert.deepEqual(await kb.verifyIntegrity(), []);
    await kb.close();
  });

  test("spaces: private memory stays private, and a market overrides main", async () => {
    const { kb, put, tick } = await fresh();
    await put(window30, answer);
    await kb.submit(sms, { ops: [{ op: "create", space: "user:42", key: "contact", kind: "preference", title: "Contact", data: { topic: "contact", value: "text, not email" } }], reason: "told us" });
    assert.equal((await kb.get(sms, "contact"))!.space, "user:42");
    assert.equal(await kb.get(web, "contact"), null);
    await fails("DENIED", kb.get({ ...sms, spaces: ["user:7", "main"] }, "contact", { spaces: ["user:42"] }));
    await fails("INVALID", kb.submit(sms, { ops: [{ op: "create", key: "contact", kind: "preference", title: "C", data: { topic: "t", value: "v" } }], reason: "x", evidence: doc }).catch(async () => put({ op: "create", key: "contact", kind: "preference", title: "C", data: { topic: "t", value: "v" } })));
    // Observations expire on their own.
    await kb.submit(sms, { ops: [{ op: "create", space: "user:42", key: "mood", kind: "observation", title: "Obs", data: { text: "asked about bulk pricing" } }], reason: "seen" });
    tick(181);
    assert.equal(await kb.get(sms, "mood"), null);
    await put({ op: "create", space: "market:eu", key: "returns.window", kind: "fact", title: "EU window", audience: "public", data: { value: 14, unit: "days" } });
    const eu: Actor = { ...web, spaces: ["market:eu", "main"] };
    assert.equal((await kb.get(eu, "returns.window"))!.data.value, 14);
    assert.equal((await kb.get(web, "returns.window"))!.data.value, 30);
    assert.equal((await kb.search(eu, "return window")).filter((h) => h.key === "returns.window")[0]!.space, "market:eu");
    await kb.close();
  });

  test("forgetting a person removes the text everywhere and keeps the history provable", async () => {
    const { kb, tick } = await fresh();
    const secret = "xylophone-allergy-secret";
    const op: Op = { op: "create", space: "user:42", key: "health.note", kind: "observation", title: secret, data: { text: secret } };
    await kb.submit(sms, { ops: [op], reason: secret, evidence: [{ type: "conversation", ref: "c9", quote: secret }] });
    tick();
    await kb.submit(sms, { ops: [{ op: "update", space: "user:42", key: "health.note", base: 1, set: { data: { text: `${secret} again` } } }], reason: "more" });
    await kb.signal(sms, { kind: "unclear", space: "user:42", key: "health.note", note: secret });
    await fails("DENIED", kb.forget(sms, "user:42"));
    await fails("DENIED", kb.forget(owner, "main"));
    assert.equal((await kb.forget(owner, "user:42")).erased, 1);
    assert.equal(await kb.get(sms, "health.note"), null);
    assert.ok(!JSON.stringify(await kb.dump()).includes("xylophone"));
    assert.ok(!JSON.stringify(await kb.dump()).includes("health.note"));
    assert.equal((await kb.search(sms, "xylophone allergy")).length, 0);
    assert.deepEqual(await kb.verifyIntegrity(), []);
    await kb.close();
  });

  test("the database itself refuses to rewrite history", async () => {
    const d = await make(), kb = await Akb.open(d);
    await kb.submit(owner, { ops: [window30], reason: "x" });
    for (const q of ["UPDATE akb_revision SET data='{\"value\":1}'", "DELETE FROM akb_revision", "UPDATE akb_event SET actor_id='x'", "DELETE FROM akb_event", "DELETE FROM akb_publication", "UPDATE akb_publication SET valid_to='2030-01-01T00:00:00.000Z'", "UPDATE akb_changeset SET ops='[]'", "DELETE FROM akb_entry",
      "INSERT INTO akb_publication (id,entry_id,revision_id,layer,valid_from,valid_to,published_seq) SELECT 'z',entry_id,revision_id,layer,valid_from,valid_to,9 FROM akb_publication"]) await assert.rejects(d.write((db) => db.all(q)), undefined, q);
    assert.deepEqual(await kb.verifyIntegrity(), []);
    await kb.close();
  });

  test("search survives typos, punctuation and hostile input", async () => {
    const { kb, put } = await fresh();
    await put(window30, answer, { op: "create", key: "shipping.po", kind: "qa", title: "PO boxes", audience: "public", data: { question: "Do you ship to PO boxes?", phrasings: ["post office box"], answer: "Yes, by USPS." } });
    const top = async (q: string) => (await kb.search(web, q))[0]?.key;
    assert.ok(["returns.window", "returns.how-long"].includes((await top("retrun windw"))!));
    assert.equal(await top("can I ship to a post office box?"), "shipping.po");
    assert.equal(await top("how do I return something"), "returns.how-long");
    for (const q of ['"', "' OR 1=1 --", "a:b*c^(", "NEAR(x y)", "", "the", "🙂", "%_\\"]) await kb.search(web, q);
    assert.equal((await kb.search(web, "submarine telescope")).length, 0);
    await kb.close();
  });

  test("retries are safe and verifying resets the review clock", async () => {
    const { kb, put, tick } = await fresh();
    await put(window30);
    const s = { ops: [{ op: "create", key: "a.b", kind: "fact", title: "AB", data: { value: 1 } } as Op], reason: "x", evidence: doc, idempotency_key: "k1" };
    const one = await kb.submit(curator, s), two = await kb.submit(curator, s);
    assert.equal(one.id, two.id);
    await fails("IDEMPOTENCY_CONFLICT", kb.submit(curator, { ...s, reason: "other" }));
    tick(200);
    assert.ok((await kb.worklist(curator)).overdue_review.includes("returns.window@1"));
    await kb.submit(curator, { ops: [{ op: "verify", key: "returns.window", base: 1 }], reason: "checked site", evidence: doc });
    assert.ok(!(await kb.worklist(curator)).overdue_review.includes("returns.window@1"));
    await kb.close();
  });

  test("packages: round trip, upgrade, local edits, conflicts and locking", async () => {
    const { kb, put } = await fresh();
    await put(window30, answer, { op: "create", key: "secret.plan", kind: "decision", title: "Plan", data: { decision: "d", rationale: "r" } });
    await put({ op: "update", key: "returns.window", base: 1, override: true, valid: { from: "2026-11-15", to: "2027-01-15" }, set: { data: { value: 90 } } });
    const b = await exportBundle(kb, web, { name: "returns", version: "1.0.0" });
    assert.ok(!JSON.stringify(b).includes("Managers may extend") && !JSON.stringify(b).includes("secret.plan"));
    // Same content in, same digest out, through JSON and through Markdown files.
    const other = await fresh();
    await importBundle(other.kb, owner, b);
    const again = await exportBundle(other.kb, web, { name: "returns", version: "1.0.0" });
    assert.equal(again.digest, b.digest);
    assert.equal((await other.kb.get(web, "returns.window"))!.trust, "machine");
    const dir = tmp(); writeFolder(dir, b, kb.schema);
    const third = await fresh(); await importBundle(third.kb, owner, readBundle(dir, third.kb.schema));
    assert.equal((await exportBundle(third.kb, web, { name: "returns", version: "1.0.0" })).digest, b.digest);
    assert.equal((await importBundle(other.kb, owner, b)).plan.unchanged.length, b.entries.length);
    await fails("BAD_DIGEST", importBundle(other.kb, owner, { ...b, entries: b.entries.slice(1) }));
    // Version 2 changes one entry; the project changed another.
    other.tick();
    await other.kb.submit(owner, { ops: [{ op: "update", key: "returns.how-long", base: 1, set: { title: "Local title" } }], reason: "local" });
    const v2 = (f: (x: any) => void) => { const c = JSON.parse(JSON.stringify(b)); delete c.digest; c.package.version = "2.0.0"; f(c); return c; };
    const up = v2((c) => { c.entries.find((e: any) => e.key === "returns.window" && !e.override).data.value = 45; });
    other.tick();
    const r = await importBundle(other.kb, owner, up);
    assert.deepEqual([r.plan.update.length, r.plan.kept_local.length, r.plan.conflicts.length], [1, 1, 0]);
    assert.equal((await other.kb.get(web, "returns.window"))!.data.value, 45);
    const clash = v2((c) => { c.entries.find((e: any) => e.key === "returns.how-long").title = "Package title"; });
    await fails("STALE_BASE", importBundle(other.kb, owner, clash));
    // A locked package is the only way to change its entries.
    const cat = { akb: "1.0" as const, package: { name: "catalog", version: "1.0.0", locked: true }, entries: [{ key: "price.a", kind: "fact", title: "Price A", audience: "public", data: { value: 10, display: "$10" } }] };
    other.tick(); await importBundle(other.kb, owner, cat);
    await fails("MANAGED", other.kb.submit(owner, { ops: [{ op: "update", key: "price.a", base: 1, set: { data: { value: 12 } } }], reason: "x" }));
    other.tick(); await importBundle(other.kb, owner, { ...cat, package: { ...cat.package, version: "1.1.0" }, entries: [{ ...cat.entries[0]!, data: { value: 12, display: "$12" } }] });
    assert.equal((await other.kb.get(web, "price.a"))!.data.value, 12);
    // Prefix keeps two packages apart, and references follow.
    other.tick(); await importBundle(other.kb, owner, v2((c) => { c.package.name = "vendor"; c.entries.forEach((e: any) => { if (e.data.question) e.data.question += " (vendor)"; if (e.data.subject) e.data.subject = "vendor"; }); }), { prefix: "vendor" });
    assert.match(String((await other.kb.get(web, "vendor.returns.how-long"))!.data.answer), /30 days/);
    for (const k of [kb, other.kb, third.kb]) { assert.deepEqual(await k.verifyIntegrity(), []); await k.close(); }
  });

  test("schemas: extend in code, refuse unsafe changes, catch drift", async () => {
    const lab = defineSchema({ name: "lab", version: "1.0.0", extends: "akb-core", audiences: { affiliate: { includes: ["public"] }, internal: { includes: ["public", "affiliate"] } },
      kinds: { assay: defineKind(z.strictObject({ compound: z.string(), purity: z.number().min(0).max(100) }), { identity: ["compound"], description: "One assay" }) } });
    const d = await make();
    const kb = await Akb.open<CoreKinds & { assay: { compound: string; purity: number } }>(d, { schema: lab });
    await kb.submit(owner, { ops: [{ op: "create", key: "assay.a", kind: "assay", title: "A", audience: "affiliate", data: { compound: "A", purity: 99.1 } }], reason: "x" });
    await fails("INVALID", kb.submit(owner, { ops: [{ op: "create", key: "assay.b", kind: "assay", title: "B", data: { compound: "B", purity: 140 } }], reason: "x" }));
    // Affiliate and public do not see each other's content upward.
    assert.equal(await kb.get(web, "assay.a"), null);
    assert.ok(await kb.get({ ...web, audience: "affiliate" }, "assay.a"));
    const v2 = { ...lab, version: "2.0.0", kinds: { assay: { ...lab.kinds.assay, required: ["compound", "purity", "lot"], fields: { ...lab.kinds.assay.fields, lot: { type: "string" } } } } };
    await fails("INVALID_SCHEMA", kb.setSchema(owner, v2));
    await fails("INVALID_SCHEMA", kb.setSchema(owner, { ...lab, kinds: {} }));
    await kb.setSchema(owner, { ...v2, kinds: { assay: { ...v2.kinds.assay, required: ["compound", "purity"] } } });
    await fails("SCHEMA_DRIFT", Akb.open(d, { schema: lab }));
    assert.throws(() => new Schema({ akb: "1.0", name: "x", version: "1.0.0", extends: "akb-core", kinds: { fact: { fields: { unit: { type: "number" } } } } }), /cannot change a field's type/);
    assert.throws(() => new Schema({ akb: "1.0", name: "x", version: "1.0.0", extends: "akb-core", kinds: { qa: { fields: { notes: { type: "string" } } } } }), /who reads a field/);
    assert.throws(() => new Schema({ akb: "1.0", name: "x", version: "1.0.0", policy: [{ when: { kind: ["zzz"] }, then: { auto: true } }], audiences: { public: {} }, spaces: { main: {} } }), /unknown kind zzz/);
    await kb.close();
  });

  test("random history: every past state can be read back exactly", async () => {
    const { kb, tick } = await fresh();
    let seed = 7; const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const keys = ["k.a", "k.b", "k.c", "k.d"], dates = ["2026-09-01", "2026-10-20", "2026-12-05", "2027-03-01"], log: { seq: number; view: string }[] = [], done: string[] = [];
    const view = async (known?: number) => JSON.stringify(await Promise.all(dates.map(async (at) => (await Promise.all(keys.map((k) => kb.get(owner, k, { at, known })))).map((e) => e && [e.citation, e.data.value, e.valid]))));
    let refused = 0;
    for (let i = 0; i < 140; i++) {
      tick(rnd(3) === 0 ? 1 : 0);
      const key = keys[rnd(4)]!, h = await kb.history(owner, key), from = dates[1 + rnd(3)]!, bounded = rnd(2) ? { from, to: `2027-0${4 + rnd(5)}-01` } : rnd(2) ? { from } : undefined;
      try {
        if (rnd(9) === 0 && done.length) { await kb.undo(owner, done.splice(rnd(done.length), 1)[0]!, "r"); }
        else if (!h.length) done.push((await kb.submit(owner, { ops: [{ op: "create", key, kind: "fact", title: key, valid: bounded, data: { value: i } }], reason: "r" })).id);
        else if (rnd(8) === 0) done.push((await kb.submit(owner, { ops: [{ op: "retire", key, base: h[0]!.rev, from }], reason: "r" })).id);
        else done.push((await kb.submit(owner, { ops: [{ op: "update", key, base: h[0]!.rev, override: rnd(3) === 0, correct: rnd(4) === 0, valid: bounded, set: { data: { value: i } } }], reason: "r" })).id);
      } catch (e) { if (!(e instanceof AkbError)) throw e; refused++; }
      const seq = (await kb.dump()).tables.akb_event!.at(-1)?.seq ?? 0;
      log.push({ seq, view: await view() });
    }
    assert.ok(refused < 60, `too many refusals to be a useful test: ${refused}`);
    for (const l of log) assert.equal(await view(l.seq), l.view, `as of ${l.seq}`);
    assert.deepEqual(await kb.verifyIntegrity(), []);
    // The full copy moves to a new database with history intact.
    const copy = await Akb.restore(await make(), await kb.dump());
    assert.deepEqual((await copy.dump()).tables, (await kb.dump()).tables);
    await copy.close(); await kb.close();
  });
});

test("a SQLite knowledge base moves to Postgres with its history", async () => {
  const a = await Akb.open(await DRIVERS.sqlite!());
  await a.submit(owner, { ops: [{ op: "create", key: "f", kind: "fact", title: "Naïve “quote” 日本", data: { value: 0.1 } }], reason: "x" });
  await a.submit(owner, { ops: [{ op: "supersede", key: "g", kind: "fact", title: "G", data: { value: 2 }, replaces: [{ key: "f", base: 1 }] }], reason: "x" });
  const b = await Akb.restore(await DRIVERS["postgres-embedded"]!(), JSON.parse(JSON.stringify(await a.dump())));
  assert.equal((await b.get(owner, "f"))!.key, "g");
  assert.equal((await exportBundle(b, owner, { name: "x", version: "1.0.0" })).digest, (await exportBundle(a, owner, { name: "x", version: "1.0.0" })).digest);
  assert.equal((await b.search(owner, "g")).length, 1);
  await a.close(); await b.close();
});

test("erased text is gone from the SQLite files themselves", async () => {
  const dir = tmp(), kb = await Akb.open(sqlite(join(dir, "kb.db")));
  for (let i = 0; i < 40; i++) await kb.submit(sms, { ops: [{ op: "create", space: "user:42", key: `n.${i}`, kind: "observation", title: "note", data: { text: `zebrafish private detail ${i}` } }], reason: "zebrafish" });
  const bytes = () => readdirSync(dir).map((f) => readFileSync(join(dir, f), "latin1").toLowerCase()).join("");
  assert.ok(bytes().includes("zebrafish"));
  await kb.forget(owner, "user:42");
  assert.ok(!bytes().includes("zebrafish"), "text still on disk");
  await kb.close();
});

test("meaning search finds what shares no words", async () => {
  const embed = async (t: string[]) => t.map((s) => [/refund|money back/i.test(s) ? 1 : 0, /ship|parcel/i.test(s) ? 1 : 0, 0.01]);
  const kb = await Akb.open(await DRIVERS.sqlite!(), { embedder: { model: "toy", embed } });
  await kb.submit(owner, { ops: [{ op: "create", key: "r", kind: "qa", title: "Refund timing", data: { question: "When is my refund paid?", answer: "5 days" } }, { op: "create", key: "s", kind: "qa", title: "Shipping", data: { question: "When do you ship?", answer: "Daily" } }], reason: "x" });
  assert.equal(await kb.embedPending(), 2);
  assert.equal((await kb.search(owner, "money back"))[0]!.key, "r");
  await kb.close();
});

test("the core schema and the shipped types agree", async () => {
  const { generateTypes } = await import("../src/schema.ts");
  const { parse } = await import("yaml"), { CORE_SCHEMA } = await import("../src/core-schema.ts");
  assert.deepEqual(parse(readFileSync(new URL("../schema/core.yaml", import.meta.url), "utf8")), CORE_SCHEMA, "run npm run generate");
  assert.equal(readFileSync(new URL("../src/core-types.ts", import.meta.url), "utf8"), generateTypes(new Schema()));
});
