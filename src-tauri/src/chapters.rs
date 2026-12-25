//! Keep displayed numbers as published. Match equivalent chapters by their
//! subtitles, with neighbouring chapters as independent evidence of an offset.
use crate::models::Chapter;
use regex::Regex;
use std::{collections::HashMap, sync::LazyLock};

static BOOK_SUFFIX: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
    r"(?:[\s_｜|\-]*(?:小说全文免费阅读|小说全文阅读|全文免费阅读|全文阅读|免费阅读|在线阅读|小说全集|最新章节(?:列表)?|无弹窗(?:广告)?|[（(]完整版[)）])|[\s_｜|\-]+(?:笔趣阁|起点中文网|思兔阅读|得奇小说网))+$"
).unwrap()
});
static PREFIX: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
    r"^(?:(?:正文卷?|默认卷|章节目录|免费章节|最新章节|第\s*[0-9０-９零〇一二三四五六七八九十百千万两廿壹贰叁肆伍陆柒捌玖拾佰仟xX]+卷)[\s:：、\-·>》]*)+"
).unwrap()
});
static NUMBER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
    r"^(第\s*[0-9０-９零〇一二三四五六七八九十百千万两廿壹贰叁肆伍陆柒捌玖拾佰仟]+(?:[.．][0-9]+)?\s*[章节回话集篇幕])[\s:：、.．\-]*(.*)$"
    ).unwrap()
});
static CHAPTER_START: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"第\s*[0-9０-９零〇一二三四五六七八九十百千万两廿壹贰叁肆伍陆柒捌玖拾佰仟]+\s*(?:[.．][0-9]+)?\s*[章节回话集篇幕]",
    ).unwrap()
});
static VOLUME_START: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"^第\s*[0-9０-９零〇一二三四五六七八九十百千万两廿壹贰叁肆伍陆柒捌玖拾佰仟xX]+\s*卷",
    ).unwrap()
});
static NOTE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
    r"\s*[（(【](?:求月票|求推荐票?|求订阅|求收藏|求打赏|加更|补更|免费章节|本章完)[！!。 ]*[）)】]\s*$"
).unwrap()
});
static CHAPTER_NUMBER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"第\s*([0-9０-９零〇一二三四五六七八九十百千万两廿壹贰叁肆伍陆柒捌玖拾佰仟]+)(?:[.．][0-9]+)?\s*[章节回话集篇幕]"
    ).unwrap()
});

pub fn book_title(raw: &str) -> String {
    let s = raw.trim();
    let name = BOOK_SUFFIX.replace(s, "");
    let name = name.trim().trim_end_matches(['_', '-', '|', '｜']).trim();
    let name = name
        .strip_prefix('《')
        .and_then(|s| s.strip_suffix('》'))
        .unwrap_or(name)
        .trim();
    if name.is_empty() {
        s.to_owned()
    } else {
        name.to_owned()
    }
}

fn trim_book_prefix<'a>(mut s: &'a str, book: &str) -> &'a str {
    let plain = book.trim().trim_start_matches('《').trim_end_matches('》');
    if !plain.is_empty() {
        for prefix in [plain.to_owned(), format!("《{plain}》")] {
            if let Some(tail) = s.strip_prefix(&prefix) {
                let rest = tail.trim_start_matches(|c: char| {
                    c.is_whitespace() || ">＞》:：|｜»-/·_".contains(c)
                });
                if !rest.is_empty()
                    && (rest.len() != tail.len() || NUMBER.is_match(rest) || PREFIX.is_match(rest))
                {
                    s = rest;
                    break;
                }
            }
        }
    }
    s
}

pub fn title(raw: &str, book: &str) -> String {
    let mut s = trim_book_prefix(raw.trim(), book);
    let stripped = PREFIX.replace(s, "");
    let candidate = stripped.trim();
    if NUMBER.is_match(candidate) {
        s = trim_book_prefix(candidate, book);
    } else if VOLUME_START.is_match(s) {
        // Some exporters keep a descriptive volume title before the chapter
        // marker, e.g. 第一卷 风起云涌 第183节. Only cross a short heading
        // without sentence punctuation; ordinary chapter subtitles stay intact.
        if let Some(marker) = CHAPTER_START.find(candidate) {
            let volume_name = &candidate[..marker.start()];
            let ends_sentence = volume_name
                .chars()
                .any(|c| matches!(c, '。' | '！' | '？' | '!' | '?' | '；' | ';' | '\r' | '\n'));
            if !volume_name.trim().is_empty()
                && volume_name.chars().count() <= 32
                && !ends_sentence
                && NUMBER.is_match(candidate[marker.start()..].trim())
            {
                s = trim_book_prefix(candidate[marker.start()..].trim(), book);
            }
        }
    }
    let trimmed = NOTE.replace(s, "");
    let s = if trimmed.trim().is_empty() {
        s
    } else {
        trimmed.trim()
    };
    if let Some(parts) = NUMBER.captures(s) {
        let number = parts[1].split_whitespace().collect::<String>();
        return format!("{} {}", number, parts[2].trim())
            .trim_end()
            .to_owned();
    }
    s.to_owned()
}

