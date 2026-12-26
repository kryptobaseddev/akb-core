// The standalone reader accepts only host data and returns plain values. Use error.code
// across the bundle boundary, where constructors are local to each module.
import { sqlite } from "./driver.ts";
import { Akb, type Actor, type SearchIndex } from "./engine.ts";

async function once<T>(path: string, actor: Actor, run: (reader: ReturnType<Akb["as"]>) => Promise<T>) {
  const db = sqlite(path, { readOnly: true });
  try { return await run((await Akb.open(db)).as(actor)); }
  finally { await db.close(); }
}

/** Read the current entry by key from a live SQLite store. */
export const get = (path: string, actor: Actor, key: string) => once(path, actor, a => a.get(key));
/** Check a citation such as `shipping.price@2` and report changes. */
export const read = (path: string, actor: Actor, citation: string) => once(path, actor, a => a.read([citation]));
/** Search visible entries from a fresh SQLite connection. */
export const search = (path: string, actor: Actor, query: string, index?: SearchIndex | null, opts: { spaceFirst?: boolean; limit?: number } = {}) => once(path, actor, a => a.search(query, { ...opts, index }));
