import { describe, expect, it } from 'vitest';
import { marketplaceLabel, renderMemberLinkReply } from '../src/discord/AmazonDiscordController.js';

const url = 'https://www.amazon.com/dp/B0ABCDEF12?tag=test-20';

describe('replies to member links (link behavior)', () => {
  it('REPLY shows a clickable text link, never the raw URL', () => {
    const text = renderMemberLinkReply('REPLY', { url, affiliate: true }, 'Logitech G305', true);
    expect(text).toBe(`**Logitech G305**\n🛒 **[See price & reviews on Amazon](${url})**\n-# 🌍 Opens your local Amazon store\n#ad · Affiliate link`);
  });

  it('BUTTON keeps the text short because the button carries the link', () => {
    const text = renderMemberLinkReply('BUTTON', { url, affiliate: true }, undefined, false);
    expect(text).toBe('Amazon affiliate link\n#ad · Affiliate link');
    expect(text).not.toContain('https://');
  });

  it('Basic mode adds no disclosure claim and no OneLink hint', () => {
    const text = renderMemberLinkReply('REPLY', { url: 'https://www.amazon.com/dp/B0ABCDEF12', affiliate: false }, undefined, true);
    expect(text).not.toContain('#ad');
    expect(text).not.toContain('local Amazon store');
  });
});

describe('marketplace labels in /amazon settings', () => {
  it('labels known marketplaces', () => {
    expect(marketplaceLabel('FR')).toBe('Amazon.fr');
    expect(marketplaceLabel('US')).toBe('Amazon.com');
  });
  it('never prints undefined for legacy or unknown codes', () => {
    expect(marketplaceLabel('GB')).toBe('Unknown marketplace (GB)');
    expect(marketplaceLabel('')).not.toContain('undefined');
  });
});