fn subtitle(t: &str) -> String {
    let t = NUMBER
        .captures(t)
        .and_then(|m| m.get(2))
        .map_or(t, |m| m.as_str());
    t.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

fn parse_chinese_number(s: &str) -> Option<u64> {
    let normalized: String = s
        .chars()
        .map(|c| match c {
            '〇' => '零', '壹' => '一', '贰' => '二', '叁' => '三', '肆' => '四',
            '伍' => '五', '陆' => '六', '柒' => '七', '捌' => '八', '玖' => '九',
            '拾' => '十', '佰' => '百', '仟' => '千', '两' => '二', '廿' => '廿',
            other => other,
        })
        .collect();
    let mut total = 0u64;
    let mut section = 0u64;
    let mut number = 0u64;
    for c in normalized.chars() {
        match c {
            '零' => {}
            '廿' => { section += 20; }
            '万' => { total += (section + number) * 10000; section = 0; number = 0; }
            '一' => number = 1,
            '二' => number = 2,
            '三' => number = 3,
            '四' => number = 4,
            '五' => number = 5,
            '六' => number = 6,
            '七' => number = 7,
            '八' => number = 8,
            '九' => number = 9,
            '十' => { section += if number == 0 { 1 } else { number } * 10; number = 0; }
            '百' => { section += if number == 0 { 1 } else { number } * 100; number = 0; }
            '千' => { section += if number == 0 { 1 } else { number } * 1000; number = 0; }
            _ => return None,
        }
    }
    let value = total + section + number;
    (value > 0).then_some(value)
}

fn chapter_number(raw: &str) -> Option<u64> {
    let cleaned = title(raw, "");
    let token = CHAPTER_NUMBER.captures(&cleaned)?.get(1)?.as_str();
    let ascii: String = token
        .chars()
        .map(|c| match c {
            '０'..='９' => char::from_u32(c as u32 - '０' as u32 + '0' as u32).unwrap_or(c),
            other => other,
        })
        .collect();
    if ascii.chars().all(|c| c.is_ascii_digit() || c == '.') {
        return ascii.split('.').next()?.parse::<u64>().ok().filter(|n| *n > 0);
    }
    parse_chinese_number(&ascii)
}

pub struct Alignment {
    old: Vec<String>,
    new: Vec<String>,
    positions: HashMap<String, Vec<usize>>,
    old_numbers: Vec<Option<u64>>,
    numbers: HashMap<u64, Vec<usize>>,
}

impl Alignment {
    pub fn new(old: &[Chapter], new: &[Chapter]) -> Self {
        let keys = |chapters: &[Chapter]| {
            chapters
                .iter()
                .map(|c| subtitle(&c.title))
                .collect::<Vec<_>>()
        };
        let old_keys = keys(old);
        let new_keys = keys(new);
        let mut positions = HashMap::<String, Vec<usize>>::new();
        for (i, k) in new_keys.iter().enumerate() {
            if k.chars().count() >= 2 {
                positions.entry(k.clone()).or_default().push(i);
            }
        }
        let old_numbers = old.iter().map(|c| chapter_number(&c.title)).collect();
        let mut numbers = HashMap::<u64, Vec<usize>>::new();
        for (i, c) in new.iter().enumerate() {
            if let Some(n) = chapter_number(&c.title) {
                numbers.entry(n).or_default().push(i);
            }
        }
        Self {
            old: old_keys,
            new: new_keys,
            positions,
            old_numbers,
            numbers,
        }
    }

    pub fn locate(&self, idx: usize) -> Option<usize> {
        self.locate_by_title(idx).or_else(|| self.locate_by_number(idx))
    }

    /// 首选去掉章节序号后的章节名匹配；对应不上再按章节序号找。
    fn locate_by_title(&self, idx: usize) -> Option<usize> {
        let key = self.old.get(idx)?;
        let candidates = self
            .positions
            .get(key)
            .map(Vec::as_slice)
            .unwrap_or_default();
        let mut votes = HashMap::<usize, usize>::new();
        for delta in [-3isize, -2, -1, 1, 2, 3] {
            let Some(near) = idx.checked_add_signed(delta).and_then(|n| self.old.get(n)) else {
                continue;
            };
            let Some([anchor]) = self.positions.get(near).map(Vec::as_slice) else {
                continue;
            };
            if let Some(target) = anchor
                .checked_add_signed(-delta)
                .filter(|&i| i < self.new.len())
            {
                *votes.entry(target).or_default() += 1;
            }
        }
        let repeated = self.old.iter().filter(|k| *k == key).take(2).count() > 1;
        if let [only] = candidates {
            if !repeated && !votes.iter().any(|(pos, n)| pos != only && *n >= 2) {
                return Some(*only);
            }
        }
        // When the title is missing or duplicated, require two independent
        // neighbouring titles to agree; otherwise fall back to chapter numbers.
        let mut supported = votes
            .iter()
            .filter(|(i, v)| **v >= 2 && (candidates.is_empty() || candidates.contains(i)));
        let (&best, _) = supported.next()?;
        if supported.next().is_some() {
            return None;
        }
        if candidates.is_empty()
            && !key.is_empty()
            && !self.new[best].is_empty()
            && key != &self.new[best]
        {
            return None;
        }
        Some(best)
    }

    fn locate_by_number(&self, idx: usize) -> Option<usize> {
        let num = self.old_numbers.get(idx).copied().flatten()?;
        let candidates = self.numbers.get(&num)?.as_slice();
        // 同一序号出现多次时，优先取离原位置最近的那个。
        candidates
            .iter()
            .copied()
            .min_by_key(|&i| i.abs_diff(idx))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn toc(names: &[&str]) -> Vec<Chapter> {
        names
            .iter()
            .enumerate()
            .map(|(i, n)| Chapter {
                idx: i as i64,
                title: n.to_string(),
                url: format!("/{i}"),
            })
            .collect()
    }
    #[test]
    fn heading_noise_is_limited_to_boundaries() {
        assert_eq!(title("廓晋>第12章勃勃生机", "廓晋"), "第12章 勃勃生机");
        assert_eq!(title("第十三卷 第一百八十三节", "廓晋"), "第一百八十三节");
        assert_eq!(
            title("第一卷 风起云涌 第一百八十三节", "廓晋"),
            "第一百八十三节"
        );
        assert_eq!(
            title("《廓晋》第一卷 风起云涌 第183章 再起", "廓晋"),
            "第183章 再起"
        );
        assert_eq!(
            title("第一卷 廓晋>第12章勃勃生机", "廓晋"),
            "第12章 勃勃生机"
        );
        assert_eq!(
            title("《廓晋》 正文卷 第4章 初见（上）", "廓晋"),
            "第4章 初见（上）"
        );
        assert_eq!(
            title("第12章 再读廓晋（求月票！）", "廓晋"),
            "第12章 再读廓晋"
        );
        assert_eq!(title("第八卷", ""), "第八卷");
        assert_eq!(book_title("《廓晋》最新章节 - 笔趣阁"), "廓晋");
        assert_eq!(book_title("免费阅读"), "免费阅读");
    }
    #[test]
    fn number_changes_and_ambiguous_titles() {
        let old = toc(&["第137章 远行", "第138章 勃勃生机", "第139章 再会"]);
        let new = toc(&[
            "第133章 勃勃生机",
            "第134章 远行",
            "第135章 勃勃生机",
            "第136章 再会",
            "第138章 别离",
        ]);
        assert_eq!(Alignment::new(&old, &new).locate(1), Some(2));
        assert_eq!(Alignment::new(&old, &new[0..1]).locate(1), Some(0));
        let missing = toc(&["第137章 远行", "第138章", "第139章 再会"]);
        assert_eq!(Alignment::new(&missing, &new).locate(1), Some(2));
        assert_eq!(
            Alignment::new(&old, &toc(&["第135章 勃勃生机", "第138章 勃勃生机"])).locate(1),
            Some(1),
            "章节名歧义时按章节序号 138 对齐"
        );
        assert_eq!(
            Alignment::new(&missing, &toc(&["第138章"])).locate(1),
            Some(0),
            "旧章无副标题时按章节序号对齐"
        );
    }
    #[test]
    fn title_match_wins_over_number_and_number_wins_over_nothing() {
        let old = toc(&["第137章 远行", "第138章 勃勃生机", "第139章 再会"]);
        // 章节名重新编号：章节名优先于同号但不同名的第138章
        let renumbered = toc(&["第133章 勃勃生机", "第138章 别离", "第139章 再会"]);
        assert_eq!(Alignment::new(&old, &renumbered).locate(1), Some(0));
        // 章节名完全换掉时按序号对齐，中文数字同样支持
        let rewritten = toc(&["第140章 开篇", "第一百八十三节 风起", "第185章 尾声"]);
        let cn_old = toc(&["第140章 甲", "第183章 乙", "第185章 丙"]);
        assert_eq!(chapter_number("第一百八十三节 风起"), Some(183));
        assert_eq!(chapter_number("第183章 乙"), Some(183));
        assert_eq!(Alignment::new(&cn_old, &rewritten).locate(1), Some(1));
        // 既无同名也无同号：返回 None，由预览定位到最后一章
        let unrelated = toc(&["序章", "第一章 开始"]);
        assert_eq!(Alignment::new(&old, &unrelated).locate(1), None);
    }
}
