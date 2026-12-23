//! 中文文本规范化（TN）与 HOJO 拼音标注 token 保护。
//!
//! 上游 Hojo-TTS-Light 的 `infer.py` 默认用 WeTextProcessing 对文本做 TN，
//! 模型训练时见到的数字是「三点一四」「二零二六年」这类口语读法。项目里的
//! Rust 推理链直接把原文送进 tokenizer，阿拉伯数字会被 BPE 切成数字块，
//! 导致读数字时逐块念、念成英文或乱停顿。
//!
//! 这里补齐中文 TN 的高频规则，并按上游约定原样保留 `<zh_音节声调>` 强制
//! 注音 token（它们已在官方 tokenizer.json 的 added_tokens 中，可直接编码）。

use regex::Regex;
use std::sync::LazyLock;

/// 强制注音 token，例如 `<zh_tian1>`。TN 必须原样保留，否则其中的声调数字会被改掉。
static PINYIN_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"<zh_[^>]+>").unwrap());

/// 需要规范化处理的片段：时间、带符号的数字、百分号、温度/面积单位、数学运算符。
/// 时间分支必须排在数字分支前面，避免把 `12:30` 拆成两个数字。
static TOKEN_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?x)
          (?P<time>[0-9０-９]{1,2} [:：] [0-9０-９]{2})
        | (?P<sign>[-+－＋])?
          (?P<num>
              [0-9０-９]{1,3} (?: [,，] [0-9０-９]{3} )+ (?: [.．] [0-9０-９]+ )?
            | [0-9０-９]+ (?: [.．] [0-9０-９]+ )?
          )
        | (?P<pct>[%％])
        | (?P<temp>℃ | °\s?[Cc] | ℉)
        | (?P<area>㎡ | m²)
        | (?P<op>× | ÷ | ≈ | ≥ | ≤)
        ",
    )
    .unwrap()
});

const DIGITS: [&str; 10] = ["零", "一", "二", "三", "四", "五", "六", "七", "八", "九"];
const SECTION_UNITS: [&str; 4] = ["", "十", "百", "千"];
const BIG_UNITS: [&str; 5] = ["", "万", "亿", "万亿", "亿亿"];

/// 把全文规范化为适合 HOJO 中文模型朗读的文本。
pub fn normalize_zh(text: &str) -> String {
    if !text.chars().any(|c| {
        c.is_ascii_digit()
            || matches!(c, '０'..='９' | '%' | '％' | '℃' | '℉' | '°' | '㎡' | '×' | '÷' | '≈' | '≥' | '≤')
            || c == '²'
    }) {
        return text.to_string();
    }

    let mut out = String::with_capacity(text.len() * 2);
    let mut rest = text;
    while let Some(m) = PINYIN_RE.find(rest) {
        out.push_str(&normalize_plain(&rest[..m.start()]));
        out.push_str(m.as_str());
        rest = &rest[m.end()..];
    }
    out.push_str(&normalize_plain(rest));
    out
}

fn normalize_plain(text: &str) -> String {
    let mut out = String::with_capacity(text.len() * 2);
    let mut last = 0;
    for caps in TOKEN_RE.captures_iter(text) {
        let whole = caps.get(0).unwrap();
        // 百分号、温标等已被前一个数字连同一起消费，跳过重叠匹配。
        if whole.start() < last {
            continue;
        }
        out.push_str(&text[last..whole.start()]);
        if let Some(time) = caps.name("time") {
            out.push_str(&time_reading(time.as_str()));
            last = whole.end();
        } else if let Some(num) = caps.name("num") {
            // 符号紧跟在数字后视为范围/加号，否则视为正负号。
            if let Some(sign) = caps.name("sign") {
                let prev = text[..sign.start()].chars().next_back();
                let after_num = prev.is_some_and(|c| c.is_ascii_digit() || matches!(c, '０'..='９'));
                match sign.as_str() {
                    "-" | "－" => out.push_str(if after_num { "到" } else { "负" }),
                    "+" | "＋" => out.push_str(if after_num { "加" } else { "正" }),
                    _ => {}
                }
            }
            let (reading, extra) = number_reading(num.as_str(), &text[whole.end()..]);
            out.push_str(&reading);
            last = whole.end() + extra;
        } else if let Some(t) = caps.name("temp") {
            out.push_str(match t.as_str() {
                "℉" => "华氏度",
                _ => "摄氏度",
            });
            last = whole.end();
        } else if caps.name("area").is_some() {
            out.push_str("平方米");
            last = whole.end();
        } else if let Some(op) = caps.name("op") {
            out.push_str(match op.as_str() {
                "×" => "乘",
                "÷" => "除以",
                "≈" => "约等于",
                "≥" => "大于等于",
                "≤" => "小于等于",
                _ => op.as_str(),
            });
            last = whole.end();
        } else {
            // 孤立的百分号等，原样保留。
            out.push_str(whole.as_str());
            last = whole.end();
        }
    }
    out.push_str(&text[last..]);
    out
}

