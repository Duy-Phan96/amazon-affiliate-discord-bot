import { describe, expect, it } from 'vitest';
import { buildQuickProductPresentation, buildSmartAutoCopy, inferProductIcon, inferProductTitleFromAmazonUrl, promoLine } from '../src/services/ProductUrlPresentation.js';

describe('product URL presentation', () => {
  it('derives a readable title from a normal Amazon slug', () => {
    expect(inferProductTitleFromAmazonUrl('https://www.amazon.de/Logitech-G502-X-Gaming-Maus/dp/B0ABCDEF12'))
      .toBe('Logitech G502 X Gaming Maus');
  });
  it('does not invent a title when URL contains no useful slug', () => {
    expect(inferProductTitleFromAmazonUrl('https://www.amazon.de/dp/B0ABCDEF12')).toBeUndefined();
  });
  it('uses explicit admin text over inferred values', () => {
    const result = buildQuickProductPresentation(
      'https://www.amazon.de/Logitech-G502-X/dp/B0ABCDEF12',
      'Mein Titel',
      'Meine Beschreibung'
    );
    expect(result.title).toBe('Mein Titel');
    expect(result.description).toBe('Meine Beschreibung');
  });
});


describe('smart auto product copy', () => {
  it('chooses a product icon from inferred product type', () => {
    expect(inferProductIcon('Logitech G305 Gaming Maus')).toBe('🖱️');
    expect(inferProductIcon('Wireless Gaming Headset')).toBe('🎧');
    expect(inferProductIcon('Unknown product')).toBe('🛒');
  });

  it('builds a promo layout without raw URL or invented deal facts', () => {
    const url = 'https://www.amazon.de/dp/B0ABCDEF12?tag=test-21';
    const text = buildSmartAutoCopy('Logitech G305 Gaming Mouse', url, true);
    const lines = text.split('\n');
    expect(lines[0]).toBe('🖱️ **Logitech G305 Gaming Mouse**');
    expect(lines[1]).toMatch(/\?$|\.$/);
    expect(lines[1]).not.toContain('Check the current price');
    expect(text).toContain(`-# 🛒 [Amazon](${url})`);
    expect(text).not.toMatch(/(^|\s)https:\/\//m);
    expect(text).not.toContain('See price & reviews');
    expect(text.endsWith('#ad · Affiliate link')).toBe(true);
    for (const word of ['discount', 'deal', '€', '$', 'in stock', '% off']) expect(text.toLowerCase()).not.toContain(word);
  });

  it('writes a "Thinking about a display upgrade?" style line per category', () => {
    expect(promoLine('LG UltraGear 27 Inch Gaming Monitor')).toMatch(/display|monitor|screen/i);
    expect(promoLine('Elgato Stream Deck MK.2')).toMatch(/stream|shortcut|scene/i);
    expect(promoLine('Elgato Stream Deck MK.2')).toBe(promoLine('Elgato Stream Deck MK.2'));
  });

  it('shows the OneLink hint as link line only for affiliate posts', () => {
    const url = 'https://www.amazon.com/dp/B0ABCDEF12?tag=test-20';
    expect(buildSmartAutoCopy('Mouse', url, true, true)).toContain(`-# 🌍 [Opens your local Amazon store](${url})`);
    expect(buildSmartAutoCopy('Mouse', url, false, true)).not.toContain('Opens your local Amazon store');
  });

  it('never uses "Amazon Product" as heading when the URL has no name', () => {
    const text = buildSmartAutoCopy('Amazon product B0ABCDEF12', 'https://www.amazon.com/dp/B0ABCDEF12', true);
    expect(text).not.toContain('Amazon Product');
    expect(text).not.toContain('B0ABCDEF12**');
    expect(text.split('\n')[0]).toBe("🛒 **Today's Amazon pick**");
  });

  it('prefers admin text over generated promo copy', () => {
    const text = buildSmartAutoCopy('Gaming Mouse', 'https://www.amazon.com/dp/B0ABCDEF12', true, false, 'My own line.');
    expect(text.split('\n')[1]).toBe('My own line.');
  });
});
