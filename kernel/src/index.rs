//! The search index: every version in force or scheduled, held in memory.
//! Text is ranked by BM25 with misspelling repair, vectors by cosine, and new names are compared with existing ones.

use crate::text::{distance, is_filler, is_question, is_stop, stem, words};
use std::cmp::Reverse;
use std::collections::{BinaryHeap, HashMap};
use std::hash::{BuildHasherDefault, Hasher};

const HEAD_WEIGHT: f32 = 4.0;
const K1: f32 = 1.2;
const B: f32 = 0.75;
const QUESTION_WEIGHT: f32 = 0.3;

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
    /// How many names use this word, and those for which it is one of the rarer ones.
    named: u32,
    claims: Vec<u32>,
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
    kind: u32,
    terms: Vec<u32>,
}
/// A claim in one cache line, enough to rule out most candidates without looking further.
#[derive(Clone, Copy, Default)]
struct Gist {
    bits: u64,
    words: u32,
    kind: u32,
    space: u32,
}
fn bits(terms: &[u32]) -> u64 {
    terms.iter().fold(0, |b, t| b | 1 << (t.wrapping_mul(0x9E37_79B1) >> 26))
}
/// Which documents a caller may see.
pub struct Scope {
    pub audiences: Vec<u32>,
    pub spaces: Vec<u32>,
}
impl Scope {
    fn sees(&self, d: &Doc) -> bool {
        self.audiences.contains(&d.audience) && self.spaces.contains(&d.space)
    }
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
    /// Names held, for weighing the words in them.
    count: u32,
    /// Pairs of names that may be one topic with the best score each could get, best first,
    /// and which names they were worked out for.
    pairs: Vec<(u32, u32, f32)>,
    paired: Vec<bool>,
    /// Names not looked at yet.
    waiting: Vec<(u32, u32, String)>,
    // Reused between searches.
    scores: Vec<f32>,
    touched: Vec<u32>,
    seen: Vec<bool>,
}

