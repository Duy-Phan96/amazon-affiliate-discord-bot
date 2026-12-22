const PRICE_CLAIMS: RegExp[] = [
  /(?:[$€£¥]\s?\d|\d\s?[$€£¥]|\b(?:USD|EUR|GBP)\s?\d|\d\s?(?:USD|EUR|GBP|euros?|dollars?)\b)/i,
  /\d\s?%\s*(?:off|discount|cheaper|less|savings?|rabatt|reduziert|günstiger|sparen)/i,
  /(?:save|spare|discount of|rabatt von|up to|bis zu)\s+\d+\s?%/i,
  /(?:^|\s)[-−–]\s?\d{1,2}\s?%/,
  /\b(?:discount(?:ed)?|on sale|price drop|half price|(?:lowest|best)(?:[- ]ever)? price|rabatt(?:iert)?|reduziert|bestpreis|tiefstpreis|sonderangebot)\b/i,
];

/** Heuristic only: without the Creators API, no price or discount in a post can be verified. */
export function hasPriceClaim(text: string): boolean {
  return PRICE_CLAIMS.some(pattern => pattern.test(text));
}
