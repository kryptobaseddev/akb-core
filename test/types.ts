// Compile-time checks: each marked line must be an error, or `npm run check` fails.
import type { Actor, Akb } from "../src/index.ts";
declare const kb: Akb, actor: Actor;
export async function typed() {
  const q = await kb.get(actor, "a", { kind: "qa" });
  const s: string = q!.data.answer;
  // @ts-expect-error a qa has no statement
  q!.data.statement;
  await kb.submit(actor, { reason: "r", ops: [{ op: "create", key: "k", kind: "fact", title: "t", data: { value: 1 } }] });
  // @ts-expect-error a fact needs a value
  await kb.submit(actor, { reason: "r", ops: [{ op: "create", key: "k", kind: "fact", title: "t", data: {} }] });
  // @ts-expect-error unknown kind
  await kb.submit(actor, { reason: "r", ops: [{ op: "create", key: "k", kind: "zzz", title: "t", data: {} }] });
  // @ts-expect-error an update must name the revision it was based on
  await kb.submit(actor, { reason: "r", ops: [{ op: "update", key: "k", set: { title: "t" } }] });
  return s;
}
