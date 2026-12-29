//! The search index: every version in force or scheduled, held in memory.
//! Text is ranked by BM25 with misspelling repair, vectors by cosine, and new names are compared with existing ones.

use crate::text::{distance, is_filler, is_question, is_stop, stem, words};
use std::collections::HashMap;
use std::hash::{BuildHasherDefault, Hasher};

const HEAD_WEIGHT: f32 = 4.0;
const K1: f32 = 1.2;
const B: f32 = 0.75;
const QUESTION_WEIGHT: f32 = 0.3;
const ALTERNATIVES: usize = 8;
const PREFIX_WEIGHT: f32 = 0.25;
/// Bump when the format or the meaning of the indexed words changes.
const SEARCH_HEADER: &[u8] = b"AKBS1";

#[derive(Clone, Copy)]
struct Posting {
    doc: u32,
    /// Occurrences, with those in the headline counted HEAD_WEIGHT times.
    weight: f32,
}
struct Term {
    chars: Vec<char>,
    postings: Vec<Posting>,
    /// Postings of documents since removed. Searches skip them, and they are cleared once they are half the list.
    dead: usize,
    /// The names for which this word is one of the rarer ones.
    claims: Vec<u32>,
    /// Made from the word alone, to order words that are used equally often.
    place: u64,
}
struct Doc {
    audience: u32,
    space: u32,
    length: f32,
    terms: Vec<u32>,
    claim: Option<Claim>,
    vector: Option<Vec<f32>>,
}
/// What an entry says it is about.
struct Claim {
    terms: Vec<u32>,
    /// Made from the text alone, so names can be visited in an order that does not depend on what happened before.
    place: u64,
}
/// A claim in one cache line, enough to rule out most candidates without looking further.
#[derive(Clone, Copy, Default)]
struct Gist {
    bits: u64,
    words: u32,
    kind: u32,
    space: u32,
    /// The entry it names. Versions of one entry are not rivals.
    entry: u32,
    /// Who may read what that entry says now, which may be less than who may read this name. NOBODY while it says nothing yet.
    shown: u32,
}
impl Gist {
    /// Whether two names may be this close.
    fn may_be(&self, o: &Gist, threshold: f32) -> bool {
        // Each bit only this name has stands for at least one word the other lacks.
        let shared = self.words - (self.bits & !o.bits).count_ones();
        o.kind == self.kind && o.space == self.space && 2.0 * shared as f32 >= threshold * (self.words + o.words) as f32
    }
}
fn bits(terms: &[u32]) -> u64 {
    terms.iter().fold(0, |b, t| b | 1 << (t.wrapping_mul(0x9E37_79B1) >> 26))
}
/// The audience of an entry with nothing in force.
pub const NOBODY: u32 = u32::MAX;
/// Which documents a caller may see.
#[derive(Clone, PartialEq, Default)]
pub struct Scope {
    pub audiences: Vec<u32>,
    pub spaces: Vec<u32>,
}
impl Scope {
    fn sees(&self, d: &Doc) -> bool {
        self.audiences.contains(&d.audience) && self.spaces.contains(&d.space)
    }
}
/// The names one kind of caller may read. How rare a word is counts these alone, or a score would tell of the others.
#[derive(Default)]
struct Caller {
    scope: Scope,
    names: u32,
    /// How many of them use each word.
    named: Vec<u32>,
    /// The last answer, with the names, the threshold and the limit it was for.
    rivals: Option<(u64, (f32, usize), Rivals)>,
}
impl Caller {
    fn rarity(&self, term: u32) -> f32 {
        idf(self.names, self.named.get(term as usize).map_or(0, |&n| n as usize))
    }
    fn count(&mut self, terms: &[u32], more: bool) {
        let by = |n: &mut u32| *n = if more { *n + 1 } else { *n - 1 };
        by(&mut self.names);
        for &t in terms {
            if self.named.len() <= t as usize {
                self.named.resize(t as usize + 1, 0);
            }
            by(&mut self.named[t as usize]);
        }
    }
}
/// Entries that read alike, closest first.
#[derive(Clone, Default, Debug, PartialEq)]
pub struct Rivals {
    pub pairs: Vec<(u32, u32, f32)>,
    /// How many there are, or at least this many when the search stopped early.
    pub total: u32,
    pub stopped: bool,
}
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Hit {
    pub doc: u32,
    pub score: f32,
}

/// Words are short and looked up by the hundred thousand, so the standard hash would cost more than all the rest.
#[derive(Default)]
struct Quick(u64);
impl Quick {
    fn mix(&mut self, x: u64) {
        let m = u128::from(self.0 ^ x ^ 0x9E37_79B9_7F4A_7C15) * 0xD6E8_FEB8_6659_FD93;
        self.0 = (m as u64) ^ ((m >> 64) as u64);
    }
}
impl Hasher for Quick {
    fn write(&mut self, bytes: &[u8]) {
        for part in bytes.chunks(8) {
            let mut b = [0; 8];
            b[..part.len()].copy_from_slice(part);
            self.mix(u64::from_le_bytes(b) ^ (part.len() as u64) << 59);
        }
    }
    fn write_u8(&mut self, x: u8) {
        self.mix(u64::from(x));
    }
    fn write_u32(&mut self, x: u32) {
        self.mix(u64::from(x));
    }
    fn finish(&self) -> u64 {
        self.0
    }
}
fn hash(text: &[u8]) -> u64 {
    let mut h = Quick::default();
    h.write(text);
    h.finish()
}
type Map<K, V> = HashMap<K, V, BuildHasherDefault<Quick>>;

#[derive(Default)]
pub struct Index {
    ids: Map<String, u32>,
    /// The term behind each word as written, so a word is reduced to its stem once.
    forms: Map<String, u32>,
    terms: Vec<Term>,
    /// Trigrams of every term, for finding likely misspellings.
    grams: Map<[char; 3], Vec<u32>>,
    /// How many terms `grams` covers. The rest are added when a misspelling is first looked for.
    spelled: usize,
    docs: Vec<Option<Doc>>,
    gists: Vec<Gist>,
    /// How many documents each audience and space holds, and their length.
    sizes: HashMap<(u32, u32), (u32, f64)>,
    /// Changes with the names held and with nothing else, so an entry that changes but keeps its name leaves it as it was.
    state: u64,
    /// The callers asked for last.
    callers: Vec<Caller>,
    /// Names not looked at yet: document, kind, entry, who may read what that says now, and text.
    waiting: Vec<(u32, u32, u32, u32, String)>,
    // Reused between searches.
    scores: Vec<f32>,
    touched: Vec<u32>,
    seen: Vec<bool>,
}

