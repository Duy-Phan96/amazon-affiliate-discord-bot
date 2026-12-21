import { AmazonUrlParser } from './AmazonUrlParser.js';
import { AFFILIATE_DISCLOSURE, buttonPostLinkLine } from './AffiliateMarkdownRenderer.js';

const GENERIC_SEGMENTS = new Set(['dp','product','gp','aw','d']);

export function inferProductTitleFromAmazonUrl(input: string): string | undefined {
  let url: URL;
  try { url = new URL(input.trim()); } catch { return undefined; }
  const parts = url.pathname.split('/').filter(Boolean);
  const asinIndex = parts.findIndex((part, index) =>
    ['dp','product','d'].includes(part.toLowerCase()) &&
    /^[A-Z0-9]{10}$/i.test(parts[index + 1] ?? '')
  );
  if (asinIndex <= 0) return undefined;
  const raw = parts[asinIndex - 1];
  if (!raw || GENERIC_SEGMENTS.has(raw.toLowerCase()) || /^[A-Z0-9]{10}$/i.test(raw)) return undefined;
  let decoded: string;
  try { decoded = decodeURIComponent(raw); } catch { decoded = raw; }
  const cleaned = decoded
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length < 4 || cleaned.length > 120 || !/[A-Za-zÀ-ÿ0-9]/.test(cleaned)) return undefined;
  return cleaned;
}

export function buildQuickProductPresentation(input: string, explicitTitle?: string | null, explicitText?: string | null) {
  const parser = new AmazonUrlParser();
  const parsed = parser.parse(input);
  const title = explicitTitle?.trim() || inferProductTitleFromAmazonUrl(input) || `Amazon product ${parsed.asin}`;
  const description = explicitText?.trim() || 'Open Amazon for current product details.';
  return { title: title.slice(0, 120), description: description.slice(0, 500), parsed };
}


interface CopyCategory { pattern: RegExp; icon: string; lines: string[] }

/** English promo copy per product type. Generic on purpose: no prices, discounts, stock or spec claims. */
const CATEGORIES: CopyCategory[] = [
  { pattern: /green screen|backdrop/, icon: '🟩', lines: [
    'Want a cleaner background on stream? A green screen hides the mess and opens up creative scenes.',
  ] },
  { pattern: /stream ?deck|macro pad|control pad/, icon: '🎛️', lines: [
    'Want one-tap control over scenes, mics and apps? A control deck keeps your stream and desktop shortcuts right at your fingertips.',
    'Tired of alt-tabbing mid-stream? Put your most-used actions on physical keys and keep your focus on the game.',
  ] },
  { pattern: /capture card|game capture|hd60|4k60/, icon: '📼', lines: [
    'Planning to stream or record console gameplay? A capture card is the bridge between your console and your streaming setup.',
    'Want to share your console sessions? Capture gameplay cleanly and send it straight to your stream or recordings.',
  ] },
  { pattern: /webcam|web cam|facecam|camera/, icon: '📷', lines: [
    'Ready to show your face on stream? A dedicated webcam is one of the quickest ways to make your broadcast feel more personal.',
    'Thinking about a sharper facecam? Upgrade from your laptop camera and look better in streams and calls.',
  ] },
  { pattern: /microphone|\bmic\b|mikrofon|podcast/, icon: '🎙️', lines: [
    'Is your voice the weakest part of your stream? A proper microphone is the upgrade your viewers will notice first.',
    'Want clearer comms and cleaner voice-overs? A dedicated mic makes a real difference for streaming and team chat.',
  ] },
  { pattern: /ring light|key light|light bar|led strip|light strip|lamp|lighting/, icon: '💡', lines: [
    'Is your camera picture a bit dark? Good lighting is the easiest way to make your stream look more professional.',
    'Want your setup to stand out on camera? Add some light and give your desk a cleaner, more polished look.',
  ] },
  { pattern: /headset|headphone|kopfhörer|earbud|earphone|iem/, icon: '🎧', lines: [
    'Looking for a new headset? Comfortable audio makes long gaming sessions and team chats so much better.',
    'Want to hear every footstep? A good headset is one of the most noticeable upgrades for competitive games.',
  ] },
  { pattern: /mouse ?pad|mousepad|desk mat|deskmat/, icon: '🟫', lines: [
    'Is your mouse fighting your desk? A large mousepad gives you smooth, consistent glide and a tidier setup.',
    'Thinking about a cleaner desk look? A big desk mat ties your setup together and gives your mouse room to move.',
  ] },
  { pattern: /mouse|maus/, icon: '🖱️', lines: [
    'Thinking about a mouse upgrade? The right shape and sensor can make aiming feel more natural in every game.',
    'Still gaming with an office mouse? A dedicated gaming mouse is a small change you will feel in every match.',
  ] },
  { pattern: /keyboard|tastatur|keycap/, icon: '⌨️', lines: [
    'Looking to upgrade your keyboard? A good board makes both gaming and typing feel a lot more satisfying.',
    'Want a keyboard that feels as good as it looks? This could be the centerpiece your desk setup is missing.',
  ] },
  { pattern: /monitor|display|screen/, icon: '🖥️', lines: [
    'Thinking about a display upgrade? A better monitor changes how every game, stream and video looks.',
    'Is your screen holding your setup back? A monitor upgrade is one of the most visible changes you can make.',
  ] },
  { pattern: /controller|gamepad|joystick|fight stick/, icon: '🎮', lines: [
    'Need another controller for couch co-op or your PC? A comfortable pad makes long sessions more fun.',
    'Looking for a controller upgrade? Better grip and responsive buttons make a difference in every game.',
  ] },
  { pattern: /ssd|nvme|hard drive|festplatte|storage|microsd|sd card/, icon: '💾', lines: [
    'Running out of space for your game library? More fast storage means less uninstalling and shorter load times.',
    'Is your drive full again? Give your games, clips and recordings the room they need.',
  ] },
  { pattern: /chair|stuhl|seat/, icon: '🪑', lines: [
    'Long gaming sessions taking a toll? A comfortable chair is an upgrade your back will thank you for.',
    'Thinking about a better seat for your setup? Comfort matters when sessions go late.',
  ] },
  { pattern: /desk|schreibtisch|monitor arm|monitor mount|headphone stand/, icon: '🧰', lines: [
    'Want a cleaner, more flexible setup? The right desk gear frees up space and makes everything easier to reach.',
    'Is your desk getting crowded? A little organisation goes a long way for a tidy gaming setup.',
  ] },
  { pattern: /router|wifi|wi-fi|mesh|ethernet|network/, icon: '📶', lines: [
    'Lag spikes ruining your matches? A better network setup helps keep your connection stable for gaming and streaming.',
    'Is your Wi-Fi the weak spot? Upgrade your network and give your games and streams a steadier connection.',
  ] },
  { pattern: /speaker|soundbar|lautsprecher/, icon: '🔊', lines: [
    'Want bigger sound without a headset? Desk speakers bring games, music and movies to life.',
  ] },
  { pattern: /hub|dock|cable|kabel|adapter|charger|charging/, icon: '🔌', lines: [
    'Running out of ports? The right hub or cable keeps your setup connected and your desk tidy.',
  ] },
  { pattern: /laptop|notebook/, icon: '💻', lines: [
    'Gaming on the go? A capable laptop lets you take your setup wherever you are.',
  ] },
];

