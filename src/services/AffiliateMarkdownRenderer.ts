import { UserInputError } from './SetupValidation.js';

const PLACEHOLDER = /\{([^{}\s]+)\}/g;
const ALLOWED = new Set(['affiliate_link']);
export const AFFILIATE_DISCLOSURE = '#ad · Affiliate link';
export const AFFILIATE_CTA_LABEL = 'See price & reviews on Amazon';
export const LOCAL_STORE_LABEL = 'Opens your local Amazon store';
export const LOCAL_STORE_HINT = `-# 🌍 ${LOCAL_STORE_LABEL}`;

/** Clickable call-to-action text instead of a raw URL. Used where no "View on Amazon" button exists (member replies, program posts). */
export function affiliateCta(url: string): string {
  return `**[${AFFILIATE_CTA_LABEL}](${url})**`;
}

/**
 * Small link line for posts that already carry a "View on Amazon" button.
 * The URL stays in the message text (masked) so Discord still unfurls the Amazon preview with the product image,
 * but no raw URL and no second big call-to-action is shown.
 */
export function buttonPostLinkLine(url: string, localStoreHint = false): string {
  return localStoreHint ? `-# 🌍 [${LOCAL_STORE_LABEL}](${url})` : `-# 🛒 [Amazon](${url})`;
}

/**
 * Replaces {affiliate_link}. Inside an existing Markdown link target "](…)" or "<…>" the raw URL is kept;
 * everywhere else the placeholder becomes the clickable call-to-action text.
 */
export function replaceAffiliatePlaceholder(source: string, url: string): string {
  return source.replace(/(\]\(|<)?\{affiliate_link\}/g, (_match, prefix?: string) => prefix ? `${prefix}${url}` : affiliateCta(url));
}

/** A line that contains nothing but an optional emoji/arrow and the placeholder, e.g. "👉 {affiliate_link}". */
const STANDALONE_PLACEHOLDER_LINE = /^[^\p{L}\p{N}\[\]()<>{}]*\{affiliate_link\}[^\p{L}\p{N}\[\]()<>{}]*$/u;

export function neutralizeMentions(input: string): string {
  return input
    .replace(/@everyone/gi, '@\u200beveryone')
    .replace(/@here/gi, '@\u200bhere')
    .replace(/<@([!&]?\d+)>/g, '<@\u200b$1>');
}

export interface AffiliateRenderOptions {
  /** OneLink is declared for the link's marketplace. */
  localStoreHint?: boolean;
  /** The message carries a "View on Amazon" link button. Default true: all own posts (queue, /amazon post, auto) have one. */
  withButton?: boolean;
}

export class AffiliateMarkdownRenderer {
  validate(source: string): void {
    if (!source.trim()) throw new UserInputError('Post message cannot be empty.');
    const unknown = [...source.matchAll(PLACEHOLDER)]
      .map(match => match[1])
      .filter(name => !ALLOWED.has(name));
    if (unknown.length) throw new UserInputError(`Unknown placeholder: {${unknown[0]}}. Use {affiliate_link} only.`);
  }

  render(source: string, affiliateLink: string, options: AffiliateRenderOptions = {}): string {
    this.validate(source);
    const withButton = options.withButton ?? true;
    let rendered = source.trim();
    if (withButton) {
      // The button is the call to action: drop "👉 {affiliate_link}" lines instead of showing link text twice.
      rendered = rendered.split('\n').filter(line => !STANDALONE_PLACEHOLDER_LINE.test(line.trim())).join('\n').trim();
      rendered = replaceAffiliatePlaceholder(rendered, affiliateLink);
      rendered = neutralizeMentions(rendered);
      rendered = `${rendered}\n\n${buttonPostLinkLine(affiliateLink, options.localStoreHint)}`;
    } else {
      rendered = rendered.includes('{affiliate_link}')
        ? replaceAffiliatePlaceholder(rendered, affiliateLink)
        : `${rendered}\n\n🛒 ${affiliateCta(affiliateLink)}`;
      rendered = neutralizeMentions(rendered);
      if (options.localStoreHint) rendered = `${rendered}\n${LOCAL_STORE_HINT}`;
    }
    if (!rendered.includes(AFFILIATE_DISCLOSURE)) {
      rendered = `${rendered}\n${AFFILIATE_DISCLOSURE}`;
    }
    if (rendered.length > 2000) throw new UserInputError('Rendered post is too long for one Discord message. Shorten the Markdown text.');
    return rendered;
  }
}
