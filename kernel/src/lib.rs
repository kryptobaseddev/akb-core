//! The part of akb-core that must be fast. TypeScript talks to it through a few plain functions over shared memory:
//! write a request with `reserve`, run it with `call`, read the reply at the returned address.
//! One instance holds one index.

pub mod index;
pub mod names;
pub mod text;

use index::{Hit, Index, Scope};
use std::cell::RefCell;

#[derive(Default)]
struct State {
    index: Index,
    request: Vec<u8>,
    reply: Vec<u8>,
}
thread_local!(static STATE: RefCell<State> = RefCell::default());

/// Reads the request. A short or damaged request yields zeros and empty text, never a read outside it.
struct Reader<'a>(&'a [u8]);
impl<'a> Reader<'a> {
    fn bytes(&mut self, n: usize) -> &'a [u8] {
        let (a, b) = self.0.split_at(n.min(self.0.len()));
        self.0 = b;
        a
    }
    fn num(&mut self) -> u32 {
        self.checked_num().unwrap_or(0)
    }
    fn checked_num(&mut self) -> Option<u32> {
        Some(u32::from_le_bytes(self.bytes(4).try_into().ok()?))
    }
    fn float(&mut self) -> f32 {
        f32::from_bits(self.num())
    }
    fn text(&mut self) -> &'a str {
        let n = self.num() as usize;
        str::from_utf8(self.bytes(n)).unwrap_or("")
    }
    fn nums(&mut self) -> Vec<u32> {
        let n = self.num();
        (0..n).map_while(|_| (!self.0.is_empty()).then(|| self.num())).collect()
    }
    fn floats(&mut self) -> Vec<f32> {
        self.nums().into_iter().map(f32::from_bits).collect()
    }
    fn scope(&mut self) -> Scope {
        Scope { audiences: self.nums(), spaces: self.nums() }
    }
}
fn put(out: &mut Vec<u8>, n: u32) {
    out.extend_from_slice(&n.to_le_bytes());
}
fn put_text(out: &mut Vec<u8>, s: &str) {
    put(out, s.len() as u32);
    out.extend_from_slice(s.as_bytes());
}
fn put_hits(out: &mut Vec<u8>, hits: &[Hit]) {
    put(out, hits.len() as u32);
    for h in hits {
        put(out, h.doc);
        put(out, h.score.to_bits());
    }
}

/// Makes room for a request and returns where to write it.
#[unsafe(no_mangle)]
pub extern "C" fn reserve(len: usize) -> *mut u8 {
    STATE.with_borrow_mut(|s| {
        s.request.clear();
        s.request.resize(len, 0);
        s.request.as_mut_ptr()
    })
}
#[unsafe(no_mangle)]
pub extern "C" fn reply_len() -> usize {
    STATE.with_borrow(|s| s.reply.len())
}
/// Runs one operation. The numbers match `OP` in src/kernel.ts.
#[unsafe(no_mangle)]
pub extern "C" fn call(op: u32) -> *const u8 {
    STATE.with_borrow_mut(|s| {
        let State { index, request, reply: out } = s;
        let mut r = Reader(request);
        out.clear();
        match op {
            1 => {
                // Many documents at once: crossing into WebAssembly is cheap, but not free.
                for _ in 0..r.num() {
                    let (audience, space, kind) = (r.num(), r.num(), r.num());
                    let (head, body, claim) = (r.text(), r.text(), r.text());
                    let claim = (!claim.is_empty()).then_some((kind, claim));
                    put(out, index.add(audience, space, head, body, claim));
                }
            }
            2 => r.nums().into_iter().for_each(|d| index.remove(d)),
            3 => {
                let doc = r.num();
                index.set_vector(doc, r.floats());
            }
            4 => {
                let limit = r.num() as usize;
                let prefixes = r.num() != 0;
                let scope = r.scope();
                put_hits(out, &index.search(r.text(), &scope, limit, prefixes));
            }
            5 => {
                let limit = r.num() as usize;
                let floor = r.float();
                let scope = r.scope();
                put_hits(out, &index.nearest(r.floats(), &scope, limit, floor));
            }
            6 => {
                let (space, kind, threshold) = (r.num(), r.num(), r.float());
                let scope = r.scope();
                put_hits(out, &index.lookalikes(&scope, space, kind, r.text(), threshold));
            }
            7 => {
                let (threshold, limit) = (r.float(), r.num() as usize);
                let found = index.competing(&r.scope(), threshold, limit);
                put(out, found.total);
                put(out, u32::from(found.stopped));
                put(out, found.pairs.len() as u32);
                for (a, b, score) in found.pairs {
                    put(out, a);
                    put(out, b);
                    put(out, score.to_bits());
                }
            }
            8 => {
                let (key, dates) = (r.num() == 1, r.num() == 1);
                let name = r.text();
                let allowed: Vec<&str> = (0..r.num()).map(|_| r.text()).collect();
                put_text(out, &names::versioned(name, key, dates, &allowed).unwrap_or_default());
            }
            9 => {
                let mut topic = String::new();
                text::words(r.text(), |w| {
                    if !topic.is_empty() {
                        topic.push('.');
                    }
                    topic.push_str(&text::singular(w));
                });
                put_text(out, &topic);
            }
            10 => {
                for _ in 0..r.num() {
                    let (doc, kind, entry, shown) = (r.num(), r.num(), r.num(), r.num());
                    index.name(doc, kind, entry, shown, r.text());
                }
            }
            11 => index.save_search(out),
            12 => {
                let saved = Index::load_search(request);
                put(out, u32::from(saved.is_some()));
                *index = saved.unwrap_or_default();
            }
            _ => {}
        }
        out.as_ptr()
    })
}