const FALLBACK_LINES = [
  'Looking for your next setup upgrade? This pick is worth a closer look.',
  'Found something interesting for your setup. Take a look and see if it fits yours.',
];

const FALLBACK_HEADING = "Today's Amazon pick";

function pickLine(lines: string[], seed: string): string {
  let hash = 0;
  for (const char of seed) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return lines[hash % lines.length]!;
}

function categoryFor(text: string): CopyCategory | undefined {
  const lower = text.toLowerCase();
  return CATEGORIES.find(category => category.pattern.test(lower));
}

export function inferProductIcon(input: string): string {
  return categoryFor(input)?.icon ?? '🛒';
}

export function isFallbackTitle(title: string): boolean {
  return /^Amazon product [A-Z0-9]{10}$/i.test(title.trim()) || title.trim() === 'Amazon Product';
}

/** Promo line in the style "Thinking about a display upgrade? …". Never contains prices, discounts or stock claims. */
export function promoLine(title: string): string {
  const category = categoryFor(title);
  return pickLine(category?.lines ?? FALLBACK_LINES, title);
}

/**
 * AUTO layout for own posts (queue, /amazon post, auto posts). The message always carries a "View on Amazon" button,
 * so the URL only appears as a small masked link that keeps Discord's product preview (image) visible.
 */
export function buildSmartAutoCopy(title: string, affiliateUrl: string, affiliate = true, localStoreHint = false, customText?: string | null): string {
  const fallback = isFallbackTitle(title);
  const heading = fallback ? FALLBACK_HEADING : title;
  const icon = fallback ? '🛒' : inferProductIcon(title);
  const disclosure = affiliate ? AFFILIATE_DISCLOSURE : 'Amazon product link';
  return `${icon} **${heading}**\n${customText?.trim() || (fallback ? pickLine(FALLBACK_LINES, title) : promoLine(title))}\n\n${buttonPostLinkLine(affiliateUrl, affiliate && localStoreHint)}\n${disclosure}`;
}
