/** The parts of a Discord message the guard needs. discord.js updates `embeds` on the sent message when Discord adds the link preview. */
export interface PreviewMessage {
  id: string;
  embeds: ReadonlyArray<{ title?: string | null; image?: unknown; thumbnail?: unknown }>;
  edit(payload: any): Promise<unknown>;
}
export type PreviewResult = 'OK' | 'HIDDEN' | 'MISSING' | 'SKIPPED' | 'FAILED';
type PreviewState = 'GOOD' | 'GENERIC' | 'INCOMPLETE' | 'NONE';

/** MessageFlags.SuppressEmbeds. Kept as a number so this service has no Discord dependency. */
const SUPPRESS_EMBEDS = 4;
const NO_MENTIONS = { parse: [] as never[], repliedUser: false };
/** Titles of Amazon pages that are not a product page (start page, bot check, error page). */
const GENERIC_TITLE = /^(?:(?:www\.)?amazon(?:\.[a-z]{2,3}){0,2}|amazon(?:\.[a-z]{2,3}){1,2}\. spend less\..*|amazon sign-?in|robot check|bot check|page not found|sorry!.*|503\b.*|.*service unavailable.*)$/i;

export function previewState(embeds: PreviewMessage['embeds']): PreviewState {
  if (!embeds.length) return 'NONE';
  const products = embeds.filter(embed => embed.title?.trim() && !GENERIC_TITLE.test(embed.title.trim()));
  if (!products.length) return 'GENERIC';
  return products.some(embed => embed.thumbnail || embed.image) ? 'GOOD' : 'INCOMPLETE';
}

/**
 * Equivalent spellings of the same product link: same marketplace, ASIN and tracking ID.
 * Discord remembers a preview per URL for about 30 minutes, so only a different spelling makes it load the page again.
 */
export function previewUrlVariants(url: string): string[] {
  const match = /^(https:\/\/[^/]+)\/dp\/([A-Z0-9]{10})(\?.*)?$/i.exec(url);
  if (!match) return [];
  const [, origin, asin, query = ''] = match;
  return [`${origin}/dp/${asin}/${query}`, `${origin}/gp/product/${asin}${query}`];
}

/**
 * Discord builds the product preview by loading the Amazon page itself. Amazon sometimes answers with a generic page,
 * which shows up as an "Amazon / Amazon" card. The guard makes Discord try again and hides the card if it stays generic.
 * It only edits the bot's own message and never contacts Amazon.
 */
export class LinkPreviewGuard {
  constructor(
    private waitMs = 14_000,
    private pollMs = 2_000,
    private sleep: (ms: number) => Promise<void> = ms => new Promise(resolve => { setTimeout(resolve, ms).unref(); }),
  ) {}

  /** Runs in the background after a post was sent. Never throws: the post itself is already delivered. */
  async ensure(message: PreviewMessage, content: string, url: string): Promise<PreviewResult> {
    // Without the link in the text (BUTTON and EMBED style) Discord builds no preview.
    if (!content.includes(`(${url})`)) return 'SKIPPED';
    let result: PreviewResult;
    let retries = 0;
    try {
      let state = await this.waitForPreview(message, true);
      for (const variant of previewUrlVariants(url)) {
        if (state === 'GOOD') break;
        retries++;
        await message.edit({ content: content.replaceAll(`(${url})`, `(${variant})`), allowedMentions: NO_MENTIONS });
        // The old card can stay attached until the new one arrives, so a generic card is not final here.
        state = await this.waitForPreview(message, false);
      }
      if (state === 'GENERIC') {
        await message.edit({ flags: SUPPRESS_EMBEDS });
        result = 'HIDDEN';
      } else result = state === 'NONE' ? 'MISSING' : 'OK';
    } catch {
      result = 'FAILED';
    }
    if (retries || result !== 'OK') console.info(JSON.stringify({ event: 'link_preview', messageId: message.id, result, retries }));
    return result;
  }

  private async waitForPreview(message: PreviewMessage, stopOnGeneric: boolean): Promise<PreviewState> {
    for (let waited = 0; waited < this.waitMs; waited += this.pollMs) {
      await this.sleep(this.pollMs);
      const state = previewState(message.embeds);
      if (state === 'GOOD' || (stopOnGeneric && state === 'GENERIC')) return state;
    }
    return previewState(message.embeds);
  }
}