/// So many close pairs are a problem to fix first, and a comparison that looks at so many names for them is one no one waits for.
const MOST_PAIRS: usize = 100_000;
const MOST_LOOKS: usize = 100_000_000;
/// Callers remembered at once. Most stores have a few, one for each audience.
const MOST_CALLERS: usize = 16;
/// The lowest threshold `lookalikes` answers for.
const LOOSEST: f32 = 0.5;
/// The words of a name that any close match must share one of. Two names this close have at least `need` words in
/// common, so with all words in one fixed order the last one they share is among the last `len - need + 1` of each.
/// New words get higher numbers, so the last ones are the rarer ones and few names need comparing.
fn telling(terms: &[u32], threshold: f32) -> &[u32] {
    &terms[terms.len().min(need(terms.len(), threshold) - 1)..]
}
fn need(words: usize, threshold: f32) -> usize {
    ((threshold / (2.0 - threshold) * words as f32 - 1e-4).ceil() as usize).max(1)
}

/// How many words two sorted names have in common.
fn shared(a: &[u32], b: &[u32]) -> usize {
    let (mut i, mut j, mut both) = (0, 0, 0);
    while i < a.len() && j < b.len() {
        match a[i].cmp(&b[j]) {
            std::cmp::Ordering::Less => i += 1,
            std::cmp::Ordering::Greater => j += 1,
            std::cmp::Ordering::Equal => (i, j, both) = (i + 1, j + 1, both + 1),
        }
    }
    both
}
fn overlap(both: usize, a: &[u32], b: &[u32]) -> f32 {
    2.0 * both as f32 / (a.len() + b.len()).max(1) as f32
}
fn grams(w: &[char]) -> impl Iterator<Item = [char; 3]> + '_ {
    let at = move |i: usize| if i == 0 || i > w.len() { ' ' } else { w[i - 1] };
    (0..w.len()).map(move |i| [at(i), at(i + 1), at(i + 2)])
}
fn idf(held: u32, found_in: usize) -> f32 {
    let (n, f) = (held as f32, found_in as f32);
    (1.0 + (n - f + 0.5) / (f + 0.5)).ln()
}
fn best_first(a: &Hit, b: &Hit) -> std::cmp::Ordering {
    b.score.total_cmp(&a.score).then(a.doc.cmp(&b.doc))
}
fn top(mut hits: Vec<Hit>, limit: usize) -> Vec<Hit> {
    if hits.len() > limit && limit > 0 {
        hits.select_nth_unstable_by(limit - 1, best_first);
        hits.truncate(limit);
    }
    hits.sort_unstable_by(best_first);
    hits
}

impl Index {
    /// Only a fresh index of already visible documents, all in one scope, can be saved.
    /// Keep both document and term order. The latter breaks ties between misspellings.
    pub(crate) fn save_search(&self, out: &mut Vec<u8>) {
        if !self.waiting.is_empty() || self.docs.iter().any(|d| d.as_ref().is_none_or(|d|
            d.audience != 0 || d.space != 0 || d.claim.is_some() || d.vector.is_some()
        )) || self.terms.iter().any(|t| t.postings.is_empty()) {
            return;
        }
        out.extend_from_slice(SEARCH_HEADER);
        crate::put(out, self.docs.len() as u32);
        crate::put(out, self.terms.len() as u32);
        for d in self.docs.iter().flatten() {
            crate::put(out, d.length as u32);
        }
        for term in &self.terms {
            crate::put_text(out, &term.chars.iter().collect::<String>());
            crate::put(out, term.postings.len() as u32);
            for p in &term.postings {
                crate::put(out, p.doc);
                crate::put(out, p.weight as u32);
            }
        }
    }

    /// The host checks the digest and scope. Check the structure here before using it.
    pub(crate) fn load_search(bytes: &[u8]) -> Option<Self> {
        let mut r = crate::Reader(bytes.strip_prefix(SEARCH_HEADER)?);
        let docs = r.checked_num()? as usize;
        let terms = r.checked_num()? as usize;
        // Each term needs a length, at least one byte, a count and at least one posting.
        if docs > r.0.len() / 4 || terms > (r.0.len() - docs * 4) / 17 {
            return None;
        }
        let mut x = Self::default();
        x.docs.try_reserve(docs).ok()?;
        x.gists.try_reserve(docs).ok()?;
        let mut size = 0.0;
        for _ in 0..docs {
            let length = r.checked_num()? as f32;
            size += f64::from(length);
            x.docs.push(Some(Doc { audience: 0, space: 0, length, terms: Vec::new(), claim: None, vector: None }));
        }
        x.sizes.insert((0, 0), (docs as u32, size));
        x.gists.resize(docs, Gist::default());
        x.ids.try_reserve(terms).ok()?;
        x.terms.try_reserve(terms).ok()?;
        let mut weights = vec![0u64; docs];
        for id in 0..terms {
            let len = r.checked_num()? as usize;
            let word = str::from_utf8(r.bytes(len)).ok()?;
            let count = r.checked_num()? as usize;
            if word.is_empty() || count == 0 || count > docs || count > r.0.len() / 8 || x.intern(word) as usize != id {
                return None;
            }
            let postings = &mut x.terms[id].postings;
            postings.try_reserve(count).ok()?;
            for _ in 0..count {
                let doc = r.checked_num()?;
                let weight = r.checked_num()?;
                let d = x.docs.get_mut(doc as usize)?.as_mut()?;
                if weight == 0 || postings.last().is_some_and(|p| p.doc >= doc) {
                    return None;
                }
                d.terms.push(id as u32);
                weights[doc as usize] += u64::from(weight);
                postings.push(Posting { doc, weight: weight as f32 });
            }
        }
        for (d, weight) in x.docs.iter().flatten().zip(weights) {
            let length = d.length as u64;
            if weight < length || weight > length * HEAD_WEIGHT as u64 || d.terms.len() as u64 > length
                || !(weight - length).is_multiple_of(HEAD_WEIGHT as u64 - 1) {
                return None;
            }
        }
        r.0.is_empty().then_some(x)
    }

    fn intern(&mut self, w: &str) -> u32 {
        if let Some(&id) = self.ids.get(w) {
            return id;
        }
        let id = self.terms.len() as u32;
        self.terms.push(Term { chars: w.chars().collect(), postings: Vec::new(), dead: 0, claims: Vec::new(), place: hash(w.as_bytes()) });
        self.ids.insert(w.to_string(), id);
        id
    }

    fn term(&mut self, word: &str) -> u32 {
        if let Some(&id) = self.forms.get(word) {
            return id;
        }
        let id = self.intern(&stem(word));
        self.forms.insert(word.to_string(), id);
        id
    }
    fn spell(&mut self) {
        for id in self.spelled..self.terms.len() {
            for g in grams(&self.terms[id].chars) {
                let list = self.grams.entry(g).or_default();
                if list.last() != Some(&(id as u32)) {
                    list.push(id as u32);
                }
            }
        }
        self.spelled = self.terms.len();
    }

