import type { ChapterContent } from "./types";

// 通用提示仅匹配独立行。部分书源把站点提示和正文拼在同一段。
const biqusaNotice = /最\s*新\s*网\s*址\s*[:：]\s*(?:https?:\/\/)?(?:www\s*\\?[.．。]\s*)?xbiqusa\s*\\?[.．。]\s*net(?![\w.-])\/?/gi;
const addressLabel = /^(?:本书)?最新(?:网址|地址|域名):$/;
const bareDomain = /^(?:https?:\/\/)?(?:[\w-]+\.)+[\w-]+\/?[!。.,]?$/i;

function noticeText(line:string) {
  return line.normalize("NFKC").replace(/[\s\u200b-\u200f\u2060\ufeff]/g,"")
    .replace(/\\\./g,".").replace(/。(?=[a-z0-9])/gi,".");
}
const siteLine = /^(?:天才一秒记住本站地址[：:](?:[【\[][^【】\[\]]{1,32}[】\]])?|(?:最新|本书最新)(?:网址|地址|域名)[：:](?:https?:\/\/)?(?:[\w-]+\.)+[\w-]+\/?[!。.,]?|(?:https?:\/\/)?(?:[\w-]+\.)+[\w-]+\/?最快更新[!！,，。]*无广告[!！。]*|章节错误[,，]?点此报送[(（]免注册[)）][,，。]?|报送后维护人员会在两分钟内校正章节内容[,，]请耐心等待[。.!！]?)$/u;

export function readingParagraphs(chapter: ChapterContent) {
  const lines = chapter.paragraphs?.length ? chapter.paragraphs : [chapter.content];
  const result: string[] = [];
  let pending = "";
  for (const line of lines) {
    for (const part of line.split(/[\r\n\u2028\u2029]+/)) {
      let value = part.trim();
      if (!value) continue;
      const plain = value.length <= 240 && (pending || /[最天报章]/.test(value)) ? noticeText(value) : "";
      if (pending) {
        const label = pending;
        pending = "";
        if (bareDomain.test(plain)) continue;
        result.push(label);
      }
      if (addressLabel.test(plain)) { pending = value; continue; }
      if (plain && siteLine.test(plain)) continue;
      if (/xbiqusa/i.test(value)) {
        value = value.replace(biqusaNotice, (match,offset:number) => {
          const before = value.slice(0,offset);
          const after = value.slice(offset+match.length);
          if (/[“「『"'《]$/.test(before) || /^[”」』"'》]/.test(after)) return match;
          return "";
        }).trim();
      }
      if (value) result.push(value);
    }
  }
  if (pending) result.push(pending);
  return result;
}
