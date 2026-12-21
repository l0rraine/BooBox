import type { ChapterContent } from "./types";

// 只移除独立的站点提示行，不修改原始缓存、小说对白或普通网址。
const siteLine = /^(?:天才一秒记住本站地址[：:](?:[【\[][^【】\[\]]{1,32}[】\]])?|(?:最新|本书最新)(?:网址|地址|域名)[：:](?:https?:\/\/)?(?:[\w-]+\.)+[\w-]+\/?|(?:https?:\/\/)?(?:[\w-]+\.)+[\w-]+\/?最快更新[!！,，。]*无广告[!！。]*|章节错误[,，]?点此报送[(（]免注册[)）][,，。]?|报送后维护人员会在两分钟内校正章节内容[,，]请耐心等待[。.!！]?)$/u;

export function readingParagraphs(chapter: ChapterContent) {
  const lines = chapter.paragraphs?.length ? chapter.paragraphs : chapter.content.split(/\r?\n/);
  const result: string[] = [];
  for (const line of lines) {
    for (const part of line.split(/\r?\n/)) {
      const value = part.trim();
      if (value && (value.length > 240 || !siteLine.test(value.replace(/[\s\u200b\ufeff]/g,"")))) result.push(value);
    }
  }
  return result;
}