    /// Adds a document and returns its number. Numbers only go up, so postings stay in order.
    pub fn add(&mut self, audience: u32, space: u32, head: &str, body: &str, claim: Option<(u32, &str)>) -> u32 {
        let doc = self.docs.len() as u32;
        let mut found: Vec<(u32, f32)> = Vec::new();
        for (text, weight) in [(head, HEAD_WEIGHT), (body, 1.0)] {
            words(text, |w| found.push((self.term(w), weight)));
        }
        let length = found.len() as f32;
        found.sort_unstable_by_key(|x| x.0);
        found.dedup_by(|b, a| {
            let same = a.0 == b.0;
            if same {
                a.1 += b.1;
            }
            same
        });
        for &(t, weight) in &found {
            self.terms[t as usize].postings.push(Posting { doc, weight });
        }
        if let Some((kind, text)) = claim {
            self.name(doc, kind, doc, audience, text);
        }
        self.gists.push(Gist::default());
        self.docs.push(Some(Doc { audience, space, length, terms: found.into_iter().map(|x| x.0).collect(), claim: None, vector: None }));
        let size = self.sizes.entry((audience, space)).or_default();
        size.0 += 1;
        size.1 += f64::from(length);
        doc
    }
    /// Says what a document is about, so it can be compared with those of other entries of its kind. No text takes its name away.
    pub fn name(&mut self, doc: u32, kind: u32, entry: u32, shown: u32, text: &str) {
        self.waiting.push((doc, kind, entry, shown, text.to_string()));
    }
    /// Only comparing names needs them split and listed, so a program that just reads never pays for it.
    fn settle(&mut self) {
        for (doc, kind, entry, shown, text) in std::mem::take(&mut self.waiting) {
            self.forget(doc);
            if text.is_empty() || self.docs.get(doc as usize).is_none_or(Option::is_none) {
                continue;
            }
            let terms = self.claim_terms(&text);
            for &t in telling(&terms, LOOSEST) {
                let c = &mut self.terms[t as usize].claims;
                c.insert(c.partition_point(|&d| d < doc), doc);
            }
            if let Some(d) = &mut self.docs[doc as usize] {
                self.gists[doc as usize] = Gist { bits: bits(&terms), words: terms.len() as u32, kind, space: d.space, entry, shown };
                d.claim = Some(Claim { terms, place: hash(text.as_bytes()) });
            }
            self.counted(doc, true);
        }
    }
    /// Keeps up what is known about all names when one comes or goes.
    fn counted(&mut self, doc: u32, more: bool) {
        let Some(d) = &self.docs[doc as usize] else { return };
        let Some(c) = &d.claim else { return };
        let (g, mut mark) = (self.gists[doc as usize], Quick::default());
        for x in [d.audience, g.shown, g.space, g.kind, g.entry].iter().chain(&c.terms) {
            mark.write_u32(*x);
        }
        // Where it is visited too, or a name that only puts its words in another order would keep an answer that a fresh copy does not give.
        mark.write(&c.place.to_le_bytes());
        self.state = if more { self.state.wrapping_add(mark.finish()) } else { self.state.wrapping_sub(mark.finish()) };
        for r in &mut self.callers {
            if r.scope.sees(d) {
                r.count(&c.terms, more);
            }
        }
    }
    fn claim_terms(&mut self, text: &str) -> Vec<u32> {
        let mut terms = Vec::new();
        words(text, |w| {
            if !is_filler(w) {
                terms.push(self.term(w));
            }
        });
        terms.sort_unstable();
        terms.dedup();
        terms
    }

    fn forget(&mut self, doc: u32) {
        if self.docs.get(doc as usize).is_none_or(Option::is_none) {
            return;
        }
        self.counted(doc, false);
        let Some(claim) = self.docs[doc as usize].as_mut().and_then(|d| d.claim.take()) else { return };
        for &t in telling(&claim.terms, LOOSEST) {
            let c = &mut self.terms[t as usize].claims;
            if let Ok(i) = c.binary_search(&doc) {
                c.remove(i);
            }
        }
    }
    pub fn remove(&mut self, doc: u32) {
        self.forget(doc);
        let Some(d) = self.docs.get_mut(doc as usize).and_then(Option::take) else { return };
        for t in d.terms {
            let term = &mut self.terms[t as usize];
            term.dead += 1;
            if term.dead * 2 > term.postings.len() {
                let docs = &self.docs;
                term.postings.retain(|p| docs[p.doc as usize].is_some());
                term.dead = 0;
            }
        }
        if let Some(size) = self.sizes.get_mut(&(d.audience, d.space)) {
            size.0 -= 1;
            size.1 -= f64::from(d.length);
        }
    }

    pub fn set_vector(&mut self, doc: u32, mut v: Vec<f32>) {
        let norm = v.iter().map(|x| x * x).sum::<f32>().sqrt();
        if norm > 0.0 {
            v.iter_mut().for_each(|x| *x /= norm);
        }
        if let Some(Some(d)) = self.docs.get_mut(doc as usize) {
            d.vector = Some(v);
        }
    }

    /// Known words within a slip or two of `w`, closest first.
    fn respell(&mut self, w: &[char], scope: &Scope) -> Vec<(u32, f32)> {
        if w.len() < 4 {
            return Vec::new();
        }
        self.spell();
        let limit = if w.len() < 6 { 1 } else { 2 };
        let mut shared: Map<u32, u32> = Map::default();
        for g in grams(w) {
            for &t in self.grams.get(&g).map(Vec::as_slice).unwrap_or_default() {
                *shared.entry(t).or_default() += 1;
            }
        }
        let mut near: Vec<(usize, u32)> = shared
            .into_keys()
            .filter_map(|t| distance(w, &self.terms[t as usize].chars, limit).map(|d| (d, t)))
            .filter(|&(_, t)| self.visible(t, scope))
            .collect();
        // Term ids depend on insertion order. Choose the same eight spellings on every copy.
        near.sort_unstable_by(|&(a, i), &(b, j)| a.cmp(&b).then_with(|| self.terms[i as usize].chars.cmp(&self.terms[j as usize].chars)));
        let Some(&(closest, _)) = near.first() else { return Vec::new() };
        near.into_iter()
            .take_while(|&(d, _)| d == closest)
            .take(ALTERNATIVES)
            .map(|(d, t)| (t, 1.0 - d as f32 / w.len() as f32))
            .collect()
    }
    fn frequency(&self, term: u32, scope: &Scope) -> usize {
        self.terms[term as usize].postings.iter().filter(|p| self.docs[p.doc as usize].as_ref().is_some_and(|d| scope.sees(d))).count()
    }
    fn prefixes(&mut self, w: &[char], scope: &Scope, wanted: &mut Vec<(u32, f32)>) {
        if w.len() < 3 || !w.iter().all(|c| c.is_alphabetic()) {
            return;
        }
        self.spell();
        // The first spelling trigram marks a word boundary. Count only visible postings before limiting.
        let Some(ids) = self.grams.get(&[' ', w[0], w[1]]) else { return };
        let mut terms = Vec::new();
        for &t in ids {
            let chars = &self.terms[t as usize].chars;
            if chars.starts_with(w) {
                let count = self.frequency(t, scope);
                if count > 0 {
                    terms.push((std::cmp::Reverse(count), chars, t));
                }
            }
        }
        terms.sort_unstable();
        wanted.extend(terms.into_iter().take(ALTERNATIVES).map(|(_, _, t)| (t, PREFIX_WEIGHT)));
    }
    fn visible(&self, term: u32, scope: &Scope) -> bool {
        self.terms[term as usize].postings.iter().any(|p| self.docs[p.doc as usize].as_ref().is_some_and(|d| scope.sees(d)))
    }

