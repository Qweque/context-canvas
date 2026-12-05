// Function words add noise to coverage and search. Content words stay.
export const STOPWORDS = new Set([
  "the", "and", "for", "that", "with", "this", "from", "have", "will", "your",
  "are", "was", "were", "not", "but", "you", "can", "all", "any", "how", "what",
  "when", "where", "which", "into", "than", "then", "them", "they", "there",
  "about", "is", "it", "its", "of", "on", "at", "to", "in", "do", "does", "did",
  "be", "been", "being", "we", "our", "us", "i", "me", "my", "please", "tell",
  "explain", "give", "show", "want", "need", "should", "could", "would", "just",
]);

// Filler bigrams inflate the denominator of the gate's coverage check, so a
// real question looks weaker than it is.
export const CJK_STOPWORDS = new Set([
  "这个", "那个", "这些", "那些", "什么", "怎么", "如何", "是否", "可以",
  "我们", "你们", "他们", "现在", "目前", "上次", "之前", "刚才", "一下",
  "一个", "一点", "这样", "那样", "还有", "以及", "但是", "因为", "所以",
  "如果", "然后", "已经", "正在", "需要", "应该", "可能", "其实", "就是",
  "还是", "或者", "的话", "来说", "方面", "进行", "为什", "么不", "次那",
  "了吗", "呢吗", "么呢",
]);

export function isStopword(term: string): boolean {
  const t = term.toLowerCase();
  return STOPWORDS.has(t) || CJK_STOPWORDS.has(t);
}
