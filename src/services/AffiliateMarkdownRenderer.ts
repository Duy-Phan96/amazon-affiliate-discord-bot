import { UserInputError } from './SetupValidation.js';

const PLACEHOLDER = /\{([^{}\s]+)\}/g;
const ALLOWED = new Set(['affiliate_link']);
export const AFFILIATE_DISCLOSURE = '#ad · Affiliate link';
export const AFFILIATE_CTA_LABEL = 'See price & reviews on Amazon';
export const LOCAL_STORE_HINT = '-# 🌍 Opens your local Amazon store';

/** Clickable call-to-action text instead of a raw URL. Discord still builds the link preview. */
export function affiliateCta(url: string): string {
  return `**[${AFFILIATE_CTA_LABEL}](${url})**`;
}

/**
 * Replaces {affiliate_link}. Inside an existing Markdown link target "](…)" or "<…>" the raw URL is kept;
 * everywhere else the placeholder becomes the clickable call-to-action text.
 */
export function replaceAffiliatePlaceholder(source: string, url: string): string {
  return source.replace(/(\]\(|<)?\{affiliate_link\}/g, (_match, prefix?: string) => prefix ? `${prefix}${url}` : affiliateCta(url));
}

function neutralizeMentions(input: string): string {
  return input
    .replace(/@everyone/gi, '@\u200beveryone')
    .replace(/@here/gi, '@\u200bhere')
    .replace(/<@([!&]?\d+)>/g, '<@\u200b$1>');
}

export class AffiliateMarkdownRenderer {
  validate(source: string): void {
    if (!source.trim()) throw new UserInputError('Post message cannot be empty.');
    const unknown = [...source.matchAll(PLACEHOLDER)]
      .map(match => match[1])
      .filter(name => !ALLOWED.has(name));
    if (unknown.length) throw new UserInputError(`Unknown placeholder: {${unknown[0]}}. Use {affiliate_link} only.`);
  }

  render(source: string, affiliateLink: string, options: { localStoreHint?: boolean } = {}): string {
    this.validate(source);
    let rendered = source.trim();
    if (rendered.includes('{affiliate_link}')) {
      rendered = replaceAffiliatePlaceholder(rendered, affiliateLink);
    } else {
      rendered = `${rendered}\n\n🛒 ${affiliateCta(affiliateLink)}`;
    }
    rendered = neutralizeMentions(rendered);
    if (options.localStoreHint) rendered = `${rendered}\n${LOCAL_STORE_HINT}`;
    if (!rendered.includes(AFFILIATE_DISCLOSURE)) {
      rendered = `${rendered}\n${AFFILIATE_DISCLOSURE}`;
    }
    if (rendered.length > 2000) throw new UserInputError('Rendered post is too long for one Discord message. Shorten the Markdown text.');
    return rendered;
  }
}
