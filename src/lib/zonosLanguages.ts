/** ZONOS3-Mini 支持的 44 个服务端语言（与官方 languages.json 一致） */
export interface ZonosLanguage { code: string; label: string; zh: string }

export const ZONOS_LANGUAGES: ZonosLanguage[] = [
  { code: "en_us", label: "US English", zh: "英语（美国）" },
  { code: "en_gb", label: "UK English", zh: "英语（英国）" },
  { code: "fr_fr", label: "French", zh: "法语" },
  { code: "de", label: "German", zh: "德语" },
  { code: "es", label: "Spanish", zh: "西班牙语" },
  { code: "it", label: "Italian", zh: "意大利语" },
  { code: "pt_br", label: "Portuguese", zh: "葡萄牙语（巴西）" },
  { code: "ja", label: "Japanese", zh: "日语" },
  { code: "cmn", label: "Mandarin", zh: "中文（普通话）" },
  { code: "ko", label: "Korean", zh: "韩语" },
  { code: "ar", label: "Arabic", zh: "阿拉伯语" },
  { code: "bn", label: "Bengali", zh: "孟加拉语" },
  { code: "bg", label: "Bulgarian", zh: "保加利亚语" },
  { code: "cs", label: "Czech", zh: "捷克语" },
  { code: "da", label: "Danish", zh: "丹麦语" },
  { code: "nl", label: "Dutch", zh: "荷兰语" },
  { code: "fi", label: "Finnish", zh: "芬兰语" },
  { code: "ka", label: "Georgian", zh: "格鲁吉亚语" },
  { code: "el", label: "Greek", zh: "希腊语" },
  { code: "gu", label: "Gujarati", zh: "古吉拉特语" },
  { code: "he", label: "Hebrew", zh: "希伯来语" },
  { code: "hi", label: "Hindi", zh: "印地语" },
  { code: "hu", label: "Hungarian", zh: "匈牙利语" },
  { code: "id", label: "Indonesian", zh: "印度尼西亚语" },
  { code: "kn", label: "Kannada", zh: "卡纳达语" },
  { code: "ms", label: "Malay", zh: "马来语" },
  { code: "ml", label: "Malayalam", zh: "马拉雅拉姆语" },
  { code: "mr", label: "Marathi", zh: "马拉地语" },
  { code: "no", label: "Norwegian", zh: "挪威语" },
  { code: "or", label: "Odia", zh: "奥里亚语" },
  { code: "pl", label: "Polish", zh: "波兰语" },
  { code: "pa", label: "Punjabi", zh: "旁遮普语" },
  { code: "ro", label: "Romanian", zh: "罗马尼亚语" },
  { code: "ru", label: "Russian", zh: "俄语" },
  { code: "sk", label: "Slovak", zh: "斯洛伐克语" },
  { code: "sv", label: "Swedish", zh: "瑞典语" },
  { code: "tl", label: "Tagalog", zh: "他加禄语" },
  { code: "ta", label: "Tamil", zh: "泰米尔语" },
  { code: "te", label: "Telugu", zh: "泰卢固语" },
  { code: "th", label: "Thai", zh: "泰语" },
  { code: "tr", label: "Turkish", zh: "土耳其语" },
  { code: "uk", label: "Ukrainian", zh: "乌克兰语" },
  { code: "ur", label: "Urdu", zh: "乌尔都语" },
  { code: "vi", label: "Vietnamese", zh: "越南语" },
];

export function zonosLanguageLabel(code: string): string {
  const l = ZONOS_LANGUAGES.find(x => x.code === code);
  return l ? `${l.zh} · ${l.code}` : code;
}