/// 把一段数字（含可能紧跟的小数点、百分号、温标）转成中文读法，返回额外消费的字节数。
fn number_reading(raw: &str, mut tail: &str) -> (String, usize) {
    let mut extra = 0usize;
    let mut s = halfwidth_digits(raw).replace([',', '，'], "").replace('．', ".");

    // 版本号 / 连续小数点（如 1.2.3）：把后续 `.数字` 一起纳入。
    loop {
        let (dot_len, rest) = if let Some(r) = tail.strip_prefix('.') {
            (1, r)
        } else if let Some(r) = tail.strip_prefix('．') {
            ('．'.len_utf8(), r)
        } else {
            break;
        };
        let Some(ch) = rest.chars().next() else { break };
        if !(ch.is_ascii_digit() || matches!(ch, '０'..='９')) {
            break;
        }
        s.push('.');
        s.push(digit_char(ch));
        extra += dot_len + ch.len_utf8();
        tail = &rest[ch.len_utf8()..];
    }

    let dots = s.matches('.').count();
    // 允许数字与单位之间有空格（如 `50 %`、`36 ℃`）。
    let spaces = tail.bytes().take_while(|b| *b == b' ').count();
    let t = &tail[spaces..];
    extra += spaces;

    let body = if dots >= 2 {
        s.chars()
            .map(|c| if c == '.' { "点".to_string() } else { digit_zh(c).to_string() })
            .collect()
    } else if dots == 1 {
        let (int_part, frac_part) = s.split_once('.').unwrap();
        let frac: String = frac_part.chars().map(digit_zh).collect();
        format!("{}点{frac}", int_reading(int_part))
    } else {
        // 4 位年份逐位读；长编号（手机号等）逐位读；其余按数值读。
        let is_year = s.len() == 4
            && s.bytes().all(|b| b.is_ascii_digit())
            && t.starts_with('年');
        // 带千分位逗号的是数值；10 位以上连续数字按编号逐位读（手机号等）。
        let is_long_id = !raw.contains([',', '，']) && s.len() >= 10;
        if is_year || is_long_id {
            s.chars().map(digit_zh).collect()
        } else {
            int_reading(&s)
        }
    };

    if t.starts_with('%') || t.starts_with('％') {
        return (format!("百分之{body}"), extra + t.chars().next().unwrap().len_utf8());
    }
    if t.starts_with('℃') {
        return (format!("{body}摄氏度"), extra + '℃'.len_utf8());
    }
    if t.starts_with('℉') {
        return (format!("{body}华氏度"), extra + '℉'.len_utf8());
    }
    if t.starts_with("°C") || t.starts_with("°c") {
        return (format!("{body}摄氏度"), extra + "°C".len());
    }
    if t.starts_with("° C") || t.starts_with("° c") {
        return (format!("{body}摄氏度"), extra + "° C".len());
    }
    if t.starts_with('㎡') {
        return (format!("{body}平方米"), extra + '㎡'.len_utf8());
    }
    if t.starts_with("m²") {
        return (format!("{body}平方米"), extra + "m²".len());
    }
    (body, extra)
}

/// `12:30` → `十二点三十分`，`12:00` → `十二点整`。
fn time_reading(s: &str) -> String {
    let parts: Vec<&str> = s.split([':', '：']).collect();
    if parts.len() != 2 {
        return s.to_string();
    }
    let hour = int_reading(&halfwidth_digits(parts[0]));
    let minute = halfwidth_digits(parts[1]);
    if minute.chars().all(|c| c == '0') {
        format!("{hour}点整")
    } else {
        format!("{hour}点{}分", int_reading(&minute))
    }
}

fn int_reading(s: &str) -> String {
    match s.parse::<u64>() {
        Ok(n) => int_to_zh(n),
        Err(_) => s.chars().map(digit_zh).collect(),
    }
}

fn digit_char(c: char) -> char {
    match c {
        '０'..='９' => char::from_u32(c as u32 - '０' as u32 + '0' as u32).unwrap(),
        _ => c,
    }
}

fn digit_zh(c: char) -> &'static str {
    match digit_char(c) {
        '0'..='9' => DIGITS[(c as u8 - b'0') as usize],
        _ => "",
    }
}

fn halfwidth_digits(s: &str) -> String {
    s.chars().map(digit_char).collect()
}

