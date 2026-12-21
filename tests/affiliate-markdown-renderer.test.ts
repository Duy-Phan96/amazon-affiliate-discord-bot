import { describe, expect, it } from 'vitest';
import { AffiliateMarkdownRenderer, AFFILIATE_DISCLOSURE } from '../src/services/AffiliateMarkdownRenderer.js';

const URL_ = 'https://www.amazon.com/dp/B0BJL8SJ59?tag=test-20';
const RAW_URL = /(^|\s)https:\/\//m;

describe('AffiliateMarkdownRenderer (own posts with View on Amazon button)', () => {
  const renderer = new AffiliateMarkdownRenderer();

  it('keeps the link only as a small masked line and adds the disclosure last', () => {
    const result = renderer.render('**Gaming Mouse**\n\n👉 {affiliate_link}', URL_);
    expect(result).toBe(`**Gaming Mouse**\n\n-# 🛒 [Amazon](${URL_})\n${AFFILIATE_DISCLOSURE}`);
    expect(result).not.toMatch(RAW_URL);
    expect(result).not.toContain('See price & reviews');
  });

  it('adds the masked link line when the placeholder is omitted', () => {
    const result = renderer.render('**Gaming Mouse**', URL_);
    expect(result).toContain(`-# 🛒 [Amazon](${URL_})`);
  });

  it('drops standalone placeholder lines in any emoji style', () => {
    const result = renderer.render('🎙️ **Elgato Stream Deck +**\nGive your setup a fresh look.\n➡️ {affiliate_link}\n{affiliate_link}', URL_);
    expect(result).toBe(`🎙️ **Elgato Stream Deck +**\nGive your setup a fresh look.\n\n-# 🛒 [Amazon](${URL_})\n${AFFILIATE_DISCLOSURE}`);
  });

  it('shows the OneLink local store hint as the link line', () => {
    const result = renderer.render('**Mouse**\n{affiliate_link}', URL_, { localStoreHint: true });
    expect(result.endsWith(`-# 🌍 [Opens your local Amazon store](${URL_})\n${AFFILIATE_DISCLOSURE}`)).toBe(true);
  });

  it('keeps the raw URL inside an existing Markdown link', () => {
    const result = renderer.render('[Buy it here]({affiliate_link})', 'https://example.test/p');
    expect(result).toContain('[Buy it here](https://example.test/p)');
  });

  it('uses clickable text inside a sentence', () => {
    const result = renderer.render('Grab it here: {affiliate_link} today', URL_);
    expect(result).toContain(`Grab it here: **[See price & reviews on Amazon](${URL_})** today`);
  });

  it('does not duplicate an existing disclosure', () => {
    const result = renderer.render(`**Mouse**\n{affiliate_link}\n${AFFILIATE_DISCLOSURE}`, URL_);
    expect(result.split(AFFILIATE_DISCLOSURE).length).toBe(2);
  });

  it('rejects unknown placeholders', () => {
    expect(() => renderer.render('{price}', 'https://example.test')).toThrow(/Unknown placeholder/);
  });

  it('neutralizes mass mentions', () => {
    const result = renderer.render('@everyone @here {affiliate_link}', 'https://example.test');
    expect(result).not.toContain('@everyone');
    expect(result).not.toContain('@here');
  });
});

describe('AffiliateMarkdownRenderer without a button', () => {
  const renderer = new AffiliateMarkdownRenderer();
  it('uses the clickable call-to-action text and separate hint line', () => {
    const result = renderer.render('**Mouse**\n👉 {affiliate_link}', URL_, { withButton: false, localStoreHint: true });
    expect(result).toBe(`**Mouse**\n👉 **[See price & reviews on Amazon](${URL_})**\n-# 🌍 Opens your local Amazon store\n${AFFILIATE_DISCLOSURE}`);
  });
});