    pub fn search(&mut self, query: &str, scope: &Scope, limit: usize, prefixes: bool) -> Vec<Hit> {
        let (mut asked, mut hints) = (Vec::<String>::new(), Vec::<String>::new());
        words(query, |w| {
            if !is_stop(w) {
                asked.push(stem(w));
            } else if is_question(w) {
                hints.push(stem(w));
            }
        });
        hints.sort_unstable();
        hints.dedup();
        asked.sort_unstable();
        asked.dedup();
        let mut wanted: Vec<(u32, f32)> = Vec::new();
        for w in &asked {
            match self.ids.get(w.as_str()) {
                Some(&t) if self.visible(t, scope) => wanted.push((t, 1.0)),
                _ => wanted.extend(self.respell(&w.chars().collect::<Vec<_>>(), scope)),
            }
        }
        // A rare completion must never displace a whole word or a spelling match.
        if prefixes && wanted.is_empty() {
            for w in &asked {
                self.prefixes(&w.chars().collect::<Vec<_>>(), scope, &mut wanted);
            }
        }
        self.scores.resize(self.docs.len(), 0.0);
        // Only what the caller may see counts, so a score says nothing about anyone else's text.
        let (mut held, mut total) = (0, 0.0);
        for (&(audience, space), size) in &self.sizes {
            if scope.audiences.contains(&audience) && scope.spaces.contains(&space) {
                held += size.0;
                total += size.1;
            }
        }
        let average = (total / f64::from(held.max(1))).max(1.0) as f32;
        // Question words only reorder what the other words found.
        let content = wanted.len();
        if content > 0 {
            wanted.extend(hints.iter().filter_map(|w| self.ids.get(w.as_str())).map(|&t| (t, QUESTION_WEIGHT)));
        }
        let mut scores = std::mem::take(&mut self.scores);
        let mut touched = std::mem::take(&mut self.touched);
        for (i, (t, boost)) in wanted.into_iter().enumerate() {
            let list = &self.terms[t as usize].postings;
            let found_in = self.frequency(t, scope);
            let idf = idf(held, found_in) * boost;
            for p in list {
                let Some(d) = &self.docs[p.doc as usize] else { continue };
                let s = &mut scores[p.doc as usize];
                if *s == 0.0 {
                    if i >= content || !scope.sees(d) {
                        continue;
                    }
                    touched.push(p.doc);
                }
                *s += idf * p.weight * (K1 + 1.0) / (p.weight + K1 * (1.0 - B + B * d.length / average));
            }
        }
        let hits = touched.iter().map(|&doc| Hit { doc, score: scores[doc as usize] }).collect();
        for doc in touched.drain(..) {
            scores[doc as usize] = 0.0;
        }
        self.scores = scores;
        self.touched = touched;
        top(hits, limit)
    }

    pub fn nearest(&self, mut v: Vec<f32>, scope: &Scope, limit: usize, floor: f32) -> Vec<Hit> {
        let norm = v.iter().map(|x| x * x).sum::<f32>().sqrt();
        if norm == 0.0 {
            return Vec::new();
        }
        v.iter_mut().for_each(|x| *x /= norm);
        let mut hits = Vec::new();
        for (i, d) in self.docs.iter().enumerate() {
            let Some(d) = d else { continue };
            let Some(have) = &d.vector else { continue };
            if have.len() != v.len() || !scope.sees(d) {
                continue;
            }
            let score = dot(have, &v);
            if score > floor {
                hits.push(Hit { doc: i as u32, score });
            }
        }
        top(hits, limit)
    }

    /// The names this caller may read. Kept up to date from here on, last in line to be forgotten.
    fn caller(&mut self, scope: &Scope) -> Caller {
        self.settle();
        if let Some(at) = self.callers.iter().position(|r| r.scope == *scope) {
            return self.callers.remove(at);
        }
        let mut r = Caller { scope: scope.clone(), ..Caller::default() };
        for d in self.docs.iter().flatten() {
            if let Some(c) = d.claim.as_ref().filter(|_| scope.sees(d)) {
                r.count(&c.terms, true);
            }
        }
        if self.callers.len() >= MOST_CALLERS {
            self.callers.remove(0);
        }
        r
    }
    /// Entries of the same kind and space whose name covers the same ground as `text`, closest first. All that this caller may
    /// read: only the caller knows which ones count, and can stop at a few once the others are gone.
    pub fn lookalikes(&mut self, scope: &Scope, space: u32, kind: u32, text: &str, threshold: f32) -> Vec<Hit> {
        let caller = self.caller(scope);
        // A question leaves nothing behind: words not seen before get numbers past the end of the list.
        let mut unseen: HashMap<String, usize> = HashMap::new();
        let mut terms = Vec::new();
        words(text, |w| {
            if is_filler(w) {
                return;
            }
            let w = stem(w);
            terms.push(self.ids.get(&w).copied().unwrap_or_else(|| {
                let next = unseen.len();
                let at = *unseen.entry(w).or_insert(next);
                (self.terms.len() + at) as u32
            }));
        });
        terms.sort_unstable();
        terms.dedup();
        let mut hits = Vec::new();
        for doc in self.near(space, kind, &terms, threshold) {
            let Some(d) = self.docs[doc as usize].as_ref().filter(|d| scope.sees(d)) else { continue };
            let Some(c) = &d.claim else { continue };
            let score = sameness(&caller, &terms, &c.terms, threshold);
            if score >= threshold {
                hits.push(Hit { doc, score });
            }
        }
        self.callers.push(caller);
        hits.sort_unstable_by(best_first);
        hits
    }
    /// Names that may be this close.
    fn near(&mut self, space: u32, kind: u32, terms: &[u32], threshold: f32) -> Vec<u32> {
        let like = Gist { bits: bits(terms), words: terms.len() as u32, kind, space, ..Gist::default() };
        let mut found = Vec::new();
        self.seen.resize(self.docs.len(), false);
        for &t in telling(terms, threshold) {
            for &d in self.terms.get(t as usize).map(|x| &x.claims).into_iter().flatten() {
                if like.may_be(&self.gists[d as usize], threshold) && !std::mem::replace(&mut self.seen[d as usize], true) {
                    found.push(d);
                }
            }
        }
        for &doc in &found {
            self.seen[doc as usize] = false;
        }
        found
    }

