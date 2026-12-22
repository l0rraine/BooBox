export const DEFAULT_TEST_WORD = "诡秘之主";
export const DEFAULT_TEST_WORDS = [DEFAULT_TEST_WORD, "斗破苍穹"] as const;

/** 书名最多显示 5 个字，超出的部分用省略号收尾。 */
export function truncateTestWord(word: string | null | undefined, max = 5): string {
  const chars = Array.from((word ?? "").trim());
  return chars.length > max ? `${chars.slice(0, max).join("")}…` : chars.join("");
}

export function verifyButtonLabel(word: string | null | undefined): string {
  const label = truncateTestWord(word);
  return label ? `使用 ${label} 校验` : "校验";
}

export function verifyResultLabel(word: string | null | undefined, passed: boolean): string {
  const label = truncateTestWord(word);
  const result = passed ? "通过" : "失败";
  return label ? `使用${label}校验${result}` : `校验${result}`;
}
