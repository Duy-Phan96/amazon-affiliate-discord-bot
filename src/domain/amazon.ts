export const MARKETPLACES = {
  DE: { domain: 'amazon.de', currency: 'EUR', flag: '🇩🇪' },
  US: { domain: 'amazon.com', currency: 'USD', flag: '🇺🇸' },
  UK: { domain: 'amazon.co.uk', currency: 'GBP', flag: '🇬🇧' },
  FR: { domain: 'amazon.fr', currency: 'EUR', flag: '🇫🇷' },
  IT: { domain: 'amazon.it', currency: 'EUR', flag: '🇮🇹' },
  ES: { domain: 'amazon.es', currency: 'EUR', flag: '🇪🇸' },
  AU: { domain: 'amazon.com.au', currency: 'AUD', flag: '🇦🇺' },
  JP: { domain: 'amazon.co.jp', currency: 'JPY', flag: '🇯🇵' },
} as const;
export type MarketplaceCode = keyof typeof MARKETPLACES;
export interface ParsedAmazonUrl { marketplace: MarketplaceCode; asin: string; canonicalUrl: string }