    /// Every pair of entries that look like the same thing to this caller, closest first, for a curator to settle: the first
    /// `limit`, with all that are as close as the last of them, so the caller can order ties by name.
    pub fn competing(&mut self, scope: &Scope, threshold: f32, limit: usize) -> Rivals {
        let mut caller = self.caller(scope);
        let found = match caller.rivals.take() {
            Some((state, asked, found)) if state == self.state && asked == (threshold, limit) => found,
            _ => {
                // Which names are visited first only matters to a search that stops early. Whether it does is the same in any order.
                let found = self.rivals(&caller, threshold, limit, false);
                if found.stopped { self.rivals(&caller, threshold, limit, true) } else { found }
            }
        };
        caller.rivals = Some((self.state, (threshold, limit), found.clone()));
        self.callers.push(caller);
        found
    }
    /// With the words of every name in one order, rarest first, two names that are close share one near the start of both. How near
    /// follows from their number for a name inside another, and else from their weight too. So a family of siblings, each with a rare
    /// word of its own, is hardly looked at, however large it is: "Glove powder free S", "Glove powder free M".
    /// With `placed` it does not follow the order in which names were first met, which is slower: two copies that hold the same names
    /// stop at the same one.
    fn rivals(&mut self, caller: &Caller, threshold: f32, limit: usize, placed: bool) -> Rivals {
        let mut order: Vec<u32> = (0..caller.named.len() as u32).filter(|&t| caller.named[t as usize] > 0).collect();
        order.sort_by_cached_key(|&t| (caller.named[t as usize], self.terms[t as usize].place));
        let mut ranks = vec![0u32; caller.named.len()];
        for (&t, rank) in order.iter().zip(0..) {
            ranks[t as usize] = rank;
        }
        let weights: Vec<f32> = order.iter().map(|&t| caller.rarity(t)).collect();
        // The names met so far under their first word, under the others that weigh enough, and under the rest that count for a name inside another.
        let mut lists: [Vec<Vec<u32>>; 3] = std::array::from_fn(|_| vec![Vec::new(); order.len()]);
        let (mut pairs, mut looks, mut stopped) = (Vec::new(), 0, false);
        let (mut mine, mut found) = (Vec::<u32>::new(), Vec::<u32>::new());
        // What each name weighs, and each word of the name at hand.
        let (mut totals, mut own) = (vec![0f32; self.docs.len()], vec![0f32; ranks.len()]);
        self.seen.resize(self.docs.len(), false);
        let mut names: Vec<(u64, u32, &Claim)> = (0u32..)
            .zip(&self.docs)
            .filter_map(|(doc, d)| d.as_ref().filter(|d| caller.scope.sees(d) && caller.scope.audiences.contains(&self.gists[doc as usize].shown)).and_then(|d| d.claim.as_ref()).map(|c| (c.place, doc, c)))
            .filter(|(.., c)| !c.terms.is_empty())
            .collect();
        if placed {
            names.sort_unstable_by_key(|n| (n.0, n.1));
        }
        for (n, &(place, doc, c)) in names.iter().enumerate() {
            let g = self.gists[doc as usize];
            mine.clear();
            mine.extend(c.terms.iter().map(|&t| ranks[t as usize]));
            mine.sort_unstable();
            let inside = mine.len() + 1 - need(mine.len(), threshold);
            let total: f32 = mine.iter().map(|&r| weights[r as usize]).sum();
            totals[doc as usize] = total;
            c.terms.iter().for_each(|&t| own[t as usize] = weights[ranks[t as usize] as usize]);
            let (mut left, mut heavy) = (total, 0);
            while heavy < inside && (heavy == 0 || left >= threshold / (2.0 - threshold) * total * 0.999) {
                left -= weights[mine[heavy] as usize];
                heavy += 1;
            }
            for (at, &r) in mine[..inside].iter().enumerate() {
                for list in &lists[..if at == 0 { 3 } else if at < heavy { 2 } else { 1 }] {
                    let list = &list[r as usize];
                    looks += list.len();
                    for &other in list {
                        let o = &self.gists[other as usize];
                        if o.entry != g.entry && g.may_be(o, threshold) && !std::mem::replace(&mut self.seen[other as usize], true) {
                            found.push(other);
                        }
                    }
                }
                lists[if at == 0 { 0 } else if at < heavy { 1 } else { 2 }][r as usize].push(doc);
            }
            for other in found.drain(..) {
                self.seen[other as usize] = false;
                let Some(o) = self.docs[other as usize].as_ref().and_then(|d| d.claim.as_ref()) else { continue };
                // Most are not close, which takes far less to see than how close they are.
                let (both, weight) = o.terms.iter().map(|&t| own[t as usize]).fold((0, 0.0), |(n, sum), w| (n + usize::from(w > 0.0), sum + w));
                if both < c.terms.len().min(o.terms.len()) && 2.0 * weight < threshold * 0.999 * (total + totals[other as usize]) {
                    continue;
                }
                let score = sameness(caller, &c.terms, &o.terms, threshold);
                if score >= threshold {
                    let e = self.gists[other as usize].entry;
                    pairs.push((e.min(g.entry), e.max(g.entry), score));
                }
            }
            c.terms.iter().for_each(|&t| own[t as usize] = 0.0);
            // Names that read the same in two spaces have one place, so they go together.
            if (pairs.len() >= MOST_PAIRS || looks >= MOST_LOOKS) && names.get(n + 1).is_none_or(|next| next.0 != place) {
                stopped = true;
                break;
            }
        }
        // Two entries may pair through more than one version.
        pairs.sort_unstable_by(|a, b| (a.0, a.1).cmp(&(b.0, b.1)).then(b.2.total_cmp(&a.2)));
        pairs.dedup_by_key(|p| (p.0, p.1));
        pairs.sort_by(|a, b| b.2.total_cmp(&a.2));
        let total = pairs.len() as u32;
        if let Some(last) = pairs.get(limit.saturating_sub(1)).map(|p| p.2) {
            pairs.truncate(pairs.partition_point(|p| p.2 >= last));
        }
        Rivals { pairs, total, stopped }
    }
}
/// 0 to 1. When each name has a word the other lacks they may be siblings ("EU window", "US window"),
/// so rarer words count for more. When one name contains the other, every word counts the same.
fn sameness(caller: &Caller, a: &[u32], b: &[u32], threshold: f32) -> f32 {
    let both = shared(a, b);
    let plain = overlap(both, a, b);
    // Rare words usually differ and common ones match, so weighing them hardly ever raises a poor score.
    if both == a.len() || both == b.len() || plain < threshold {
        return plain;
    }
    let weigh = |list: &[u32]| list.iter().map(|&t| f64::from(caller.rarity(t))).sum::<f64>();
    let shared: f64 = a.iter().filter(|t| b.binary_search(t).is_ok()).map(|&t| f64::from(caller.rarity(t))).sum();
    // Rounded, so the order in which words were first met never shows.
    plain.min(((2.0 * shared / (weigh(a) + weigh(b)) * 1e6).round() / 1e6) as f32)
}

