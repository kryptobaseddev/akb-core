//! Words: splitting, stop words, stemming, and how close two spellings are.

const STOP: &[&str] = &[
    "a", "an", "and", "any", "are", "as", "at", "be", "but", "by", "can", "could", "did", "do", "does", "for", "from",
    "get", "had", "has", "have", "how", "i", "if", "in", "into", "is", "it", "its", "just", "me", "my", "of", "on",
    "or", "our", "should", "so", "than", "that", "the", "their", "them", "then", "there", "these", "they", "this",
    "to", "us", "was", "we", "were", "what", "when", "where", "which", "who", "will", "with", "would", "you", "your",
];

/// Question words say little alone, but "how" in both question and headline is a good sign.
pub fn is_question(word: &str) -> bool {
    matches!(word, "how" | "what" | "when" | "where" | "which" | "who")
}
/// Drops a plural ending and nothing more. Full stemming would make one topic of "university" and "universe".
pub fn singular(w: &str) -> String {
    let cut = |n: usize| w[..w.len() - n].to_string();
    if !w.is_ascii() || w.len() < 4 || !w.ends_with('s') || ["ss", "us", "is"].iter().any(|e| w.ends_with(e)) {
        return w.to_string();
    }
    if w.ends_with("ies") && w.len() > 4 {
        return cut(3) + "y";
    }
    if ["sses", "xes", "ches", "shes", "zzes"].iter().any(|e| w.ends_with(e)) {
        return cut(2);
    }
    cut(1)
}
/// Words that never tell two names apart. "US" does, although "us" is a stop word.
pub fn is_filler(word: &str) -> bool {
    word != "us" && is_stop(word)
}
pub fn is_stop(word: &str) -> bool {
    STOP.binary_search(&word).is_ok()
}

/// Scripts written without spaces between words.
fn unspaced(c: char) -> bool {
    matches!(c as u32, 0x0E00..=0x0EFF | 0x1000..=0x109F | 0x1780..=0x17FF | 0x3040..=0x30FF | 0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0xF900..=0xFAFF | 0x20000..=0x3FFFF)
}

/// Lower-case words. Runs of unspaced script become overlapping pairs, so any two characters can be found.
pub fn words(text: &str, mut each: impl FnMut(&str)) {
    let mut word = String::new();
    let mut run: Vec<char> = Vec::new();
    let flush_run = |run: &mut Vec<char>, each: &mut dyn FnMut(&str)| {
        if run.len() == 1 {
            each(&run[0].to_string());
        }
        for pair in run.windows(2) {
            each(&pair.iter().collect::<String>());
        }
        run.clear();
    };
    for c in text.chars() {
        if unspaced(c) {
            if !word.is_empty() {
                each(&word);
                word.clear();
            }
            run.push(c);
            continue;
        }
        if !run.is_empty() {
            flush_run(&mut run, &mut each);
        }
        if c.is_alphanumeric() {
            word.extend(c.to_lowercase());
        } else if !word.is_empty() {
            each(&word);
            word.clear();
        }
    }
    if !run.is_empty() {
        flush_run(&mut run, &mut each);
    }
    if !word.is_empty() {
        each(&word);
    }
}

/// Porter's stemmer for English. Words with other letters or digits pass through unchanged.
pub fn stem(word: &str) -> String {
    if word.len() < 3 || !word.bytes().all(|b| b.is_ascii_lowercase()) {
        return word.to_string();
    }
    let mut s = Stem { b: word.as_bytes().to_vec() };
    s.run();
    String::from_utf8(s.b).unwrap_or_default()
}

