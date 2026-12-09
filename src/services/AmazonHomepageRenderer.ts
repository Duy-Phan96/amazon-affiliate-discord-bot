import { MARKETPLACES } from '../domain/amazon.js';
import type { MarketplaceRow, ProductMode } from '../domain/config.js';
import { UserInputError } from './SetupValidation.js';

export function renderAmazonHomepage(mode: ProductMode, markets: MarketplaceRow[]): string {
  if (mode !== 'AFFILIATE') throw new UserInputError('Homepage affiliate posts require Affiliate mode. Open /amazon setup.');
  const links = Object.entries(MARKETPLACES).flatMap(([code, market]) => {
    const row = markets.find(m => m.marketplace === code && m.enabled === 1);
    if (!row) return [];
    if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,96}-\d{2}$/.test(row.affiliate_tag)) {
      throw new UserInputError('Missing or invalid tracking ID for ' + code + '. Update /amazon setup.');
    }
    const url = new URL('https://www.' + market.domain + '/');
    url.searchParams.set('tag', row.affiliate_tag);
    return [market.flag + ' [' + market.domain.replace('amazon', 'Amazon') + '](' + url.toString() + ')'];
  });
  if (!links.length) throw new UserInputError('No enabled affiliate marketplaces. Open /amazon setup.');
  return '🛒 **Shop on Amazon**\nChoose your local Amazon store:\n\n' + links.join('\n') + '\n\n#ad · Affiliate links';
}