/// Written in lanes so the compiler can use SIMD.
fn dot(a: &[f32], b: &[f32]) -> f32 {
    let mut lanes = [0f32; 8];
    let ((x, x_rest), (y, y_rest)) = (a.as_chunks::<8>(), b.as_chunks::<8>());
    let rest: f32 = x_rest.iter().zip(y_rest).map(|(p, q)| p * q).sum();
    for (p, q) in x.iter().zip(y) {
        for i in 0..8 {
            lanes[i] += p[i] * q[i];
        }
    }
    lanes.iter().sum::<f32>() + rest
}

#[cfg(test)]
mod tests {
    use super::*;
    fn all() -> Scope {
        Scope { audiences: vec![0, 1], spaces: vec![0] }
    }
    fn sample() -> Index {
        let mut x = Index::default();
        x.add(0, 0, "Return window | returns window", "30 days", Some((0, "returns window Return window")));
        x.add(0, 0, "How long to return", "You have 30 days from delivery", Some((1, "returns how long")));
        x.add(1, 0, "Margin target", "secret margin", Some((0, "margin target")));
        x
    }
    #[test]
    fn search_image_preserves_scores_ties_and_misspellings() {
        let mut x = Index::default();
        x.add(0, 0, "", "", None);
        x.add(0, 0, "How to return", "Return items in 30 days 返送", None);
        x.add(0, 0, "How to return", "Return items in 30 days 返送", None);
        x.add(0, 0, "Window", "return window window", None);
        for i in (0..10).rev() {
            x.add(0, 0, &format!("parcel{i}"), "", None);
        }
        assert_eq!(x.search("parcelx", &all(), 20, true).len(), 8);
        let mut bytes = Vec::new();
        x.save_search(&mut bytes);
        let mut y = Index::load_search(&bytes).unwrap();
        for scope in [all(), Scope { audiences: vec![1], spaces: vec![0] }, Scope { audiences: vec![0], spaces: vec![1] }] {
            for q in ["how to return", "retrun windw", "returning 30", "返送", "parcelx", "par", "unknown"] {
                for limit in [1, 20] {
                    assert_eq!(x.search(q, &scope, limit, true), y.search(q, &scope, limit, true), "{q}");
                }
            }
        }
        let mut again = Vec::new();
        y.save_search(&mut again);
        assert_eq!(again, bytes);
    }
    #[test]
    fn search_image_rejects_damaged_records() {
        let mut x = Index::default();
        x.add(0, 0, "one", "", None);
        x.add(0, 0, "one", "", None);
        let mut bytes = Vec::new();
        x.save_search(&mut bytes);
        let n = bytes.len();
        for i in 0..n {
            assert!(Index::load_search(&bytes[..i]).is_none());
        }
        for (offset, value) in [(SEARCH_HEADER.len(), u32::MAX), (n - 20, u32::MAX), (n - 8, 0), (n - 8, 2), (n - 4, 0), (n - 4, 2), (n - 4, 5)] {
            let mut bad = bytes.clone();
            bad[offset..offset + 4].copy_from_slice(&value.to_le_bytes());
            assert!(Index::load_search(&bad).is_none());
        }
        let mut bad = bytes.clone();
        bad[n - 21] = 0xff;
        assert!(Index::load_search(&bad).is_none());
        bytes.push(0);
        assert!(Index::load_search(&bytes).is_none());
    }
    #[test]
    fn search_image_only_saves_plain_documents_in_one_scope() {
        let mut bytes = Vec::new();
        for (audience, space, claim) in [(1, 0, None), (0, 1, None), (0, 0, Some((0, "name")))] {
            let mut x = Index::default();
            x.add(audience, space, "one", "", claim);
            x.save_search(&mut bytes);
            x.settle();
            x.save_search(&mut bytes);
        }
        let mut x = Index::default();
        x.add(0, 0, "one", "", None);
        x.set_vector(0, vec![1.0]);
        x.save_search(&mut bytes);
        x.remove(0);
        x.save_search(&mut bytes);
        assert!(bytes.is_empty());
    }
    #[test]
    fn finds_words_stems_and_misspellings() {
        let mut x = sample();
        assert_eq!(x.search("returning", &all(), 10, true).len(), 2);
        assert_eq!(x.search("retrun windw", &all(), 10, true)[0].doc, 0);
        assert!(x.search("submarine telescope", &all(), 10, true).is_empty());
        assert!(x.search("the", &all(), 10, true).is_empty());
        assert!(x.search("how", &all(), 10, true).is_empty());
        assert_eq!(x.search("how do I return something", &all(), 10, true)[0].doc, 1);
    }
    #[test]
    fn word_beginnings_are_a_last_resort_in_the_readers_scope() {
        let mut x = Index::default();
        let public = Scope { audiences: vec![0], spaces: vec![0] };
        x.add(0, 0, "lighthouse 12345", "", None);
        let hits = x.search("lig", &public, 10, true);
        assert_eq!(hits.len(), 1);
        assert!(hits[0].score < x.search("lighthouse", &public, 10, true)[0].score);
        for q in ["li", "igh", "123"] {
            assert!(x.search(q, &public, 10, true).is_empty());
        }
        x.add(1, 0, "lig ligament", "", None);
        x.add(0, 1, "lig lighter", "", None);
        assert_eq!(x.search("lig", &public, 10, true), hits);
        assert_eq!(x.search("lig", &all(), 10, true)[0].doc, 1);
        x.add(0, 0, "light", "", None);
        for q in ["light", "ligh", "lights"] {
            let found = x.search(q, &public, 10, true);
            assert_eq!(found.len(), 1);
            assert_eq!(found[0].doc, 3);
        }
    }
    #[test]
    fn rare_beginnings_cannot_displace_a_common_word_or_its_spelling() {
        let mut x = Index::default();
        for _ in 0..20 {
            x.add(0, 0, "parcel", "", None);
        }
        x.add(0, 0, "lighthouse lightning ligament", "", None);
        for q in ["parcel", "parcl"] {
            let full = x.search(q, &all(), 30, true);
            assert_eq!(full.len(), 20);
            assert_eq!(x.search(&format!("{q} lig"), &all(), 30, true), full);
        }
    }
    #[test]
    fn prefix_limit_uses_visible_frequency_then_spelling() {
        let mut x = Index::default();
        for i in (0..10).rev() {
            x.add(0, 0, &format!("parcel{i}"), "", None);
        }
        x.add(0, 0, "parcel9", "", None);
        let public = Scope { audiences: vec![0], spaces: vec![0] };
        let hits = x.search("par", &public, 20, true);
        assert_eq!(hits.len(), ALTERNATIVES + 1);
        assert!(hits.iter().all(|h| h.doc != 1 && h.doc != 2));
        x.add(1, 0, "parcel8 parcel7", "", None);
        assert_eq!(x.search("par", &public, 20, true), hits);
    }
    #[test]
    fn hidden_documents_never_match() {
        let mut x = sample();
        let public = Scope { audiences: vec![0], spaces: vec![0] };
        assert!(x.search("margin", &public, 10, true).is_empty());
        assert!(x.search("margn", &public, 10, true).is_empty());
        assert!(x.search("days", &Scope { audiences: vec![0], spaces: vec![9] }, 10, true).is_empty());
    }
    #[test]
    fn removing_leaves_the_index_as_if_never_added() {
        let (mut a, mut b) = (sample(), sample());
        let n = b.add(0, 0, "Return parcel", "window days", Some((0, "return parcel")));
        b.set_vector(n, vec![1.0, 0.0]);
        b.remove(n);
        b.remove(n);
        for q in ["return window", "days", "parcel", "windw"] {
            assert_eq!(a.search(q, &all(), 10, true), b.search(q, &all(), 10, true), "{q}");
        }
        assert!(b.nearest(vec![1.0, 0.0], &all(), 5, 0.0).is_empty());
        assert!(b.lookalikes(&all(), 0, 0, "return parcel", 0.75).is_empty());
    }
    #[test]
    fn ranking_a_few_agrees_with_ranking_all() {
        let mut x = Index::default();
        for i in 0..500 {
            x.add(0, 0, &format!("item {i}"), &"parcel ".repeat(i % 7 + 1), None);
        }
        let full = x.search("parcel item", &all(), 0xffff, true);
        assert_eq!(full.len(), 500);
        assert_eq!(x.search("parcel item", &all(), 9, true), full[..9]);
    }
    #[test]
    fn lookalikes_are_rewordings_not_siblings() {
        let mut x = sample();
        assert_eq!(x.lookalikes(&all(), 0, 0, "return window days Return window days", 0.75)[0].doc, 0);
        assert!(x.lookalikes(&all(), 0, 1, "return window", 0.75).is_empty(), "another kind");
        assert!(x.lookalikes(&Scope { audiences: vec![0], spaces: vec![7] }, 7, 0, "return window", 0.75).is_empty(), "another space");
        x.add(0, 0, "", "", Some((0, "returns window eu")));
        assert!(x.lookalikes(&all(), 0, 0, "returns window us", 0.75).iter().all(|h| h.doc == 0));
        let pairs = x.competing(&all(), 0.75, 10).pairs;
        assert_eq!((pairs[0].0, pairs[0].1), (0, 3));
    }
    #[test]
    fn skipping_common_words_loses_no_lookalike() {
        // Names drawn from few words, so many are close. Compare with scoring every pair directly.
        let w = ["return", "window", "parcel", "refund", "carton", "label", "order", "days"];
        let mut x = Index::default();
        let mut seed = 7u32;
        let mut names = Vec::new();
        for _ in 0..300 {
            let name: Vec<&str> = (0..6)
                .filter_map(|i| {
                    seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12345);
                    (i == 0 || (seed >> 16) & 1 == 0).then_some(w[(seed >> 20) as usize % w.len()])
                })
                .collect();
            x.add(0, 0, "", "", Some((0, &name.join(" "))));
            names.push(name.join(" "));
        }
        let caller = x.caller(&all());
        for threshold in [0.5, 0.75] {
            for n in &names {
                let terms = x.claim_terms(n);
                let want: Vec<Hit> = (0..300)
                    .map(|doc| Hit { doc, score: sameness(&caller, &terms, &x.docs[doc as usize].as_ref().unwrap().claim.as_ref().unwrap().terms, threshold) })
                    .filter(|h| h.score >= threshold)
                    .collect();
                assert_eq!(x.lookalikes(&all(), 0, 0, n, threshold), top(want, usize::MAX), "{n}");
            }
        }
    }
    #[test]
    fn pairs_kept_up_to_date_equal_pairs_worked_out_afresh() {
        let w = ["return", "window", "parcel", "refund", "carton", "label", "order", "days", "sample", "freezer"];
        let mut seed = 11u32;
        let mut next = |n: usize| {
            seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12345);
            (seed >> 16) as usize % n
        };
        let (mut kept, mut held) = (Index::default(), Vec::<(u32, String)>::new());
        for _ in 0..60 {
            for _ in 0..next(6) {
                let name = (0..next(4) + 2).map(|_| w[next(w.len())]).collect::<Vec<_>>().join(" ");
                held.push((kept.add(0, 0, "", "", Some((0, &name))), name));
            }
            for _ in 0..next(4) {
                if !held.is_empty() {
                    kept.remove(held.swap_remove(next(held.len())).0);
                }
            }
            let mut fresh = Index::default();
            let names: HashMap<u32, String> = held.iter().map(|(_, n)| (fresh.add(0, 0, "", "", Some((0, n))), n.clone())).collect();
            let old: HashMap<u32, String> = held.iter().cloned().collect();
            let told = |pairs: Vec<(u32, u32, f32)>, by: &HashMap<u32, String>| {
                let mut v: Vec<_> = pairs.iter().map(|(a, b, s)| { let mut p = [by[a].clone(), by[b].clone()]; p.sort(); (p, (s * 1e4) as u32) }).collect();
                v.sort();
                v
            };
            assert_eq!(told(kept.competing(&all(), 0.75, usize::MAX).pairs, &old), told(fresh.competing(&all(), 0.75, usize::MAX).pairs, &names));
            // A name may go and come back, before or after anyone looks.
            if let Some((doc, name)) = held.first() {
                kept.name(*doc, 0, *doc, 0, "");
                if next(2) == 0 {
                    assert!(kept.competing(&all(), 0.75, 10).pairs.iter().all(|p| p.0 != *doc && p.1 != *doc));
                }
                kept.name(*doc, 0, *doc, 0, name);
                assert_eq!(told(kept.competing(&all(), 0.75, usize::MAX).pairs, &old), told(fresh.competing(&all(), 0.75, usize::MAX).pairs, &names));
            }
        }
    }
    #[test]
    fn rivals_are_those_found_by_comparing_every_two_names() {
        let mut seed = 5u32;
        let mut next = |n: usize| {
            seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12345);
            (seed >> 16) as usize % n
        };
        let mut compared = 0;
        // Few words make many close names, and many words make few.
        for (words, names) in [(6, 200), (12, 400), (60, 600), (400, 600)] {
            let mut x = Index::default();
            for i in 0..names as u32 {
                // The smaller of two draws, so some words are common and some rare.
                let name = (0..next(8) + 1).map(|_| format!("w{}", next(words).min(next(words)))).collect::<Vec<_>>().join(" ");
                let doc = x.add(next(3) as u32, next(4) as u32 / 3, "", "", None);
                x.name(doc, next(4) as u32 / 3, i - i % 7 % 2, if next(9) == 0 { 2 } else { 0 }, &name);
            }
            for scope in [all(), Scope { audiences: vec![0, 1, 2], spaces: vec![0, 1] }] {
                let caller = x.caller(&scope);
                let may = |d: usize| scope.sees(x.docs[d].as_ref().unwrap()) && scope.audiences.contains(&x.gists[d].shown);
                let terms = |d: usize| &x.docs[d].as_ref().unwrap().claim.as_ref().unwrap().terms;
                let mut want = std::collections::BTreeMap::new();
                for a in (0..names).filter(|&d| may(d)) {
                    for b in (0..a).filter(|&d| may(d)) {
                        let (g, o) = (x.gists[a], x.gists[b]);
                        let score = sameness(&caller, terms(a), terms(b), 0.75);
                        if (g.space, g.kind) == (o.space, o.kind) && g.entry != o.entry && score >= 0.75 {
                            let best = want.entry((g.entry.min(o.entry), g.entry.max(o.entry))).or_insert(score);
                            *best = best.max(score);
                        }
                    }
                }
                x.callers.push(caller);
                let found = x.competing(&scope, 0.75, usize::MAX);
                assert!(!found.stopped);
                compared += want.len();
                assert_eq!(found.total as usize, want.len());
                assert!(found.pairs.is_sorted_by(|a, b| a.2 >= b.2));
                assert_eq!(found.pairs.iter().map(|p| ((p.0, p.1), p.2)).collect::<std::collections::BTreeMap<_, _>>(), want, "{words} words");
                // The first few come with all that tie with the last of them.
                let few = x.competing(&scope, 0.75, 3);
                assert_eq!((few.total, &few.pairs[..]), (found.total, &found.pairs[..found.pairs.partition_point(|p| p.2 >= found.pairs.get(2).map_or(0.0, |x| x.2))]));
            }
        }
        assert!(compared > 1000, "{compared}");
    }
    #[test]
    fn siblings_and_hidden_names_never_crowd_out_a_rival() {
        let everyone = Scope { audiences: vec![0, 1], spaces: vec![0] };
        let public = Scope { audiences: vec![0], spaces: vec![0] };
        for audience in [0, 1] {
            let mut x = Index::default();
            for i in 0..3000 {
                x.add(audience, 0, "", "", Some((0, &format!("nitrile examination glove powder free x{i}"))));
            }
            // Many names that do compete, which only some may see.
            for _ in 0..500 {
                x.add(1, 0, "", "", Some((0, "merger price plan")));
            }
            let (a, b) = (x.add(0, 0, "", "", Some((0, "ups pickup cutoff"))), x.add(0, 0, "", "", Some((0, "ups pickup cutoff time"))));
            assert_eq!(x.competing(&public, 0.75, 10), Rivals { pairs: vec![(a, b, 6.0 / 7.0)], total: 1, stopped: false });
            assert!(x.competing(&everyone, 0.75, 10).stopped);
        }
    }
    #[test]
    fn a_search_that_stops_early_does_not_depend_on_what_happened_before() {
        let mut seed = 3u32;
        let mut next = |n: usize| {
            seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12345);
            (seed >> 16) as usize % n
        };
        let scope = Scope { audiences: vec![0], spaces: vec![0, 1] };
        let name = |i: usize, turn: usize| format!("acme nitrile examination glove powder free textured blue disposable box hundred count x{i} y{}", turn % 7);
        // Among many others, or the words the family shares would be too common to count.
        let others = |x: &mut Index| (0..10_000).for_each(|i| { x.add(0, 0, "", "", Some((1, &format!("z{i}")))); });
        let mut kept = Index::default();
        let mut held: Vec<(u32, usize)> = (0..700).map(|i| (kept.add(0, i as u32 % 2, "", "", None), 0)).collect();
        for (i, h) in held.iter().enumerate() {
            kept.name(h.0, 0, i as u32, 0, &name(i / 2, 0));
        }
        others(&mut kept);
        for _ in 0..3 {
            for _ in 0..100 {
                let i = next(held.len());
                kept.remove(held[i].0);
                held[i] = (kept.add(0, i as u32 % 2, "", "", None), next(100));
                kept.name(held[i].0, 0, i as u32, 0, &name(i / 2, held[i].1));
            }
            let mut fresh = Index::default();
            others(&mut fresh);
            for i in (0..held.len()).rev() {
                // Another order, and other numbers for the spaces.
                let doc = fresh.add(0, 1 - i as u32 % 2, "", "", None);
                fresh.name(doc, 0, i as u32, 0, &name(i / 2, held[i].1));
            }
            let (a, b) = (kept.competing(&scope, 0.5, usize::MAX), fresh.competing(&scope, 0.5, usize::MAX));
            assert!(a.stopped);
            assert_eq!(a, b);
        }
    }
    #[test]
    fn a_score_says_nothing_about_names_the_caller_may_not_read() {
        let public = Scope { audiences: vec![0], spaces: vec![0] };
        let (mut with, mut without) = (Index::default(), Index::default());
        for x in [&mut with, &mut without] {
            for name in ["courier pickup hours monday", "courier pickup hours friday", "ups cutoff", "fedex cutoff"] {
                x.add(0, 0, "", "", Some((0, name)));
            }
        }
        for asked in [false, true] {
            for i in 0..60 {
                with.add(1, i % 2, "", "", Some((0, &format!("monday friday deal{i} {asked}"))));
            }
            assert_eq!(with.competing(&public, 0.1, 10), without.competing(&public, 0.1, 10));
            assert_eq!(with.lookalikes(&public, 0, 0, "courier pickup hours sunday", 0.5), without.lookalikes(&public, 0, 0, "courier pickup hours sunday", 0.5));
        }
    }
    #[test]
    fn versions_of_one_entry_are_not_rivals() {
        let mut x = Index::default();
        for entry in [0, 0, 1, 0] {
            let doc = x.add(0, 0, "", "", None);
            x.name(doc, 0, entry, 0, "returns window");
        }
        assert_eq!(x.competing(&all(), 0.75, 10), Rivals { pairs: vec![(0, 1, 1.0)], total: 1, stopped: false });
    }
    #[test]
    fn versions_of_one_entry_and_ended_ones_are_not_rivals() {
        let mut x = Index::default();
        let of = [1, 1, 2, 1];
        for _ in of {
            x.add(0, 0, "", "", None);
        }
        // Each document is a version of an entry; those not named have ended.
        let mut told = |standing: &[u32]| {
            for (doc, entry) in (0..).zip(of) {
                x.name(doc, 0, entry, 0, if standing.contains(&doc) { "returns window" } else { "" });
            }
            x.competing(&all(), 0.75, 10).pairs
        };
        assert_eq!(told(&[0, 1, 2, 3]), [(1, 2, 1.0)]);
        // One ends, and comes back.
        assert_eq!(told(&[1, 2, 3]), [(1, 2, 1.0)]);
        assert_eq!(told(&[0, 1, 3]), []);
        assert_eq!(told(&[0, 2]), [(1, 2, 1.0)]);
    }
    #[test]
    fn vectors_rank_by_angle() {
        let mut x = sample();
        x.set_vector(0, vec![2.0; 9]);
        x.set_vector(1, (0..9).map(|i| i as f32).collect());
        let hits = x.nearest(vec![1.0; 9], &all(), 5, 0.25);
        assert_eq!(hits[0].doc, 0);
        assert!((hits[0].score - 1.0).abs() < 1e-5);
        assert!(x.nearest(vec![1.0; 3], &all(), 5, 0.0).is_empty(), "another size");
    }
}
