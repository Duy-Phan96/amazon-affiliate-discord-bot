import { describe, expect, it } from 'vitest';
import { LinkPreviewGuard, previewState, previewUrlVariants } from '../src/services/LinkPreviewGuard.js';
import { AmazonUrlParser } from '../src/services/AmazonUrlParser.js';
import { buildSmartAutoCopy } from '../src/services/ProductUrlPresentation.js';

const URL_ = 'https://www.amazon.com/dp/B0ABCDEF12?tag=test-20';
const CONTENT = buildSmartAutoCopy('Gaming Mouse Pad', URL_, true, true);
const GENERIC = { title: 'Amazon', thumbnail: { url: 'logo' } };
const PRODUCT = { title: 'Gaming Mouse Pad XXL', thumbnail: { url: 'pic' } };

/** previews[n] is what Discord attaches after the n-th load of the link. */
function fake(previews: any[][], failEdit = false) {
  const edits: any[] = [];
  const message = {
    id: 'm', embeds: previews[0]!,
    async edit(payload: any) {
      if (failEdit) throw new Error('deleted');
      edits.push(payload);
      if (payload.content) message.embeds = previews[edits.length] ?? message.embeds;
    },
  };
  return { message, edits };
}
const guard = () => new LinkPreviewGuard(4, 2, async () => {});

describe('link preview guard', () => {
  it('tells product previews from generic Amazon pages', () => {
    expect(previewState([])).toBe('NONE');
    for (const title of ['Amazon', 'Amazon.com', 'amazon.co.uk', 'Amazon.com. Spend less. Smile more.', 'Amazon Sign-In', 'Robot Check', 'Sorry! Something went wrong!', '']) {
      expect(previewState([{ title, thumbnail: {} }])).toBe('GENERIC');
    }
    for (const title of ['Amazon Fire TV Stick 4K', 'Amazon.com: WD_BLACK SN850X', 'Amazon Basics Mouse Pad']) {
      expect(previewState([{ title, thumbnail: {} }])).toBe('GOOD');
    }
    expect(previewState([{ title: 'Mouse' }])).toBe('INCOMPLETE');
  });

  it('keeps marketplace, ASIN and tag in every link variant', () => {
    const variants = previewUrlVariants(URL_);
    expect(new Set([URL_, ...variants]).size).toBe(3);
    for (const variant of variants) {
      expect(new AmazonUrlParser().parse(variant).canonicalUrl).toBe('https://www.amazon.com/dp/B0ABCDEF12');
      expect(new URL(variant).searchParams.get('tag')).toBe('test-20');
    }
  });

  it('leaves a good preview untouched', async () => {
    const { message, edits } = fake([[PRODUCT]]);
    expect(await guard().ensure(message, CONTENT, URL_)).toBe('OK');
    expect(edits).toEqual([]);
  });

  it('loads a generic or missing preview again and changes only the link', async () => {
    for (const first of [[GENERIC], []]) {
      const { message, edits } = fake([first, [PRODUCT]]);
      expect(await guard().ensure(message, CONTENT, URL_)).toBe('OK');
      expect(edits).toHaveLength(1);
      expect(edits[0].content).toBe(CONTENT.replace(URL_, previewUrlVariants(URL_)[0]!));
      expect(edits[0].allowedMentions.parse).toEqual([]);
    }
  });

  it('hides the card when it stays generic', async () => {
    const { message, edits } = fake([[GENERIC], [GENERIC], [GENERIC]]);
    expect(await guard().ensure(message, CONTENT, URL_)).toBe('HIDDEN');
    expect(edits).toHaveLength(3);
    expect(edits[2]).toEqual({ flags: 4 });
  });

  it('skips posts without a text link and survives failed edits', async () => {
    const skipped = fake([[]]);
    expect(await guard().ensure(skipped.message, '#ad · Affiliate link', URL_)).toBe('SKIPPED');
    expect(skipped.edits).toEqual([]);
    expect(await guard().ensure(fake([[GENERIC]], true).message, CONTENT, URL_)).toBe('FAILED');
  });
});