/// Close pairs kept at once.
const MOST_PAIRS: usize = 100_000;
/// The lowest threshold `lookalikes` answers for.
const LOOSEST: f32 = 0.5;
/// The words of a name that any close match must share one of. Two names this close have at least `need` words in
/// common, so with all words in one fixed order the last one they share is among the last `len - need + 1` of each.
/// New words get higher numbers, so the last ones are the rarer ones and few names need comparing.
fn telling(terms: &[u32], threshold: f32) -> &[u32] {
    let need = (threshold / (2.0 - threshold) * terms.len() as f32 - 1e-4).ceil() as usize;
    &terms[need.max(1).min(terms.len().max(1)) - 1..]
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
    fn intern(&mut self, w: &str) -> u32 {
        if let Some(&id) = self.ids.get(w) {
            return id;
        }
        let id = self.terms.len() as u32;
        self.terms.push(Term { chars: w.chars().collect(), postings: Vec::new(), dead: 0, named: 0, claims: Vec::new() });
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
            self.name(doc, kind, text);
        }
        self.gists.push(Gist::default());
        self.docs.push(Some(Doc { audience, space, length, terms: found.into_iter().map(|x| x.0).collect(), claim: None, vector: None }));
        self.count += 1;
        let size = self.sizes.entry((audience, space)).or_default();
        size.0 += 1;
        size.1 += f64::from(length);
        doc
    }
    /// Says what a document is about, so it can be compared with others of its kind.
    pub fn name(&mut self, doc: u32, kind: u32, text: &str) {
        self.waiting.push((doc, kind, text.to_string()));
    }
    /// Only comparing names needs them split and listed, so a program that just reads never pays for it.
    fn settle(&mut self) {
        for (doc, kind, text) in std::mem::take(&mut self.waiting) {
            if self.docs.get(doc as usize).is_none_or(Option::is_none) {
                continue;
            }
            let terms = self.claim_terms(&text);
            for &t in &terms {
                self.terms[t as usize].named += 1;
            }
            for &t in telling(&terms, LOOSEST) {
                self.terms[t as usize].claims.push(doc);
            }
            if let Some(d) = &mut self.docs[doc as usize] {
                self.gists[doc as usize] = Gist { bits: bits(&terms), words: terms.len() as u32, kind, space: d.space };
                d.claim = Some(Claim { kind, terms });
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

    pub fn remove(&mut self, doc: u32) {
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
        let claimed = d.claim.map(|c| c.terms).unwrap_or_default();
        for &t in &claimed {
            self.terms[t as usize].named -= 1;
        }
        for &t in telling(&claimed, LOOSEST) {
            let c = &mut self.terms[t as usize].claims;
            if let Ok(i) = c.binary_search(&doc) {
                c.remove(i);
            }
        }
        self.count -= 1;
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
        near.sort_unstable();
        let Some(&(closest, _)) = near.first() else { return Vec::new() };
        near.into_iter()
            .take_while(|&(d, _)| d == closest)
            .take(8)
            .map(|(d, t)| (t, 1.0 - d as f32 / w.len() as f32))
            .collect()
    }
    fn visible(&self, term: u32, scope: &Scope) -> bool {
        self.terms[term as usize].postings.iter().any(|p| self.docs[p.doc as usize].as_ref().is_some_and(|d| scope.sees(d)))
    }

    pub fn search(&mut self, query: &str, scope: &Scope, limit: usize) -> Vec<Hit> {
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
                // Only a word that leads nowhere is treated as a misspelling.
                _ => wanted.extend(self.respell(&w.chars().collect::<Vec<_>>(), scope)),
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
            let found_in = list.iter().filter(|p| self.docs[p.doc as usize].as_ref().is_some_and(|d| scope.sees(d))).count();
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

    /// Entries of the same kind and space whose name covers the same ground as `text`, closest first. All of them: the
    /// caller knows which ones count, and can only stop at a few once the others are gone.
    pub fn lookalikes(&mut self, space: u32, kind: u32, text: &str, threshold: f32) -> Vec<Hit> {
        self.settle();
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
        self.alike(space, kind, &terms, threshold)
    }
    fn rarity(&self, term: u32) -> f32 {
        idf(self.count, self.terms.get(term as usize).map_or(0, |t| t.named as usize))
    }
    fn alike(&mut self, space: u32, kind: u32, terms: &[u32], threshold: f32) -> Vec<Hit> {
        let mut hits = Vec::new();
        for doc in self.near(space, kind, terms, threshold) {
            let Some(c) = self.claim(doc) else { continue };
            let score = self.sameness(terms, &c.terms, threshold);
            if score >= threshold {
                hits.push(Hit { doc, score });
            }
        }
        top(hits, usize::MAX)
    }
    fn claim(&self, doc: u32) -> Option<&Claim> {
        self.docs[doc as usize].as_ref().and_then(|d| d.claim.as_ref())
    }
    /// Names that may be this close. How rare a word is plays no part, so a name leaves or joins only when it changes.
    fn near(&mut self, space: u32, kind: u32, terms: &[u32], threshold: f32) -> Vec<u32> {
        let mine = bits(terms);
        let mut found = Vec::new();
        self.seen.resize(self.docs.len(), false);
        for &t in telling(terms, threshold) {
            let Some(term) = self.terms.get(t as usize) else { continue };
            for &d in &term.claims {
                let g = self.gists[d as usize];
                // Each bit only this name has stands for at least one word the other lacks.
                let shared = terms.len() as u32 - (mine & !g.bits).count_ones();
                if g.kind != kind || g.space != space || 2.0 * (shared as f32) < threshold * (terms.len() as u32 + g.words) as f32 {
                    continue;
                }
                if !std::mem::replace(&mut self.seen[d as usize], true) {
                    found.push(d);
                }
            }
        }
        for &doc in &found {
            self.seen[doc as usize] = false;
        }
        found
    }
    /// 0 to 1. When each name has a word the other lacks they may be siblings ("EU window", "US window"),
    /// so rarer words count for more. When one name contains the other, every word counts the same.
    fn sameness(&self, a: &[u32], b: &[u32], threshold: f32) -> f32 {
        let both = shared(a, b);
        let plain = overlap(both, a, b);
        // Rare words usually differ and common ones match, so weighing them hardly ever raises a poor score.
        if both == a.len() || both == b.len() || plain < threshold {
            return plain;
        }
        let weigh = |list: &[u32]| list.iter().map(|&t| self.rarity(t)).sum::<f32>();
        let shared: f32 = a.iter().filter(|t| b.binary_search(t).is_ok()).map(|&t| self.rarity(t)).sum();
        plain.min(2.0 * shared / (weigh(a) + weigh(b)))
    }

    /// Every pair of existing entries that look like the same thing, closest first, for a curator to settle.
    /// `standing` holds the documents that count, each with a number above 0 for its entry: a version that ended competes
    /// with nothing, and versions of one entry are not rivals.
    /// Only names that count since the last call are compared, so this costs as much as the change.
    /// Pairs as close as the last one asked for all come along, so the caller can order ties by name.
    pub fn competing(&mut self, threshold: f32, limit: usize, standing: &[(u32, u32)]) -> Vec<(u32, u32, f32)> {
        self.settle();
        let mut entry = vec![0; self.docs.len()];
        for &(doc, of) in standing {
            entry[doc as usize] = of;
        }
        self.pairs.retain(|&(a, b, _)| entry[a as usize] > 0 && entry[b as usize] > 0);
        self.paired.resize(entry.len(), false);
        for (paired, of) in self.paired.iter_mut().zip(&entry) {
            *paired &= *of > 0;
        }
        for i in 0..entry.len() as u32 {
            if entry[i as usize] == 0 || std::mem::replace(&mut self.paired[i as usize], true) {
                continue;
            }
            let Some(d) = &self.docs[i as usize] else { continue };
            let Some(c) = &d.claim else { continue };
            let (space, kind, terms) = (d.space, c.kind, c.terms.clone());
            for other in self.near(space, kind, &terms, threshold) {
                // Two new names meet twice, so the later one takes the pair.
                if !self.paired[other as usize] || entry[other as usize] == entry[i as usize] {
                    continue;
                }
                let Some(o) = self.claim(other) else { continue };
                let most = overlap(shared(&terms, &o.terms), &terms, &o.terms);
                if most >= threshold {
                    self.pairs.push((other, i, most));
                }
            }
            // So many near-copies are a problem to fix first. The rest wait their turn.
            if self.pairs.len() >= MOST_PAIRS {
                break;
            }
        }
        // Already in order but for the new ones at the end.
        self.pairs.sort_by(|a, b| b.2.total_cmp(&a.2));
        let mut out: Vec<(u32, u32, f32)> = Vec::new();
        // The scores that make the list so far, worst on top. Scores are positive, so their bits sort as they do.
        let mut best = BinaryHeap::new();
        for &(a, b, most) in &self.pairs {
            if best.len() >= limit && best.peek().is_some_and(|w: &Reverse<u32>| most.to_bits() < w.0) {
                break;
            }
            let (Some(x), Some(y)) = (self.claim(a), self.claim(b)) else { continue };
            let score = self.sameness(&x.terms, &y.terms, threshold);
            if score >= threshold {
                out.push((a, b, score));
                best.push(Reverse(score.to_bits()));
                if best.len() > limit {
                    best.pop();
                }
            }
        }
        out.sort_unstable_by(|a, b| b.2.total_cmp(&a.2));
        if let Some(last) = out.get(limit.saturating_sub(1)).map(|p| p.2) {
            out.truncate(out.partition_point(|p| p.2 >= last));
        }
        out
    }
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
    /// Every one of these an entry of its own.
    fn each(docs: &[u32]) -> Vec<(u32, u32)> {
        docs.iter().map(|&d| (d, d + 1)).collect()
    }
    fn sample() -> Index {
        let mut x = Index::default();
        x.add(0, 0, "Return window | returns window", "30 days", Some((0, "returns window Return window")));
        x.add(0, 0, "How long to return", "You have 30 days from delivery", Some((1, "returns how long")));
        x.add(1, 0, "Margin target", "secret margin", Some((0, "margin target")));
        x
    }
    #[test]
    fn finds_words_stems_and_misspellings() {
        let mut x = sample();
        assert_eq!(x.search("returning", &all(), 10).len(), 2);
        assert_eq!(x.search("retrun windw", &all(), 10)[0].doc, 0);
        assert!(x.search("submarine telescope", &all(), 10).is_empty());
        assert!(x.search("the", &all(), 10).is_empty());
        assert!(x.search("how", &all(), 10).is_empty());
        assert_eq!(x.search("how do I return something", &all(), 10)[0].doc, 1);
    }
    #[test]
    fn hidden_documents_never_match() {
        let mut x = sample();
        let public = Scope { audiences: vec![0], spaces: vec![0] };
        assert!(x.search("margin", &public, 10).is_empty());
        assert!(x.search("margn", &public, 10).is_empty());
        assert!(x.search("days", &Scope { audiences: vec![0], spaces: vec![9] }, 10).is_empty());
    }
    #[test]
    fn removing_leaves_the_index_as_if_never_added() {
        let (mut a, mut b) = (sample(), sample());
        let n = b.add(0, 0, "Return parcel", "window days", Some((0, "return parcel")));
        b.set_vector(n, vec![1.0, 0.0]);
        b.remove(n);
        b.remove(n);
        for q in ["return window", "days", "parcel", "windw"] {
            assert_eq!(a.search(q, &all(), 10), b.search(q, &all(), 10), "{q}");
        }
        assert!(b.nearest(vec![1.0, 0.0], &all(), 5, 0.0).is_empty());
        assert!(b.lookalikes(0, 0, "return parcel", 0.75).is_empty());
    }
    #[test]
    fn ranking_a_few_agrees_with_ranking_all() {
        let mut x = Index::default();
        for i in 0..500 {
            x.add(0, 0, &format!("item {i}"), &"parcel ".repeat(i % 7 + 1), None);
        }
        let full = x.search("parcel item", &all(), 0xffff);
        assert_eq!(full.len(), 500);
        assert_eq!(x.search("parcel item", &all(), 9), full[..9]);
    }
    #[test]
    fn lookalikes_are_rewordings_not_siblings() {
        let mut x = sample();
        assert_eq!(x.lookalikes(0, 0, "return window days Return window days", 0.75)[0].doc, 0);
        assert!(x.lookalikes(0, 1, "return window", 0.75).is_empty(), "another kind");
        assert!(x.lookalikes(7, 0, "return window", 0.75).is_empty(), "another space");
        x.add(0, 0, "", "", Some((0, "returns window eu")));
        assert!(x.lookalikes(0, 0, "returns window us", 0.75).iter().all(|h| h.doc == 0));
        let pairs = x.competing(0.75, 10, &each(&[0, 1, 2, 3]));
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
        x.settle();
        for threshold in [0.5, 0.75] {
            for n in &names {
                let terms = x.claim_terms(n);
                let all: Vec<Hit> = (0..300)
                    .map(|doc| Hit { doc, score: x.sameness(&terms, &x.docs[doc as usize].as_ref().unwrap().claim.as_ref().unwrap().terms, threshold) })
                    .filter(|h| h.score >= threshold)
                    .collect();
                assert_eq!(x.lookalikes(0, 0, n, threshold), top(all, usize::MAX), "{n}");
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
            for limit in [1000, 5] {
                let docs = |by: &HashMap<u32, String>| each(&by.keys().copied().collect::<Vec<_>>());
                assert_eq!(told(kept.competing(0.75, limit, &docs(&old)), &old), told(fresh.competing(0.75, limit, &docs(&names)), &names));
            }
        }
    }
    #[test]
    fn versions_of_one_entry_and_ended_ones_are_not_rivals() {
        let mut x = Index::default();
        for _ in 0..4 {
            x.add(0, 0, "", "", Some((0, "returns window")));
        }
        let mut told = |standing: &[(u32, u32)]| {
            let mut pairs: Vec<_> = x.competing(0.75, 10, standing).into_iter().map(|p| (p.0, p.1)).collect();
            pairs.sort_unstable();
            pairs
        };
        assert_eq!(told(&[(0, 1), (1, 1), (2, 2), (3, 1)]), [(0, 2), (1, 2), (2, 3)]);
        // One ends, and comes back.
        assert_eq!(told(&[(1, 1), (2, 2), (3, 1)]), [(1, 2), (2, 3)]);
        assert_eq!(told(&[(0, 1), (2, 2)]), [(2, 0)]);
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