/// 0..=9999 的中文读法，处理「十」与内部零。
fn section_to_zh(n: u64) -> String {
    if n == 0 {
        return String::new();
    }
    if n < 10 {
        return DIGITS[n as usize].to_string();
    }
    // 10..19 读作「十…」而非「一十…」
    if n < 20 {
        return if n == 10 {
            "十".to_string()
        } else {
            format!("十{}", DIGITS[(n % 10) as usize])
        };
    }
    let mut out = String::new();
    let mut zero_pending = false;
    for pos in (0..4usize).rev() {
        let d = (n / 10u64.pow(pos as u32)) % 10;
        if d == 0 {
            if !out.is_empty() {
                zero_pending = true;
            }
        } else {
            if zero_pending {
                out.push_str(DIGITS[0]);
                zero_pending = false;
            }
            out.push_str(DIGITS[d as usize]);
            out.push_str(SECTION_UNITS[pos]);
        }
    }
    out
}

fn int_to_zh(n: u64) -> String {
    if n == 0 {
        return "零".to_string();
    }
    let mut sections = Vec::new();
    let mut v = n;
    while v > 0 {
        sections.push((v % 10000) as u64);
        v /= 10000;
    }
    let mut out = String::new();
    for idx in (0..sections.len()).rev() {
        let sec = sections[idx];
        if sec == 0 {
            continue;
        }
        // 低位不足一千时，节间要补一个「零」（如一万零一、一亿零一万）。
        // 补零后若低位是 10..19，要读出「一」（一万零一十，而非一万零十）。
        let need_zero = !out.is_empty() && sec < 1000;
        if need_zero {
            out.push_str(DIGITS[0]);
            if (10..20).contains(&sec) {
                out.push_str(DIGITS[1]);
            }
        }
        out.push_str(&section_to_zh(sec));
        out.push_str(BIG_UNITS[idx]);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::normalize_zh;

    #[test]
    fn numbers_and_punctuation() {
        assert_eq!(normalize_zh("3.14"), "三点一四");
        assert_eq!(normalize_zh("第3章"), "第三章");
        assert_eq!(normalize_zh("2026年3月14日"), "二零二六年三月十四日");
        assert_eq!(normalize_zh("100元"), "一百元");
        assert_eq!(normalize_zh("50%"), "百分之五十");
        assert_eq!(normalize_zh("3.5%"), "百分之三点五");
        assert_eq!(normalize_zh("1,234"), "一千二百三十四");
        assert_eq!(normalize_zh("-5"), "负五");
        assert_eq!(normalize_zh("3-5天"), "三到五天");
        assert_eq!(normalize_zh("36℃"), "三十六摄氏度");
        assert_eq!(normalize_zh("36 °C"), "三十六摄氏度");
        assert_eq!(normalize_zh("50 %"), "百分之五十");
        assert_eq!(normalize_zh("12:30"), "十二点三十分");
        assert_eq!(normalize_zh("8:05"), "八点五分");
        assert_eq!(normalize_zh("12:00"), "十二点整");
        assert_eq!(normalize_zh("１．５％"), "百分之一点五");
        assert_eq!(normalize_zh("1.2.3"), "一点二点三");
        assert_eq!(normalize_zh("13800138000"), "一三八零零一三八零零零");
    }

    #[test]
    fn integer_boundaries() {
        assert_eq!(normalize_zh("0"), "零");
        assert_eq!(normalize_zh("10"), "十");
        assert_eq!(normalize_zh("110"), "一百一十");
        assert_eq!(normalize_zh("1010"), "一千零一十");
        assert_eq!(normalize_zh("10001"), "一万零一");
        assert_eq!(normalize_zh("10010"), "一万零一十");
        assert_eq!(normalize_zh("11000"), "一万一千");
        assert_eq!(normalize_zh("100000000"), "一亿");
        assert_eq!(normalize_zh("100010000"), "一亿零一万");
        assert_eq!(normalize_zh("12345678"), "一千二百三十四万五千六百七十八");
    }

    #[test]
    fn pinyin_tokens_are_preserved() {
        assert_eq!(
            normalize_zh("今天<zh_tian1>气不错，2026年有3.14亿人"),
            "今天<zh_tian1>气不错，二零二六年有三点一四亿人"
        );
        assert_eq!(normalize_zh("重<zh_chong2>庆"), "重<zh_chong2>庆");
    }

    #[test]
    fn plain_chinese_untouched() {
        assert_eq!(normalize_zh("他放下书，叹了口气……"), "他放下书，叹了口气……");
        assert_eq!(normalize_zh(""), "");
    }

    #[test]
    fn mixed_edge_cases() {
        for s in [
            "1.2.3%",
            "50%3",
            "１２：３０",
            "<zh_tian1>3.14",
            "36°C，50％",
            "3.14.15",
            "1+2=3",
            "约100㎡",
        ] {
            let _ = normalize_zh(s);
        }
        assert_eq!(normalize_zh("第10012号"), "第一万零一十二号");
        assert_eq!(normalize_zh("1,000,000,000元"), "十亿元");
        assert_eq!(normalize_zh("<zh_tian1>3.14"), "<zh_tian1>三点一四");
        assert_eq!(normalize_zh("12:30起床"), "十二点三十分起床");
    }
}
