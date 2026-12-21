import { describe, expect, it } from 'vitest';
import { AffiliateMarkdownRenderer, AFFILIATE_DISCLOSURE } from '../src/services/AffiliateMarkdownRenderer.js';

describe('AffiliateMarkdownRenderer', () => {
  const renderer = new AffiliateMarkdownRenderer();

  it('replaces affiliate link and adds disclosure', () => {
    const result = renderer.render('**Gaming Mouse**\n\n👉 {affiliate_link}', 'https://www.amazon.de/dp/B0ABCDEF12?tag=test-21');
    expect(result).toContain('?tag=test-21');
    expect(result).toContain(AFFILIATE_DISCLOSURE);
    expect(result).not.toContain('{affiliate_link}');
  });

  it('appends the affiliate link when placeholder is omitted', () => {
    const result = renderer.render('**Gaming Mouse**', 'https://example.test/product');
    expect(result).toContain('🛒 **[See price & reviews on Amazon](https://example.test/product)**');
  });

  it('shows clickable text instead of the raw affiliate URL', () => {
    const url = 'https://www.amazon.com/dp/B0BJL8SJ59?tag=test-20';
    const result = renderer.render('🎙️ **Elgato Stream Deck +**\nGive your setup a fresh look.\n👉 {affiliate_link}', url);
    expect(result).toContain(`👉 **[See price & reviews on Amazon](${url})**`);
    expect(result).not.toMatch(/(^|\s)https:\/\//m);
    expect(result.endsWith(AFFILIATE_DISCLOSURE)).toBe(true);
    expect(result).not.toContain('Opens your local Amazon store');
  });

  it('keeps the raw URL inside an existing Markdown link', () => {
    const result = renderer.render('[Buy it here]({affiliate_link})', 'https://example.test/p');
    expect(result).toContain('[Buy it here](https://example.test/p)');
  });

  it('adds the local store hint only when requested', () => {
    const result = renderer.render('**Mouse**\n{affiliate_link}', 'https://example.test/p', { localStoreHint: true });
    expect(result).toContain('-# 🌍 Opens your local Amazon store\n#ad · Affiliate link');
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