struct Stem {
    b: Vec<u8>,
}
impl Stem {
    fn consonant(&self, i: usize) -> bool {
        match self.b[i] {
            b'a' | b'e' | b'i' | b'o' | b'u' => false,
            b'y' => i == 0 || !self.consonant(i - 1),
            _ => true,
        }
    }
    /// Number of vowel-consonant sequences in the first `n` letters.
    fn measure(&self, n: usize) -> usize {
        let mut m = 0;
        let mut vowel = false;
        for i in 0..n {
            let c = self.consonant(i);
            if c && vowel {
                m += 1;
            }
            vowel = !c;
        }
        m
    }
    fn has_vowel(&self, n: usize) -> bool {
        (0..n).any(|i| !self.consonant(i))
    }
    fn ends(&self, suffix: &str) -> Option<usize> {
        self.b.ends_with(suffix.as_bytes()).then(|| self.b.len() - suffix.len())
    }
    fn double(&self) -> bool {
        let n = self.b.len();
        n >= 2 && self.b[n - 1] == self.b[n - 2] && self.consonant(n - 1)
    }
    fn cvc(&self, n: usize) -> bool {
        n >= 3
            && self.consonant(n - 1)
            && !self.consonant(n - 2)
            && self.consonant(n - 3)
            && !matches!(self.b[n - 1], b'w' | b'x' | b'y')
    }
    fn set(&mut self, at: usize, with: &str) {
        self.b.truncate(at);
        self.b.extend_from_slice(with.as_bytes());
    }
    /// Applies the first matching suffix if the part before it is long enough.
    fn table(&mut self, rules: &[(&str, &str)], min: usize) {
        for (from, to) in rules {
            if let Some(at) = self.ends(from) {
                if self.measure(at) > min {
                    self.set(at, to);
                }
                return;
            }
        }
    }
    fn run(&mut self) {
        if let Some(at) = self.ends("sses") {
            self.set(at, "ss");
        } else if let Some(at) = self.ends("ies") {
            self.set(at, "i");
        } else if self.ends("ss").is_none()
            && let Some(at) = self.ends("s")
        {
            self.set(at, "");
        }

        if let Some(at) = self.ends("eed") {
            if self.measure(at) > 0 {
                self.set(at, "ee");
            }
        } else if let Some(at) = self.ends("ed").or_else(|| self.ends("ing"))
            && self.has_vowel(at)
        {
            self.set(at, "");
            if ["at", "bl", "iz"].iter().any(|x| self.ends(x).is_some()) {
                self.b.push(b'e');
            } else if self.double() && !matches!(self.b[self.b.len() - 1], b'l' | b's' | b'z') {
                self.b.pop();
            } else if self.measure(self.b.len()) == 1 && self.cvc(self.b.len()) {
                self.b.push(b'e');
            }
        }
        if let Some(at) = self.ends("y")
            && self.has_vowel(at)
        {
            self.set(at, "i");
        }

        self.table(
            &[
                ("ational", "ate"), ("tional", "tion"), ("enci", "ence"), ("anci", "ance"), ("izer", "ize"),
                ("abli", "able"), ("alli", "al"), ("entli", "ent"), ("eli", "e"), ("ousli", "ous"),
                ("ization", "ize"), ("ation", "ate"), ("ator", "ate"), ("alism", "al"), ("iveness", "ive"),
                ("fulness", "ful"), ("ousness", "ous"), ("aliti", "al"), ("iviti", "ive"), ("biliti", "ble"),
            ],
            0,
        );
        self.table(
            &[("icate", "ic"), ("ative", ""), ("alize", "al"), ("iciti", "ic"), ("ical", "ic"), ("ful", ""), ("ness", "")],
            0,
        );
        for x in [
            "ement", "ance", "ence", "able", "ible", "ment", "ant", "ent", "ion", "ism", "ate", "iti", "ous", "ive",
            "ize", "al", "er", "ic", "ou",
        ] {
            if let Some(at) = self.ends(x) {
                if self.measure(at) > 1 && (x != "ion" || (at > 0 && matches!(self.b[at - 1], b's' | b't'))) {
                    self.set(at, "");
                }
                break;
            }
        }

        if let Some(at) = self.ends("e") {
            let m = self.measure(at);
            if m > 1 || (m == 1 && !self.cvc(at)) {
                self.set(at, "");
            }
        }
        if self.double() && self.b.ends_with(b"l") && self.measure(self.b.len()) > 1 {
            self.b.pop();
        }
    }
}

/// Edits between two words, counting a swap of neighbours as one. None when above `limit`.
pub fn distance(a: &[char], b: &[char], limit: usize) -> Option<usize> {
    if a.len().abs_diff(b.len()) > limit {
        return None;
    }
    let w = b.len() + 1;
    let mut before = vec![0; w];
    let mut last: Vec<usize> = (0..w).collect();
    let mut row = vec![0; w];
    for i in 1..=a.len() {
        row[0] = i;
        let mut low = i;
        for j in 1..w {
            let same = a[i - 1] == b[j - 1];
            let mut d = (last[j - 1] + usize::from(!same)).min(last[j] + 1).min(row[j - 1] + 1);
            if i > 1 && j > 1 && a[i - 1] == b[j - 2] && a[i - 2] == b[j - 1] {
                d = d.min(before[j - 2] + 1);
            }
            row[j] = d;
            low = low.min(d);
        }
        if low > limit {
            return None;
        }
        std::mem::swap(&mut before, &mut last);
        std::mem::swap(&mut last, &mut row);
    }
    (last[w - 1] <= limit).then_some(last[w - 1])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stop_words_are_sorted() {
        assert!(STOP.is_sorted());
    }
    #[test]
    fn stems_match_porter() {
        for (w, s) in [
            ("caresses", "caress"), ("ponies", "poni"), ("cats", "cat"), ("agreed", "agre"), ("plastered", "plaster"),
            ("motoring", "motor"), ("hopping", "hop"), ("filing", "file"), ("happy", "happi"), ("relational", "relat"),
            ("conditional", "condit"), ("triplicate", "triplic"), ("adjustment", "adjust"), ("adoption", "adopt"),
            ("returns", "return"), ("returned", "return"), ("policies", "polici"), ("policy", "polici"),
            ("controll", "control"), ("sky", "sky"), ("b157", "b157"), ("é", "é"),
        ] {
            assert_eq!(stem(w), s, "{w}");
        }
    }
    #[test]
    fn words_split_text_and_pair_unspaced_scripts() {
        let mut out = vec![];
        words("PO-Box 7, 日本語 ok", |w| out.push(w.to_string()));
        assert_eq!(out, ["po", "box", "7", "日本", "本語", "ok"]);
    }
    #[test]
    fn distance_counts_swaps_once() {
        let d = |a: &str, b: &str, n| distance(&a.chars().collect::<Vec<_>>(), &b.chars().collect::<Vec<_>>(), n);
        assert_eq!(d("retrun", "return", 2), Some(1));
        assert_eq!(d("windw", "window", 2), Some(1));
        assert_eq!(d("parcel", "freezer", 2), None);
        assert_eq!(d("", "ab", 2), Some(2));
    }
}
