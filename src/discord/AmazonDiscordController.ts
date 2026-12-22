import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelSelectMenuBuilder, ChannelType,
  Client, EmbedBuilder, Events, PermissionFlagsBits, StringSelectMenuBuilder,
  ModalBuilder, TextInputBuilder, TextInputStyle, escapeMarkdown, MessageFlags,
  type Interaction, type ChatInputCommandInteraction, type MessageComponentInteraction,
  type ModalSubmitInteraction, type Message, type MessageActionRowComponentBuilder,
} from 'discord.js';
import { ConfigRepository } from '../repositories/ConfigRepository.js';
import { DeliveryRepository } from '../repositories/DeliveryRepository.js';
import { MARKETPLACES, type MarketplaceCode } from '../domain/amazon.js';
import type { SetupConfig, LinkMode, ProductMode } from '../domain/config.js';
import { DraftStore, type Draft } from '../services/DraftStore.js';
import { ProductLinkService } from '../services/ProductLinkService.js';
import { hasAffiliateTag } from '../services/MessageLinkPolicy.js';
import { UserInputError, validateSetup } from '../services/SetupValidation.js';
import { listAmazonPrograms, getAmazonProgram, type AmazonProgramKey } from '../programs/AmazonProgramCatalog.js';
import { AmazonProgramLinkService } from '../services/AmazonProgramLinkService.js';
import { ProgramTemplateRenderer } from '../services/ProgramTemplateRenderer.js';
import { AmazonProgramTemplateRepository, type AmazonProgramTemplateRow } from '../repositories/AmazonProgramTemplateRepository.js';
import { paginateChannelChoices, type ChannelChoicePage } from '../services/ChannelPagination.js';
import { buildQuickProductPresentation, buildSmartAutoCopy, inferProductTitleFromAmazonUrl } from '../services/ProductUrlPresentation.js';
import { AmazonPostQueueRepository, type QueueItemStyle } from '../repositories/AmazonPostQueueRepository.js';
import { AmazonQueueScheduler } from '../services/AmazonQueueScheduler.js';
import { AffiliateMarkdownRenderer, affiliateCta, LOCAL_STORE_HINT } from '../services/AffiliateMarkdownRenderer.js';
import { parseQueueImportJson, type QueueImportPost } from '../services/QueueImportParser.js';
import { hasPriceClaim } from '../services/PriceClaimDetector.js';
import { MAX_CATEGORIES, MAX_CATEGORY_NAME_LENGTH, MAX_PENDING_PER_CATEGORY, normalizeCategoryName } from '../domain/queueCategory.js';
import { AmazonHomepageScheduler } from '../services/AmazonHomepageScheduler.js';

type UI = ChatInputCommandInteraction | MessageComponentInteraction | ModalSubmitInteraction;
type SetupData = { config: SetupConfig; revision: number; channelPage: number };
type ProductData = { url: string; title: string; note: string; channel?: string; revision: number };
type ProgramPostData = { programKey: AmazonProgramKey; body: string; templateName: string; channel?: string; revision: number; templateId?: number; channelPage: number };
type QueueDraftData = { url: string; name: string; body: string; itemId?: number; queueId: number };
/** queueId: existing category. Without it, newName is created when the import is confirmed. */
type QueueImportData = { fileName: string; posts: QueueImportPost[]; fileInterval?: number; newName?: string; queueId?: number; channelId: string | null; intervalHours: number };
const LABELS = Object.fromEntries(Object.entries(MARKETPLACES).map(([code, market]) => [code, market.domain.replace('amazon', 'Amazon')])) as Record<MarketplaceCode, string>;
/** Never prints "undefined": unknown or legacy marketplace codes stored in the database are shown as their raw code. */
export function marketplaceLabel(code: string): string {
  return Object.hasOwn(LABELS, code) ? LABELS[code as MarketplaceCode] : `Unknown marketplace (${code || 'empty'})`;
}
export function marketplaceFlag(code: string): string {
  return Object.hasOwn(MARKETPLACES, code) ? MARKETPLACES[code as MarketplaceCode].flag : '❔';
}
const LINK_MODE_TEXT: Record<string, string> = {
  OFF: 'Off — no automatic replies',
  BUTTON: 'BUTTON — short reply with a "View on Amazon" button',
  REPLY: 'REPLY — reply with a clickable text link',
};
const ONE_LINK = 'https://affiliate-program.amazon.com/help/node/topic/GKHRXG4YEJBTCAFC';
const DISCLOSURE_GUIDE = 'https://partnernet.amazon.de/help/node/topic/GHQNZAU6669EZS98';
const DISCLOSURE = '#ad · Affiliate link';
const NOT_A_POST_CHANNEL = 'This channel is not saved for Amazon posts yet. Open /amazon queue manage here, press 📢 Channels and then ➕ Add this channel.';

/**
 * Reply to an Amazon link a member posted (link behavior REPLY / BUTTON). Separate from own posts:
 * the member's message already shows Amazon's preview, so the reply never repeats the raw URL.
 * REPLY: clickable text link, no button. BUTTON: short text, the button is the link.
 */
export function renderMemberLinkReply(mode: 'REPLY' | 'BUTTON' | string, result: { url: string; affiliate: boolean }, title: string | undefined, localStoreHint: boolean): string {
  const lines: string[] = [];
  if (title) lines.push(`**${title}**`);
  if (mode === 'REPLY') lines.push(`🛒 ${affiliateCta(result.url)}`);
  else if (!title) lines.push(result.affiliate ? 'Amazon affiliate link' : 'Amazon product link');
  if (result.affiliate && localStoreHint) lines.push(LOCAL_STORE_HINT);
  lines.push(result.affiliate ? DISCLOSURE : '-# No affiliate tag added.');
  return lines.join('\n');
}
const NO_MENTIONS = { parse: [] as never[], repliedUser: false };
const buttons = (...items: ButtonBuilder[]) => new ActionRowBuilder<ButtonBuilder>().addComponents(...items);
const button = (id: string, text: string, style = ButtonStyle.Secondary) => new ButtonBuilder().setCustomId(id).setLabel(text).setStyle(style);
const link = (url: string, text: string) => new ButtonBuilder().setURL(url).setLabel(text).setStyle(ButtonStyle.Link);

export class AmazonDiscordController {
  private setup = new DraftStore<SetupData>();
  private products = new DraftStore<ProductData>();
  private programPosts = new DraftStore<ProgramPostData>();
  private queueDrafts = new DraftStore<QueueDraftData>();
  private queueImports = new DraftStore<QueueImportData>();
  private links: ProductLinkService;
  private programLinks: AmazonProgramLinkService;
  private programRenderer = new ProgramTemplateRenderer();
  private affiliateMarkdown = new AffiliateMarkdownRenderer();
  constructor(
    private client: Client,
    private repo: ConfigRepository,
    private deliveries: DeliveryRepository,
    private allowedGuildId?: string,
    private templates?: AmazonProgramTemplateRepository,
    private queues?: AmazonPostQueueRepository,
    private queueScheduler?: AmazonQueueScheduler,
    private homepageScheduler?: AmazonHomepageScheduler,
  ) {
    this.links = new ProductLinkService(repo);
    this.programLinks = new AmazonProgramLinkService(repo);
  }
  register() {
    this.client.on(Events.InteractionCreate, i => { void this.handle(i).catch(() => console.warn(JSON.stringify({ event: 'interaction_response_failed' }))); });
    this.client.on(Events.MessageCreate, m => { void this.onMessage(m).catch(() => console.warn(JSON.stringify({ event: 'automatic_link_failed' }))); });
  }
  private async show(i: UI, content: string, components: ActionRowBuilder<MessageActionRowComponentBuilder>[] = [], embeds: EmbedBuilder[] = []) {
    const payload = { content, components, embeds, allowedMentions: NO_MENTIONS };
    if (i.deferred || i.replied) await i.editReply(payload);
    else if (i.isMessageComponent()) await i.update(payload);
    else if (i.isModalSubmit() && i.isFromMessage()) await i.update(payload);
    else await i.reply({ ...payload, ephemeral: true });
  }
  private async handle(i: Interaction) {
    if (!(i.isChatInputCommand() || i.isMessageComponent() || i.isModalSubmit())) return;
    if (i.isChatInputCommand() ? i.commandName !== 'amazon' : !i.customId.startsWith('amazon:')) return;
    if (this.allowedGuildId && i.guildId !== this.allowedGuildId) return;
    try {
      if (!i.guildId || !i.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) throw new UserInputError('Use this in a server where you have Manage Server permission.');
      if (i.isChatInputCommand()) return await this.command(i);
      const [, kind, id, action, scope] = i.customId.split(':');
      if (kind === 'setup') await this.setupAction(i, id, action);
      else if (kind === 'product') await this.productAction(i, id, action);
      else if (kind === 'programs') await this.programsAction(i, id, action);
      else if (kind === 'programpost') await this.programPostAction(i, id, action);
      else if (kind === 'template') await this.templateAction(i, id, action);
      else if (kind === 'templateedit') await this.templateEditAction(i, id, action);
      else if (kind === 'queue') await this.queueAction(i, id, action, scope);
      else if (kind === 'import') await this.queueImportAction(i, id, action);
      else if (kind === 'queuedraft') await this.queueDraftAction(i, id, action);
      else throw new UserInputError('This is an old control. Start the relevant /amazon command again.');
    } catch (error) {
      const content = error instanceof UserInputError ? error.message : 'The action could not be completed. Check the bot permissions and start the command again.';
      // Never dump an exception: Discord errors can contain request bodies/tokens.
      if (!(error instanceof UserInputError)) console.warn(JSON.stringify({ event: 'amazon_action_failed', guildId: i.guildId }));
      if (i.deferred || i.replied) await i.editReply({ content, components: [], embeds: [], allowedMentions: NO_MENTIONS });
      else if (i.isModalSubmit() && i.isFromMessage()) await i.update({ content, components: [], embeds: [], allowedMentions: NO_MENTIONS });
      else await i.reply({ content, ephemeral: true, allowedMentions: NO_MENTIONS });
    }
  }
  private async command(i: ChatInputCommandInteraction) {
    const guildId = i.guildId!;
    const group = (i.options as any).getSubcommandGroup?.(false) ?? null;
    const sub = i.options.getSubcommand();
    if (group === 'queue') return this.queueCommand(i, sub);
    if (group === 'homepage') return this.homepageCommand(i, sub);
    if (sub === 'link') {
      const result = this.links.generate(guildId, i.options.getString('url', true).trim());
      const oneLink = this.repo.listMarketplaces(guildId).some(m => m.marketplace === result.marketplace && m.enabled && m.onelink_enabled);
      const content = `**${result.affiliate ? 'Your affiliate link' : 'Your product link'} — only visible to you**\n<${result.url}>\n\n${result.affiliate ? DISCLOSURE : 'Basic mode: no affiliate tag added.'}\n\nSource: ${marketplaceLabel(result.marketplace)} · ASIN ${result.asin}\n${oneLink && result.affiliate ? 'OneLink: declared by you; redirection and commission are not verified.' : 'OneLink is not required to generate this link.'}\n\nCopy the link together with its disclosure, or use /amazon product for a reviewed channel post. No public message was sent.`;
      return this.show(i, content, [buttons(link(result.url, 'View on Amazon'), link(ONE_LINK, 'OneLink guide'))]);
    }
    if (sub === 'post') {
      if (!i.channelId || !this.repo.isPostChannel(guildId, i.channelId)) throw new UserInputError(NOT_A_POST_CHANNEL);
      const input = i.options.getString('url', true).trim();
      const result = this.links.generate(guildId, input);
      const presentation = buildQuickProductPresentation(
        input,
        i.options.getString('title'),
        i.options.getString('text'),
      );
      const style = i.options.getString('style') ?? 'AUTO';
      const channel = await this.targetChannel(guildId, i.channelId, i.user.id);
      const eventId = `quickpost:${i.id}`;
      if (!this.deliveries.reserve(guildId, eventId, channel.id, result.canonicalUrl)) {
        throw new UserInputError('This post already has a delivery attempt. Check the channel before retrying.');
      }
      const useEmbed = style === 'EMBED';
      const useNativePreview = style === 'AUTO';
      const payload = useEmbed
        ? {
            content: result.affiliate ? DISCLOSURE : 'Amazon product link · No affiliate tag added.',
            embeds: [new EmbedBuilder()
              .setTitle(escapeMarkdown(presentation.title))
              .setURL(result.url)
              .setDescription(escapeMarkdown(presentation.description))
              .setFooter({ text: `${marketplaceLabel(result.marketplace)} · ASIN ${result.asin} · No live product data fetched` })],
            components: [buttons(link(result.url, 'View on Amazon'))],
            allowedMentions: NO_MENTIONS,
          }
        : {
            content: useNativePreview
              ? buildSmartAutoCopy(escapeMarkdown(presentation.title), result.url, result.affiliate, this.localStore(i.guildId!, result), i.options.getString('text') ? escapeMarkdown(i.options.getString('text')!) : null)
              : `${result.affiliate ? DISCLOSURE : 'Amazon product link · No affiliate tag added.'}${presentation.title !== `Amazon product ${result.asin}` ? `\n**${escapeMarkdown(presentation.title)}**` : ''}`,
            components: [buttons(link(result.url, 'View on Amazon'))],
            allowedMentions: NO_MENTIONS,
          };
      try {
        const message = await channel.send(payload);
        this.deliveries.sent(guildId, eventId, message.id);
      } catch {
        this.deliveries.unknown(guildId, eventId);
        throw new UserInputError('Delivery could not be confirmed. Check this channel before retrying; the bot will not automatically resend.');
      }
      return this.show(i, `Affiliate post published in <#${channel.id}>. The Amazon link stayed on its original marketplace; the bot-generated post copy remains English.`);
    }
    if (sub === 'setup') {
      const current = this.repo.getGuild(guildId);
      const active = this.repo.listMarketplaces(guildId).filter(m => m.enabled);
      const draft = this.setup.create(i.id, guildId, i.user.id, 'mode', {
        revision: current.revision,
        channelPage: 0,
        config: { productMode: current.product_mode, marketplaces: active.map(m => m.marketplace),
          tags: Object.fromEntries(active.map(m => [m.marketplace, m.affiliate_tag])),
          oneLinkDeclared: active.some(m => !!m.onelink_enabled),
          channels: this.repo.listLinkChannels(guildId).map(c => c.channel_id), linkMode: current.link_mode },
      });
      return this.setupView(i, i.id, draft);
    }
    if (sub === 'product') {
      this.products.create(i.id, guildId, i.user.id, 'details', { url: '', title: '', note: '', revision: this.repo.getGuild(guildId).revision });
      return i.showModal(this.productModal(i.id));
    }
    if (sub === 'programs') return this.programsHome(i);
    if (sub === 'settings') return this.settingsView(i);
    if (sub === 'guide') return this.show(i, '**Affiliate links — no product API needed**\nUse /amazon link url:<full product URL> to get your link privately. Use /amazon product for a preview before a public post. With BUTTON or REPLY enabled, new untagged Amazon links in configured channels receive a bot reply automatically. Already-tagged links are skipped automatically.\n\nAffiliate mode uses your real ID for each original marketplace. Basic mode remains available without a partner account. Only full DE/US/UK/FR/IT/ES/AU/JP product URLs are supported; expand amzn.to / amzn.eu links yourself. A product name alone is not a product lookup.\n\nOneLink is optional and configured with Amazon. A saved declaration does not verify Discord redirection or account approval. No live prices, pictures or deals are fetched. Check that your actual Discord/site usage is accepted by Amazon and provide the separate account/site disclosure.', [buttons(link(ONE_LINK, 'Amazon OneLink guide'), link(DISCLOSURE_GUIDE, 'Why disclose affiliate links?'))]);
    const g = this.repo.getGuild(guildId);
    const markets = this.repo.listMarketplaces(guildId).filter(m => m.enabled);
    const channels = this.repo.listLinkChannels(guildId);
    const programReady = (() => { try { this.programLinks.generate(guildId, 'amazon_visa'); return true; } catch { return false; } })();
    const activeTemplates = this.templates?.activeCount(guildId) ?? 0;
    const content = `**Amazon Status**\nMode: ${g.product_mode}\nReplies to member links: ${LINK_MODE_TEXT[g.link_mode] ?? g.link_mode}\nOwn posts (queue, /amazon post, auto): promo text + View on Amazon button\nMarketplace rule: **Original source link**\nMarketplaces: ${markets.map(m => marketplaceLabel(m.marketplace)).join(', ') || 'Not configured'}\nChannels: ${channels.map(c => `<#${c.channel_id}>`).join(', ') || 'Not configured'}\nOneLink: ${markets.some(m => m.onelink_enabled) ? 'Optional Amazon-side setup declared by operator' : 'Optional · not configured'}\nAmazon Programs: ${programReady ? '3 available' : 'Requires Amazon.de Affiliate tracking ID'}\nProgram templates: ${activeTemplates} active\nServer scope: ${this.allowedGuildId ? 'Restricted to this test server' : 'Configured servers'}\n\nAPI access is not required for this version.\nUnresolved delivery attempts: ${this.deliveries.unresolved(guildId)}`;
    return this.show(i, content, [buttons(link(ONE_LINK, 'OneLink setup'), link(DISCLOSURE_GUIDE, 'Disclosure guide'))]);
  }
  private async settingsView(i: UI) {
    const g = this.repo.getGuild(i.guildId!);
    const markets = this.repo.listMarketplaces(i.guildId!).filter(m => m.enabled);
    const channels = this.repo.listLinkChannels(i.guildId!);
    const affiliate = g.product_mode === 'AFFILIATE';
    const marketLines = markets.map(m => {
      const id = affiliate ? (m.affiliate_tag ? `\`${m.affiliate_tag}\`` : '_no tracking ID_') : '_Basic mode, no tag_';
      const oneLink = affiliate && m.onelink_enabled ? ' · 🌍 OneLink' : '';
      return `${marketplaceFlag(m.marketplace)} **${marketplaceLabel(m.marketplace)}** — ${id}${oneLink}`;
    });
    return this.show(i,
      `**Amazon Settings**\nMode: **${g.product_mode}**\n\n**Tracking IDs**\n${marketLines.join('\n') || '_No marketplaces configured._'}\n\n**Own posts** (queue, /amazon post, auto posts)\nPromo text, product preview, ${affiliate ? '#ad · Affiliate link, ' : ''}View on Amazon button.${affiliate && markets.some(m => m.onelink_enabled) ? ' OneLink stores show “Opens your local Amazon store”.' : ''}\nChannels: ${this.repo.listPostChannels(i.guildId!).map(row => `<#${row.channel_id}>`).join(', ') || '_none_'} · change in /amazon queue manage → 📢 Channels\n\n**Replies to member links**\n${LINK_MODE_TEXT[g.link_mode] ?? g.link_mode}\nChannels: ${channels.map(row => `<#${row.channel_id}>`).join(', ') || '_none_'}\n\n-# Links always stay on their original Amazon marketplace. Tracking IDs, OneLink and member link replies are changed with /amazon setup.`,
      [buttons(link(ONE_LINK, 'OneLink guide'), link(DISCLOSURE_GUIDE, 'Disclosure guide'))],
    );
  }

  private async getChannelPage(guildId: string, requestedPage: number, allowedIds?: string[]): Promise<ChannelChoicePage> {
    const guild = await this.client.guilds.fetch(guildId);
    const fetched = await guild.channels.fetch();
    const allowed = allowedIds ? new Set(allowedIds) : null;
    const choices = [...fetched.values()]
      .filter(channel => channel && channel.type === ChannelType.GuildText && (!allowed || allowed.has(channel.id)))
      .map(channel => {
        const value = channel as any;
        return {
          id: value.id as string,
          name: String(value.name ?? 'channel'),
          category: value.parent?.name ? String(value.parent.name) : undefined,
          position: Number(value.rawPosition ?? value.position ?? 0),
        };
      });
    return paginateChannelChoices(choices, requestedPage, 20);
  }

  private channelSelectRow(customId: string, page: ChannelChoicePage, selectedIds: string[] = []) {
    if (!page.items.length) return null;
    const selected = new Set(selectedIds);
    const menu = new StringSelectMenuBuilder()
      .setCustomId(customId)
      .setPlaceholder(`Select channels · page ${page.page + 1}/${page.totalPages}`)
      .setMinValues(0)
      .setMaxValues(Math.min(5, page.items.length))
      .addOptions(...page.items.map(channel => ({
        label: `# ${channel.name}`.slice(0, 100),
        value: channel.id,
        description: (channel.category ? `Category: ${channel.category}` : 'No category').slice(0, 100),
        default: selected.has(channel.id),
      })));
    return new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu);
  }

  private async setupView(i: UI, id: string, draft: Draft<SetupData>) {
    const c = draft.data.config;
    const key = (action: string) => `amazon:setup:${id}:${action}`;
    const rows: ActionRowBuilder<MessageActionRowComponentBuilder>[] = [];
    let content = '';
    if (draft.step === 'mode') {
      content = '**Step 1 / 6 — How do you want to share products?**\n\n**Affiliate:** links contain your own Amazon tracking ID, so qualifying purchases can earn a commission. You need an Amazon Associates account.\n**Basic:** normal product links without tracking. No Amazon account needed.\n\n**What to do:** choose one option in the menu.\n-# Six short steps. You can go back at any time, and nothing changes until you press Save at the end.';
      rows.push(new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(new StringSelectMenuBuilder().setCustomId(key('mode')).setPlaceholder('Choose Affiliate or Basic').addOptions({ label: 'Affiliate — my tracking IDs', value: 'AFFILIATE' }, { label: 'Basic — no partner account', value: 'BASIC' })));
    } else if (draft.step === 'marketplaces') {
      content = `**Step 2 / 6 — Which Amazon stores do you link to?**\n\nThe bot only creates links for the stores you select here. An Amazon.de link stays on Amazon.de, an Amazon.com link stays on Amazon.com.\n\n**What to do:** select one or more stores in the menu.${c.productMode === 'AFFILIATE' ? ' Only choose stores for which you have your own tracking ID.' : ''}`;
      rows.push(new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(new StringSelectMenuBuilder().setCustomId(key('marketplaces')).setPlaceholder('Select marketplaces').setMinValues(1).setMaxValues(Object.keys(MARKETPLACES).length).addOptions(...Object.keys(MARKETPLACES).map(code => ({ label: LABELS[code as MarketplaceCode], value: code, default: c.marketplaces.includes(code as MarketplaceCode) })))));
    } else if (draft.step === 'tags') {
      content = '**Step 2 / 6 — Enter your tracking IDs**\n\nThe tracking ID tells Amazon that a click came from you. It looks like `yourname-21`. You find it in your Amazon Associates account (PartnerNet) under your tracking IDs.\n\n**What to do:** press **Enter tracking IDs** and fill in one ID per store.\n-# Each store needs its own real ID; do not change the ending of another one. Never enter passwords or API keys here.';
      rows.push(buttons(button(key('open_tags'), 'Enter tracking IDs', ButtonStyle.Primary)));
    } else if (draft.step === 'onelink') {
      content = '**Step 3 / 6 — Do you use Amazon OneLink? (optional)**\n\nOneLink is an Amazon feature that can send visitors to the Amazon store of their own country. You switch it on in your Amazon Associates account, not in this bot.\n\n**What to do:** press **I use OneLink** only if you already set it up at Amazon. Posts then show “Opens your local Amazon store”. If you are not sure, press **Skip OneLink**; everything else works without it.\n-# The bot cannot check whether OneLink is active.';
      rows.push(buttons(button(key('onelink_yes'), 'I use OneLink'), button(key('onelink_no'), 'Skip OneLink'), link(ONE_LINK, 'Open OneLink guide')));
    } else if (draft.step === 'channels') {
      const page = await this.getChannelPage(i.guildId!, draft.data.channelPage);
      draft.data.channelPage = page.page;
      content = `**Step 4 / 6 — Where do members share Amazon links?**\n\nIn these channels the bot can reply to Amazon links from members. You decide in the next step whether it does. You can also use them for your own posts.\n\n**What to do:** choose 1–5 channels in the menu, or press **➕ Add this channel** for the channel you are in. Then press **Continue**.\n\nSelected **${c.channels.length} / 5**: ${c.channels.map(v => `<#${v}>`).join(', ') || '_none_'}\nList page: **${page.page + 1} / ${page.totalPages}**\n-# Channels only for your own posts, such as Gaming or Anime, are added later in /amazon queue manage → 📢 Channels.`;
      const select = this.channelSelectRow(key('channels'), page, c.channels);
      if (select) rows.push(select);
      const nav: ButtonBuilder[] = [];
      if (page.page > 0) nav.push(button(key('channels_prev'), 'Previous'));
      if (page.page + 1 < page.totalPages) nav.push(button(key('channels_next'), 'Next'));
      nav.push(button(key('current_channel'), '➕ Add this channel', ButtonStyle.Primary));
      nav.push(button(key('channels_continue'), 'Continue', ButtonStyle.Success));
      rows.push(buttons(...nav));
    } else if (draft.step === 'behavior') {
      content = '**Step 5 / 6 — Should the bot reply to member links?**\n\nThis applies when a member posts an Amazon link in a channel from step 4.\n\n**Off:** the bot stays silent.\n**BUTTON:** short reply with a View on Amazon button.\n**REPLY:** reply with a clickable text link.\n\n**What to do:** choose one option. If you only want to publish your own posts, choose **Off**.\n-# Your own posts are not affected. Member messages are never changed, and links that already contain a tracking ID are skipped.';
      rows.push(new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(new StringSelectMenuBuilder().setCustomId(key('behavior')).setPlaceholder('Choose behavior').addOptions({ label: 'Off — no automatic replies', value: 'OFF' }, { label: 'BUTTON — reply with View on Amazon button', value: 'BUTTON' }, { label: 'REPLY — reply with clickable text link', value: 'REPLY' })));
    } else if (draft.step === 'review') {
      content = `**Step 6 / 6 — Check and save**\nNothing is saved yet. Check the summary and press **Save configuration**.\n\nMode: ${c.productMode}\n${c.marketplaces.map(m => `${LABELS[m]}: ${c.productMode === 'AFFILIATE' ? c.tags[m] : 'No affiliate tag'}`).join('\n')}\nOneLink: ${c.oneLinkDeclared ? 'Operator declaration only' : 'Not used'}\nMember link channels: ${c.channels.map(v => `<#${v}>`).join(', ')}\nReplies to member links: ${c.linkMode}\n\n${c.productMode === 'AFFILIATE' ? '**Every affiliate post includes:**\n' + DISCLOSURE + '\n\nBy saving, you confirm you checked the applicable Amazon site/Discord usage and disclosure requirements. This is not verification or approval by Amazon.' : 'No affiliate tracking or commission statement is added. Commercial promotions can still need advertising disclosure.'}\n\nUnselected old channels/marketplaces will be disabled. No Discord channels or member messages are deleted.`;
      rows.push(buttons(button(key('save'), 'Save configuration', ButtonStyle.Success), link(DISCLOSURE_GUIDE, 'Disclosure requirements')));
    }
    const nav = [button(key('cancel'), 'Cancel', ButtonStyle.Danger)];
    if (draft.step !== 'mode') nav.unshift(button(key(`back_${draft.step}`), 'Back'));
    rows.push(buttons(...nav));
    await this.show(i, content, rows);
  }
  private async setupAction(i: MessageComponentInteraction | ModalSubmitInteraction, id: string, action: string) {
    const draft = this.setup.get(id, i.guildId!, i.user.id);
    const c = draft.data.config;
    if (draft.step === 'saving') throw new UserInputError('Saving has already started.');
    if (action === 'cancel') { this.setup.remove(id); return this.show(i, 'Cancelled. Your saved settings were not changed.'); }
    if (action.startsWith('back_')) {
      this.setup.requireStep(draft, action.slice(5));
      const back: Record<string, string> = { marketplaces: 'mode', tags: 'marketplaces', onelink: 'tags', channels: c.productMode === 'BASIC' ? 'marketplaces' : 'onelink', behavior: 'channels', review: 'behavior' };
      draft.step = back[draft.step];
    } else if (action === 'mode' && i.isStringSelectMenu()) {
      this.setup.requireStep(draft, 'mode');
      if (!['BASIC', 'AFFILIATE'].includes(i.values[0])) throw new UserInputError('Select a valid mode.');
      c.productMode = i.values[0] as ProductMode;
      if (c.productMode === 'BASIC') { c.tags = {}; c.oneLinkDeclared = false; }
      draft.step = 'marketplaces';
    } else if (action === 'marketplaces' && i.isStringSelectMenu()) {
      this.setup.requireStep(draft, 'marketplaces');
      if (!i.values.length || i.values.length > Object.keys(MARKETPLACES).length || i.values.some(m => !Object.hasOwn(MARKETPLACES, m))) throw new UserInputError('Choose supported marketplaces.');
      c.marketplaces = i.values as MarketplaceCode[];
      draft.step = c.productMode === 'AFFILIATE' ? 'tags' : 'channels';
    } else if (action === 'open_tags' && i.isButton()) {
      this.setup.requireStep(draft, 'tags');
      if (c.marketplaces.length > 5) {
        const input = new TextInputBuilder().setCustomId('all_tags').setLabel('One COUNTRY=tracking-id per line')
          .setStyle(TextInputStyle.Paragraph).setRequired(true).setMaxLength(1000)
          .setValue(c.marketplaces.map(m => m + '=' + (c.tags[m] ?? '')).join('\n'));
        return i.showModal(new ModalBuilder().setCustomId(`amazon:setup:${id}:tags`).setTitle('Marketplace tracking IDs')
          .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input)));
      }
      return i.showModal(new ModalBuilder().setCustomId(`amazon:setup:${id}:tags`).setTitle('Marketplace tracking IDs').addComponents(...c.marketplaces.map(m => {
        const input = new TextInputBuilder()
          .setCustomId(m)
          .setLabel(`${LABELS[m]} tracking ID`)
          .setStyle(TextInputStyle.Short)
          .setRequired(true)
          .setMaxLength(100);
        const saved = c.tags[m]?.trim();
        if (saved) input.setValue(saved.slice(0, 100));
        return new ActionRowBuilder<TextInputBuilder>().addComponents(input);
      })));
    } else if (action === 'tags' && i.isModalSubmit()) {
      this.setup.requireStep(draft, 'tags');
      let tags: Partial<Record<MarketplaceCode, string>>;
      if (c.marketplaces.length > 5) {
        tags = {};
        for (const line of i.fields.getTextInputValue('all_tags').split(/\r?\n/).filter(v => v.trim())) {
          const match = /^([A-Z]{2})\s*=\s*(\S+)\s*$/.exec(line.trim());
          const market = match?.[1] as MarketplaceCode;
          if (!match || !c.marketplaces.includes(market) || Object.hasOwn(tags, market)) throw new UserInputError('Use one unique COUNTRY=tracking-id line per selected store.');
          tags[market] = match[2];
        }
        if (c.marketplaces.some(m => !tags[m])) throw new UserInputError('Enter an ID for every selected store.');
      } else {
        tags = Object.fromEntries(c.marketplaces.map(m => [m, i.fields.getTextInputValue(m).trim()]));
      }
      if (Object.values(tags).some(tag => !/^[A-Za-z0-9][A-Za-z0-9-]{0,96}-\d{2}$/.test(tag ?? ''))) throw new UserInputError('Enter tracking IDs, such as example-21, not credentials. Restart /amazon setup to try again.');
      c.tags = tags;
      draft.step = 'onelink';
    } else if (['onelink_yes', 'onelink_no'].includes(action) && i.isButton()) {
      this.setup.requireStep(draft, 'onelink'); c.oneLinkDeclared = action === 'onelink_yes'; draft.step = 'channels';
    } else if (action === 'channels' && i.isStringSelectMenu()) {
      this.setup.requireStep(draft, 'channels');
      const page = await this.getChannelPage(i.guildId!, draft.data.channelPage);
      const pageIds = new Set(page.items.map(channel => channel.id));
      const merged = [...c.channels.filter(channelId => !pageIds.has(channelId)), ...i.values];
      c.channels = [...new Set(merged)];
      if (c.channels.length > 5) throw new UserInputError('Choose at most five Amazon channels.');
    } else if (action === 'channels_prev' && i.isButton()) {
      this.setup.requireStep(draft, 'channels');
      draft.data.channelPage = Math.max(0, draft.data.channelPage - 1);
    } else if (action === 'channels_next' && i.isButton()) {
      this.setup.requireStep(draft, 'channels');
      draft.data.channelPage += 1;
    } else if (action === 'channels_continue' && i.isButton()) {
      this.setup.requireStep(draft, 'channels');
      if (!c.channels.length) throw new UserInputError('Choose at least one Amazon channel.');
      draft.step = 'behavior';
    } else if (action === 'current_channel' && i.isButton()) {
      this.setup.requireStep(draft, 'channels');
      if (!i.channelId) throw new UserInputError('Run /amazon setup inside the text channel you want to use, or choose a channel from the list.');
      await this.targetChannel(i.guildId!, i.channelId, i.user.id);
      c.channels = [...new Set([...c.channels, i.channelId])];
      if (c.channels.length > 5) throw new UserInputError('Choose at most five Amazon channels.');
    } else if (action === 'behavior' && i.isStringSelectMenu()) {
      this.setup.requireStep(draft, 'behavior');
      if (!['OFF', 'REPLY', 'BUTTON'].includes(i.values[0])) throw new UserInputError('Choose a valid link behavior.');
      c.linkMode = i.values[0] as LinkMode; validateSetup(c); draft.step = 'review';
    } else if (action === 'save' && i.isButton()) {
      this.setup.requireStep(draft, 'review'); draft.step = 'saving'; await i.deferUpdate();
      try {
        for (const channel of c.channels) await this.targetChannel(i.guildId!, channel, i.user.id);
        this.repo.saveSetup(i.guildId!, c, draft.data.revision);
        await this.show(i,
          '✅ **Setup saved**\n\n**What to do next**\n1. Go to a channel where you want to publish and open /amazon queue manage.\n2. Press **📢 Channels** and then **➕ Add this channel**. Repeat this in every channel you need.\n3. Create a category with **📁 New Category** and choose its channel and interval.\n4. Add posts with **➕ Add Post** or /amazon queue import, then press **▶ Start**.\n\n/amazon post publishes a single product right away. /amazon settings shows your current configuration.',
          this.queues ? [buttons(button('amazon:queue:dashboard:back', 'Open Queue Manager', ButtonStyle.Primary))] : []);
      } finally { this.setup.remove(id); }
      return;
    } else throw new UserInputError('This control is no longer current. Start /amazon setup again.');
    await this.setupView(i, id, draft);
  }
  private productModal(id: string) {
    return new ModalBuilder().setCustomId(`amazon:product:${id}:details`).setTitle('Create a product recommendation').addComponents(...[
      ['url', 'Full Amazon product URL', true, TextInputStyle.Short, 1500],
      ['title', 'Your own title (no live price)', false, TextInputStyle.Short, 120],
      ['note', 'Your own recommendation / disclosure', false, TextInputStyle.Paragraph, 350],
    ].map(([key, label, required, style, max]) => new ActionRowBuilder<TextInputBuilder>().addComponents(new TextInputBuilder().setCustomId(key as string).setLabel(label as string).setRequired(required as boolean).setStyle(style as TextInputStyle).setMaxLength(max as number))));
  }
  private productPayload(guildId: string, data: ProductData) {
    const product = this.links.generate(guildId, data.url);
    const embed = new EmbedBuilder().setTitle(escapeMarkdown(data.title || `Amazon product ${product.asin}`)).setURL(product.url)
      .setDescription(escapeMarkdown(data.note || 'Open Amazon for current product details.'))
      .setFooter({ text: `${marketplaceLabel(product.marketplace)} · ASIN ${product.asin} · Community-written, not API-verified` });
    const extra = this.repo.getGuild(guildId).disclosure;
    const content = product.affiliate ? `${DISCLOSURE}${extra ? '\n' + escapeMarkdown(extra.slice(0, 400)) : ''}` : 'Product recommendation · No affiliate tag added by this bot.';
    return { product, payload: { content, embeds: [embed], components: [buttons(link(product.url, 'View on Amazon'))], allowedMentions: NO_MENTIONS } };
  }
  private async productAction(i: MessageComponentInteraction | ModalSubmitInteraction, id: string, action: string) {
    const draft = this.products.get(id, i.guildId!, i.user.id);
    if (draft.step === 'posting') throw new UserInputError('This post is already being sent. Check the selected channel before retrying.');
    if (action === 'cancel') { this.products.remove(id); return this.show(i, 'Cancelled. No product was posted.'); }
    if (action === 'details' && i.isModalSubmit()) {
      this.products.requireStep(draft, 'details');
      draft.data.url = i.fields.getTextInputValue('url').trim(); draft.data.title = i.fields.getTextInputValue('title').trim(); draft.data.note = i.fields.getTextInputValue('note').trim();
      this.links.generate(i.guildId!, draft.data.url);
      draft.step = 'channel';
      return this.show(i, '**Choose a configured product channel**\nYour post will be previewed before anything is published.', [new ActionRowBuilder<ChannelSelectMenuBuilder>().addComponents(new ChannelSelectMenuBuilder().setCustomId(`amazon:product:${id}:channel`).setChannelTypes(ChannelType.GuildText).setPlaceholder('Select a configured channel')), buttons(button(`amazon:product:${id}:cancel`, 'Cancel', ButtonStyle.Danger))]);
    }
    if (action === 'channel' && i.isChannelSelectMenu()) {
      this.products.requireStep(draft, 'channel');
      if (!this.repo.isLinkChannel(i.guildId!, i.values[0])) throw new UserInputError('This channel is not configured. Run /amazon setup first.');
      draft.step = 'checking'; await i.deferUpdate();
      await this.targetChannel(i.guildId!, i.values[0], i.user.id);
      draft.data.channel = i.values[0];
      const { payload } = this.productPayload(i.guildId!, draft.data);
      draft.step = 'review';
      return this.show(i, `**Preview — not published**\nTarget: <#${draft.data.channel}>\n\n${payload.content}`, [...payload.components, buttons(button(`amazon:product:${id}:post`, 'Publish product', ButtonStyle.Success), button(`amazon:product:${id}:cancel`, 'Cancel', ButtonStyle.Danger))], payload.embeds);
    }
    if (action === 'post' && i.isButton()) {
      this.products.requireStep(draft, 'review'); draft.step = 'posting'; await i.deferUpdate();
      try {
        const channel = await this.targetChannel(i.guildId!, draft.data.channel!, i.user.id);
        if (this.repo.getGuild(i.guildId!).revision !== draft.data.revision || !this.repo.isLinkChannel(i.guildId!, channel.id)) throw new UserInputError('Settings changed. Start /amazon product again to review the updated link.');
        const { product, payload } = this.productPayload(i.guildId!, draft.data);
        if (!this.deliveries.reserve(i.guildId!, `manual:${id}`, channel.id, product.canonicalUrl)) throw new UserInputError('This post already has a delivery attempt. Check the channel before retrying.');
        try {
          const message = await channel.send(payload);
          this.deliveries.sent(i.guildId!, `manual:${id}`, message.id);
        } catch {
          this.deliveries.unknown(i.guildId!, `manual:${id}`);
          throw new UserInputError('Delivery could not be confirmed. Check the target channel before trying again; the bot will not automatically resend.');
        }
        await this.show(i, `Product published in <#${channel.id}>.`);
      } finally { this.products.remove(id); }
      return;
    }
    throw new UserInputError('This control is no longer current. Run /amazon product again.');
  }

  /** Operator declared OneLink for this marketplace, so visitors are sent to their local Amazon store. */
  private localStore(guildId: string, result: { marketplace: string; affiliate: boolean }): boolean {
    return result.affiliate && this.repo.listMarketplaces(guildId).some(m => m.marketplace === result.marketplace && !!m.enabled && !!m.onelink_enabled);
  }

  private requireQueue(): AmazonPostQueueRepository {
    if (!this.queues) throw new UserInputError('Amazon queue is not available in this runtime.');
    return this.queues;
  }

  private requireQueueScheduler(): AmazonQueueScheduler {
    if (!this.queueScheduler) throw new UserInputError('Amazon queue scheduler is not available in this runtime.');
    return this.queueScheduler;
  }

  private async queueCommand(i: ChatInputCommandInteraction, sub: string) {
    const guildId = i.guildId!;
    const queues = this.requireQueue();

    if (sub === 'manage') return this.queueDashboard(i);

    if (sub === 'import') {
      const attachment = i.options.getAttachment('file', true);
      if (attachment.size > 256_000) throw new UserInputError('Queue JSON must be 256 KB or smaller.');
      if (!attachment.name.toLowerCase().endsWith('.json')) throw new UserInputError('Upload a .json file.');
      const response = await fetch(attachment.url);
      if (!response.ok) throw new UserInputError('The JSON file could not be downloaded from Discord. Try uploading it again.');
      const raw = await response.text();
      const doc = parseQueueImportJson(raw);

      for (const [index, post] of doc.posts.entries()) {
        try {
          this.links.generate(guildId, post.url);
          this.affiliateMarkdown.validate(post.markdown);
        } catch (error) {
          if (error instanceof UserInputError) throw new UserInputError(`Post #${index + 1}: ${error.message}`);
          throw error;
        }
      }

      const standard = queues.getOrCreate(guildId, i.user.id);
      const category = doc.category ? queues.findCategory(guildId, doc.category) : standard;
      this.queueImports.create(i.id, guildId, i.user.id, 'review', {
        fileName: attachment.name,
        posts: doc.posts,
        fileInterval: doc.interval_hours,
        newName: category ? undefined : doc.category,
        queueId: category?.id,
        channelId: category?.channel_id ?? null,
        intervalHours: doc.interval_hours ?? category?.interval_hours ?? 24,
      });
      return this.queueImportView(i, i.id);
    }

    if (sub === 'add') {
      const url = i.options.getString('url', true).trim();
      this.links.generate(guildId, url);
      const item = queues.add(guildId, i.user.id, {
        url,
        title: i.options.getString('title'),
        body: i.options.getString('text'),
        style: (i.options.getString('style') ?? 'AUTO') as QueueItemStyle,
      });
      const pending = queues.pending(guildId).length;
      return this.show(i, `Added queue item **#${item.id}**. Pending posts: **${pending}**.\nUse "/amazon queue start" to set 12h/24h posting, or "/amazon queue next" to post the first item now.`);
    }

    if (sub === 'start') {
      const channel = i.options.getChannel('channel', true);
      const interval = i.options.getInteger('interval', true);
      if (![12, 24].includes(interval)) throw new UserInputError('Choose a 12h or 24h interval.');
      if (!this.repo.isLinkChannel(guildId, channel.id)) throw new UserInputError('That channel is not configured for Amazon. Add it in /amazon setup first.');
      await this.targetChannel(guildId, channel.id, i.user.id);
      const queue = queues.configure(guildId, i.user.id, channel.id, interval, Date.now() + interval * 60 * 60 * 1000);
      const pending = queues.pending(guildId).length;
      return this.show(i, `**Amazon queue started**\nChannel: <#${channel.id}>\nInterval: every **${queue.interval_hours} hours**\nPending: **${pending}**\nNext automatic post: <t:${Math.floor((queue.next_run_at ?? Date.now()) / 1000)}:R>\n\nUse "/amazon queue next" if you want the first queued item posted immediately.`);
    }

    if (sub === 'edit') {
      const itemId = i.options.getInteger('id', true);
      const current = queues.getItem(guildId, itemId);
      if (current.state !== 'PENDING') throw new UserInputError('Only pending queue items can be edited.');
      const title = i.options.getString('title');
      const body = i.options.getString('text');
      const style = i.options.getString('style') as QueueItemStyle | null;
      if (title === null && body === null && style === null) {
        throw new UserInputError('Provide at least one field to change: title, text or style.');
      }
      const updated = queues.update(guildId, itemId, {
        title: title === null ? undefined : title,
        body: body === null ? undefined : body,
        style: style ?? undefined,
      });
      const inferred = inferProductTitleFromAmazonUrl(updated.url);
      const label = updated.title || inferred || `Amazon item #${updated.id}`;
      return this.show(i, `**Queue item #${updated.id} updated**\nTitle: **${escapeMarkdown(label).slice(0, 120)}**\nDescription: ${updated.body ? escapeMarkdown(updated.body).slice(0, 500) : '_Default Amazon details text_'}\nStyle: **${updated.style}**\n\nUse /amazon queue preview id:${updated.id} to review it before publication.`);
    }

    if (sub === 'preview') {
      const itemId = i.options.getInteger('id', true);
      const item = queues.getItem(guildId, itemId);
      if (item.state !== 'PENDING') throw new UserInputError('Only pending queue items can be previewed.');
      const result = this.links.generate(guildId, item.url);
      const presentation = buildQuickProductPresentation(item.url, item.title, item.body);
      const useEmbed = item.style === 'EMBED';
      const useNativePreview = item.style === 'AUTO';
      const previewBody = item.style === 'MARKDOWN' && item.body
        ? this.affiliateMarkdown.render(item.body, result.url, { localStoreHint: this.localStore(i.guildId!, result) })
        : useNativePreview
          ? buildSmartAutoCopy(escapeMarkdown(presentation.title), result.url, result.affiliate, this.localStore(i.guildId!, result), item.body ? escapeMarkdown(item.body) : null)
          : `${result.affiliate ? DISCLOSURE : 'Amazon product link · No affiliate tag added.'}${!useEmbed && presentation.title !== `Amazon product ${result.asin}` ? `\n**${escapeMarkdown(presentation.title)}**` : ''}`;
      const content = `**Queue Preview — not published**\nItem: **#${item.id}** · Style: **${item.style}**\n\n${previewBody}`;
      const embeds = useEmbed
        ? [new EmbedBuilder()
            .setTitle(escapeMarkdown(presentation.title))
            .setURL(result.url)
            .setDescription(escapeMarkdown(presentation.description))
            .setFooter({ text: `${marketplaceLabel(result.marketplace)} · ASIN ${result.asin} · No live product data fetched` })]
        : [];
      return this.show(i, content, [buttons(link(result.url, 'View on Amazon'))], embeds);
    }

    if (sub === 'status') {
      const queue = queues.get(guildId);
      const items = queues.list(guildId);
      if (!queue) return this.show(i, '**Amazon Queue**\nNo queue yet. Add products with /amazon queue add.');
      const pending = items.filter(item => item.state === 'PENDING');
      const lines = pending.slice(0, 10).map(item => {
        let label = `Amazon item #${item.id}`;
        const inferred = inferProductTitleFromAmazonUrl(item.url);
        if (item.title || inferred) label = item.title || inferred!;
        return `#${item.id} · ${escapeMarkdown(label).slice(0, 80)}`;
      });
      const next = queue.next_run_at ? `<t:${Math.floor(queue.next_run_at / 1000)}:R>` : 'Not scheduled';
      return this.show(i, `**Amazon Queue**\nStatus: **${queue.enabled ? 'Running' : 'Paused'}**\nChannel: ${queue.channel_id ? `<#${queue.channel_id}>` : 'Not configured'}\nInterval: **${queue.interval_hours}h**\nNext automatic post: ${next}\nPending: **${pending.length}**\n\n${lines.length ? lines.join('\n') : '_Queue is empty._'}${pending.length > 10 ? `\n… and ${pending.length - 10} more` : ''}`);
    }

    if (sub === 'pause') {
      queues.pause(guildId);
      return this.show(i, `Amazon queue paused. **${queues.pending(guildId).length}** posts remain pending.`);
    }

    if (sub === 'resume') {
      const current = queues.get(guildId);
      if (!current) throw new UserInputError('No Amazon queue exists yet.');
      const queue = queues.resume(guildId, Date.now() + current.interval_hours * 60 * 60 * 1000);
      return this.show(i, `Amazon queue resumed. Next automatic post: <t:${Math.floor((queue.next_run_at ?? Date.now()) / 1000)}:R>.`);
    }

    if (sub === 'remove' || sub === 'skip') {
      const itemId = i.options.getInteger('id', true);
      if (sub === 'remove') queues.remove(guildId, itemId);
      else queues.skip(guildId, itemId);
      return this.show(i, `Queue item #${itemId} ${sub === 'remove' ? 'removed' : 'skipped'}. Pending: **${queues.pending(guildId).length}**.`);
    }

    if (sub === 'next') {
      const result = await this.requireQueueScheduler().runNow(guildId);
      if (result === 'SENT') return this.show(i, 'Next Amazon queue item published.');
      if (result === 'EMPTY') return this.show(i, 'The Amazon queue has no pending item.');
      return this.show(i, 'The next queue delivery could not be confirmed. The queue was paused to prevent duplicate posting. Check the target channel and /amazon queue status.');
    }

    throw new UserInputError('Unknown Amazon queue action.');
  }

  private async queueDashboard(i: UI, queueId?: number) {
    const queues = this.requireQueue();
    const queue = queues.getOrCreate(i.guildId!, i.user.id, queueId);
    const categories = queues.listCategories(i.guildId!);
    const pending = queues.pending(i.guildId!, queue.id);
    const next = queue.enabled && queue.next_run_at ? `<t:${Math.floor(queue.next_run_at / 1000)}:R>` : 'Not scheduled';
    const step = !queue.channel_id ? 'Open **⚙️ Queue Settings** and choose a channel.'
      : !pending.length ? 'Press **➕ Add Post**, or upload a file with /amazon queue import.'
      : !queue.enabled ? `Press **▶ Start**. The first post follows after ${queue.interval_hours}h; **⏭ Post Next** publishes one now.`
      : 'Nothing to do. Posts are published automatically.';
    const select = new StringSelectMenuBuilder()
      .setCustomId('amazon:queue:category:select')
      .setPlaceholder('Choose a category')
      .addOptions(...categories.slice(0, MAX_CATEGORIES).map(row => ({
        label: row.name,
        value: String(row.id),
        description: `${row.enabled ? 'Running' : 'Paused'} · ${row.pending} pending · every ${row.interval_hours}h`,
        default: row.id === queue.id,
      })));
    return this.show(i,
      `**Amazon Queue Manager**\nCategory: **${escapeMarkdown(queue.name)}**\nStatus: **${queue.enabled ? 'Running' : 'Paused'}**\nMarketplace: **Original source link**\nChannel: ${queue.channel_id ? `<#${queue.channel_id}>` : 'Not configured'}\nInterval: **${queue.interval_hours}h**\nPending posts: **${pending.length}**\nNext automatic post: ${next}\n\n**Next step:** ${step}\n\n-# Each category has its own channel, interval and Start / Pause. The buttons apply to the selected category.`,
      [
        new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select),
        buttons(
          button(`amazon:queue:dashboard:add:${queue.id}`, '➕ Add Post', ButtonStyle.Primary),
          button(`amazon:queue:dashboard:view:${queue.id}`, '📋 View Queue'),
          button(`amazon:queue:dashboard:toggle:${queue.id}`, queue.enabled ? '⏸ Pause' : '▶ Start'),
        ),
        buttons(
          button(`amazon:queue:dashboard:settings:${queue.id}`, '⚙️ Queue Settings'),
          button(`amazon:queue:dashboard:next:${queue.id}`, '⏭ Post Next'),
          button(`amazon:queue:channels:home:${queue.id}`, '📢 Channels'),
          button(`amazon:queue:dashboard:refresh:${queue.id}`, '🔄 Refresh'),
        ),
        buttons(
          button('amazon:queue:category:new', '📁 New Category').setDisabled(categories.length >= MAX_CATEGORIES),
          button(`amazon:queue:category:rename:${queue.id}`, '✏️ Rename Category'),
          button(`amazon:queue:category:delete:${queue.id}`, '🗑️ Delete Category', ButtonStyle.Danger).setDisabled(!!queue.is_default),
        ),
      ],
    );
  }

  private categoryNameModal(customId: string, title: string, current = '') {
    const input = new TextInputBuilder()
      .setCustomId('name').setLabel('Category name')
      .setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(MAX_CATEGORY_NAME_LENGTH)
      .setPlaceholder('Gaming');
    if (current) input.setValue(current);
    return new ModalBuilder().setCustomId(customId).setTitle(title)
      .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input));
  }

  private intervalModal(customId: string, hours: number) {
    const input = new TextInputBuilder()
      .setCustomId('hours')
      .setLabel('Interval in hours (1–168)')
      .setStyle(TextInputStyle.Short)
      .setRequired(true)
      .setMaxLength(3)
      .setValue(String(hours));
    return new ModalBuilder().setCustomId(customId).setTitle('Custom Queue Interval')
      .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input));
  }

  private readInterval(i: ModalSubmitInteraction): number {
    const hours = Number(i.fields.getTextInputValue('hours').trim());
    if (!Number.isInteger(hours) || hours < 1 || hours > 168) throw new UserInputError('Enter a whole number from 1 to 168 hours.');
    return hours;
  }

  /** Select menu with the saved posting channels, or no row while there are none. */
  private async queueChannelRow(guildId: string, customId: string, selected: string | null): Promise<ActionRowBuilder<StringSelectMenuBuilder>[]> {
    // The current channel comes first, so it is always shown even if it was never saved.
    const ids = [...new Set([...(selected ? [selected] : []), ...this.repo.listPostChannels(guildId).map(row => row.channel_id)])];
    if (!ids.length) return [];
    return [new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
      new StringSelectMenuBuilder().setCustomId(customId).setPlaceholder('Choose posting channel')
        .addOptions(...await this.channelOptions(guildId, ids.slice(0, 25), selected))
    )];
  }

  private async channelOptions(guildId: string, ids: string[], selected: string | null = null) {
    const guild = await this.client.guilds.fetch(guildId);
    return Promise.all(ids.map(async id => {
      const channel = await guild.channels.fetch(id).catch(() => null);
      return { label: channel?.name ? `# ${channel.name}`.slice(0, 100) : `Unavailable channel ${id}`, value: id, default: id === selected };
    }));
  }

  /** Checks permissions first, so only channels the bot can really post in are saved. */
  private async addPostChannel(i: UI, channelId: string | null): Promise<string> {
    if (!channelId) throw new UserInputError('Open this inside the text channel you want to add.');
    await this.targetChannel(i.guildId!, channelId, i.user.id);
    this.repo.addPostChannel(i.guildId!, channelId);
    return channelId;
  }

  private async postChannelsView(i: UI, queueId?: number, notice = '') {
    const queue = this.requireQueue().getOrCreate(i.guildId!, i.user.id, queueId);
    const channels = this.repo.listPostChannels(i.guildId!);
    const removable = channels.filter(row => row.added).map(row => row.channel_id);
    const rows: ActionRowBuilder<MessageActionRowComponentBuilder>[] = [
      buttons(
        button(`amazon:queue:channels:add:${queue.id}`, '➕ Add this channel', ButtonStyle.Primary),
        button(`amazon:queue:dashboard:settings:${queue.id}`, '⚙️ Queue Settings'),
        button(`amazon:queue:dashboard:back:${queue.id}`, 'Back'),
      ),
      new ActionRowBuilder<ChannelSelectMenuBuilder>().addComponents(
        new ChannelSelectMenuBuilder().setCustomId(`amazon:queue:channels:search:${queue.id}`).setPlaceholder('Or type a channel name to add it').setChannelTypes(ChannelType.GuildText)),
    ];
    if (removable.length) rows.push(new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
      new StringSelectMenuBuilder().setCustomId(`amazon:queue:channels:remove:${queue.id}`).setPlaceholder('Remove a channel from this list')
        .addOptions(...await this.channelOptions(i.guildId!, removable.slice(0, 25)))));
    return this.show(i,
      `${notice ? `${notice}\n\n` : ''}**Posting Channels**\nThese channels can be chosen for your categories, imports and own posts.\n\n${channels.map(row => `• <#${row.channel_id}>${row.linked ? ' · from /amazon setup' : ''}`).join('\n') || '_No channels yet._'}\n\n**How to add a channel**\n1. Go to the channel in Discord.\n2. Open /amazon queue manage there and press **📢 Channels**.\n3. Press **➕ Add this channel**.\n\nYou are now in <#${i.channelId}>. Adding a channel does not turn on replies to member links.`,
      rows,
    );
  }

  private async queueImportView(i: UI, id: string) {
    const { data } = this.queueImports.get(id, i.guildId!, i.user.id);
    const queues = this.requireQueue();
    const categories = queues.listCategories(i.guildId!);
    const target = data.queueId === undefined ? undefined : categories.find(row => row.id === data.queueId);
    if (data.queueId !== undefined && !target) throw new UserInputError('This category no longer exists. Upload the file again.');
    const pending = target?.pending ?? 0;
    const tooMany = pending + data.posts.length > MAX_PENDING_PER_CATEGORY;
    const noRoom = !target && categories.length >= MAX_CATEGORIES;
    const claims = data.posts.flatMap((post, index) => hasPriceClaim(post.markdown) ? [index + 1] : []);

    const options = categories.slice(0, data.newName ? MAX_CATEGORIES - 1 : MAX_CATEGORIES).map(row => ({
      label: row.name,
      value: String(row.id),
      description: `${row.pending} of ${MAX_PENDING_PER_CATEGORY} pending · ${row.enabled ? 'Running' : 'Paused'}`,
      default: row.id === target?.id,
    }));
    if (data.newName) options.push({ label: data.newName, value: 'new', description: 'New category · will be created with this import', default: !target });

    const notes: string[] = [];
    if (tooMany) notes.push(`⛔ **Too many posts:** this category has ${pending} pending and holds at most ${MAX_PENDING_PER_CATEGORY}. Choose another category.`);
    if (noRoom) notes.push(`⛔ This server already has ${MAX_CATEGORIES} categories. Choose an existing one.`);
    if (claims.length) notes.push(`⚠️ **Possible price or discount claims** in post ${claims.slice(0, 15).map(n => `#${n}`).join(', ')}${claims.length > 15 ? ` and ${claims.length - 15} more` : ''}. The bot cannot verify prices. Please check these texts.`);
    if (!data.channelId) notes.push('ℹ️ No channel chosen yet. Choose a saved one, press **➕ Add this channel** to use the channel you are in, or do it later in Queue Settings.');
    notes.push(target?.enabled ? '▶ This category is running. The new posts join its schedule.' : '⏸ This category is paused. Nothing is posted until you press Start.');

    const names = data.posts.slice(0, 3).map(post => `• ${escapeMarkdown(post.name || inferProductTitleFromAmazonUrl(post.url) || 'Amazon product').slice(0, 90)}`);
    if (data.posts.length > 3) names.push(`… and ${data.posts.length - 3} more`);
    const quick = [3, 6, 12, 24];
    return this.show(i,
      `**Import Preview — nothing saved yet**\nFile: **${escapeMarkdown(data.fileName).slice(0, 100)}** · **${data.posts.length} posts**\n${names.join('\n')}\n\nCategory: **${escapeMarkdown(target?.name ?? data.newName!)}**${target ? '' : ' (new)'}\nChannel: ${data.channelId ? `<#${data.channelId}>` : 'Not configured'}\nInterval: **${data.intervalHours}h**\n\n${notes.join('\n')}`,
      [
        new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
          new StringSelectMenuBuilder().setCustomId(`amazon:import:${id}:category`).setPlaceholder('Choose a category').addOptions(...options)),
        ...await this.queueChannelRow(i.guildId!, `amazon:import:${id}:channel`, data.channelId),
        buttons(
          ...quick.map(hours => button(`amazon:import:${id}:h${hours}`, `Every ${hours}h`, data.intervalHours === hours ? ButtonStyle.Primary : ButtonStyle.Secondary)),
          button(`amazon:import:${id}:custom`, 'Custom Interval', quick.includes(data.intervalHours) ? ButtonStyle.Secondary : ButtonStyle.Primary),
        ),
        buttons(
          button(`amazon:import:${id}:save`, `Import ${data.posts.length} Posts`, ButtonStyle.Success).setDisabled(tooMany || noRoom),
          button(`amazon:import:${id}:newcategory`, '📁 New Category').setDisabled(categories.length >= MAX_CATEGORIES),
          button(`amazon:import:${id}:addchannel`, '➕ Add this channel'),
          button(`amazon:import:${id}:cancel`, 'Cancel', ButtonStyle.Danger),
        ),
      ],
    );
  }

  private async queueImportAction(i: MessageComponentInteraction | ModalSubmitInteraction, id: string, action: string) {
    const { data } = this.queueImports.get(id, i.guildId!, i.user.id);
    const queues = this.requireQueue();
    const useCategory = (queueId: number) => {
      const row = queues.getOrCreate(i.guildId!, i.user.id, queueId);
      data.queueId = row.id;
      data.channelId = row.channel_id;
      data.intervalHours = data.fileInterval ?? row.interval_hours;
    };
    const useNewCategory = (name: string) => {
      data.newName = name;
      data.queueId = undefined;
      data.channelId = null;
      data.intervalHours = data.fileInterval ?? 24;
    };

    if (action === 'cancel') {
      this.queueImports.remove(id);
      return this.show(i, 'Import cancelled. Nothing was saved.', [buttons(button('amazon:queue:dashboard:back', 'Open Queue Manager', ButtonStyle.Primary))]);
    }
    if (action === 'category' && i.isStringSelectMenu()) {
      if (i.values[0] !== 'new') useCategory(Number(i.values[0]));
      else if (data.newName) useNewCategory(data.newName);
      return this.queueImportView(i, id);
    }
    if (action === 'channel' && i.isStringSelectMenu()) {
      const channelId = i.values[0];
      await this.targetChannel(i.guildId!, channelId, i.user.id);
      data.channelId = channelId;
      return this.queueImportView(i, id);
    }
    if (action === 'addchannel' && i.isButton()) {
      data.channelId = await this.addPostChannel(i, i.channelId);
      return this.queueImportView(i, id);
    }
    if (/^h(3|6|12|24)$/.test(action) && i.isButton()) {
      data.intervalHours = Number(action.slice(1));
      return this.queueImportView(i, id);
    }
    if (action === 'custom') {
      if (!i.isModalSubmit()) return i.showModal(this.intervalModal(`amazon:import:${id}:custom`, data.intervalHours));
      data.intervalHours = this.readInterval(i);
      return this.queueImportView(i, id);
    }
    if (action === 'newcategory') {
      if (!i.isModalSubmit()) return i.showModal(this.categoryNameModal(`amazon:import:${id}:newcategory`, 'New Category'));
      const name = normalizeCategoryName(i.fields.getTextInputValue('name'));
      const existing = queues.findCategory(i.guildId!, name);
      if (existing) useCategory(existing.id);
      else useNewCategory(name);
      return this.queueImportView(i, id);
    }
    if (action === 'save' && i.isButton()) {
      const queue = queues.importPosts(i.guildId!, i.user.id,
        data.queueId === undefined ? { newName: data.newName! } : { queueId: data.queueId },
        { channelId: data.channelId, intervalHours: data.intervalHours },
        data.posts.map(post => ({ url: post.url, title: post.name ?? null, body: post.markdown, style: 'MARKDOWN' as QueueItemStyle })));
      this.queueImports.remove(id);
      return this.show(i,
        `✅ **Queue import complete**\nCategory: **${escapeMarkdown(queue.name)}**\nImported: **${data.posts.length} posts**\nPending total: **${queues.pending(i.guildId!, queue.id).length}**\nInterval: **${queue.interval_hours}h**\nChannel: ${queue.channel_id ? `<#${queue.channel_id}>` : 'Not configured'}\nStatus: **${queue.enabled ? 'Running' : 'Paused'}**\n\n${queue.enabled ? 'The imported posts join the existing schedule automatically.' : 'Open the Queue Manager and press Start when you are ready.'}`,
        [buttons(button(`amazon:queue:dashboard:back:${queue.id}`, 'Open Queue Manager', ButtonStyle.Primary))]);
    }
    throw new UserInputError('This import control is no longer current. Upload the file again.');
  }

  private queuePostModal(id: string, draft?: QueueDraftData) {
    const url = new TextInputBuilder()
      .setCustomId('url').setLabel('Amazon product URL')
      .setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(1500)
      .setPlaceholder('https://www.amazon.de/.../dp/ASIN');
    if (draft?.url) url.setValue(draft.url.slice(0, 1500));

    const body = new TextInputBuilder()
      .setCustomId('body').setLabel('Post message (Markdown)')
      .setStyle(TextInputStyle.Paragraph).setRequired(true).setMaxLength(1600)
      .setPlaceholder('🖱️ **Product name**\n\nShort description.\n\n👉 {affiliate_link}');
    if (draft?.body) body.setValue(draft.body.slice(0, 1600));

    const name = new TextInputBuilder()
      .setCustomId('name').setLabel('Internal name (optional)')
      .setStyle(TextInputStyle.Short).setRequired(false).setMaxLength(80)
      .setPlaceholder('G305 mouse');
    if (draft?.name) name.setValue(draft.name.slice(0, 80));

    return new ModalBuilder()
      .setCustomId(`amazon:queuedraft:${id}:details`)
      .setTitle(draft?.itemId ? 'Edit queued Amazon post' : 'Add Amazon queue post')
      .addComponents(
        new ActionRowBuilder<TextInputBuilder>().addComponents(url),
        new ActionRowBuilder<TextInputBuilder>().addComponents(body),
        new ActionRowBuilder<TextInputBuilder>().addComponents(name),
      );
  }

  private async queueDraftPreview(i: UI, id: string) {
    const draft = this.queueDrafts.get(id, i.guildId!, i.user.id);
    const result = this.links.generate(i.guildId!, draft.data.url);
    const rendered = this.affiliateMarkdown.render(draft.data.body, result.url, { localStoreHint: this.localStore(i.guildId!, result) });
    return this.show(i,
      `**Preview — not added to queue**\n${draft.data.name ? `Internal name: **${escapeMarkdown(draft.data.name)}**\n` : ''}\n${rendered}`,
      [
        buttons(
          button(`amazon:queuedraft:${id}:save`, draft.data.itemId ? 'Save Changes' : 'Add to Queue', ButtonStyle.Success),
          button(`amazon:queuedraft:${id}:edit`, 'Edit'),
          button(`amazon:queuedraft:${id}:cancel`, 'Cancel', ButtonStyle.Danger),
        ),
      ],
    );
  }

  private async queueListView(i: UI, queueId?: number) {
    const queue = this.requireQueue().getOrCreate(i.guildId!, i.user.id, queueId);
    const pending = this.requireQueue().pending(i.guildId!, queue.id);
    const back = button(`amazon:queue:dashboard:back:${queue.id}`, 'Back');
    if (!pending.length) return this.show(i, `**Queued Posts — ${escapeMarkdown(queue.name)}**\nNo pending posts.`, [buttons(back)]);
    const select = new StringSelectMenuBuilder()
      .setCustomId('amazon:queue:item:select')
      .setPlaceholder('Choose a queued post')
      .addOptions(...pending.slice(0, 25).map(item => ({
        label: (item.title || inferProductTitleFromAmazonUrl(item.url) || `Queue item #${item.id}`).slice(0, 100),
        value: String(item.id),
        description: `#${item.id} · ${item.style}`.slice(0, 100),
      })));
    return this.show(i,
      `**Queued Posts — ${escapeMarkdown(queue.name)}**\nPending: **${pending.length}**\nSelect a post to preview, edit or remove it.`,
      [
        new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select),
        buttons(back),
      ],
    );
  }

  private async queueItemView(i: UI, itemId: number) {
    const item = this.requireQueue().getItem(i.guildId!, itemId);
    if (item.state !== 'PENDING') throw new UserInputError('This queue item is no longer pending.');
    const result = this.links.generate(i.guildId!, item.url);
    const body = item.style === 'MARKDOWN' && item.body
      ? this.affiliateMarkdown.render(item.body, result.url, { localStoreHint: this.localStore(i.guildId!, result) })
      : buildSmartAutoCopy(escapeMarkdown(item.title || inferProductTitleFromAmazonUrl(item.url) || `Amazon product ${result.asin}`), result.url, result.affiliate, this.localStore(i.guildId!, result), item.body ? escapeMarkdown(item.body) : null);
    return this.show(i,
      `**Queue Item #${item.id}**\nStyle: **${item.style}**\n\n${body}`,
      [
        buttons(
          button(`amazon:queue:${item.id}:edit`, 'Edit', ButtonStyle.Primary),
          button(`amazon:queue:${item.id}:remove`, 'Remove', ButtonStyle.Danger),
          button(`amazon:queue:${item.id}:skip`, 'Skip'),
        ),
        buttons(button(`amazon:queue:dashboard:view:${item.queue_id}`, 'Back to Queue')),
      ],
    );
  }

  private async queueSettingsView(i: UI, queueId?: number) {
    const queue = this.requireQueue().getOrCreate(i.guildId!, i.user.id, queueId);
    const rows: ActionRowBuilder<MessageActionRowComponentBuilder>[] = await this.queueChannelRow(i.guildId!, `amazon:queue:settings:channel:${queue.id}`, queue.channel_id);
    rows.push(buttons(
      button(`amazon:queue:settings:3:${queue.id}`, 'Every 3h', queue.interval_hours === 3 ? ButtonStyle.Primary : ButtonStyle.Secondary),
      button(`amazon:queue:settings:6:${queue.id}`, 'Every 6h', queue.interval_hours === 6 ? ButtonStyle.Primary : ButtonStyle.Secondary),
      button(`amazon:queue:settings:12:${queue.id}`, 'Every 12h', queue.interval_hours === 12 ? ButtonStyle.Primary : ButtonStyle.Secondary),
      button(`amazon:queue:settings:24:${queue.id}`, 'Every 24h', queue.interval_hours === 24 ? ButtonStyle.Primary : ButtonStyle.Secondary),
    ));
    rows.push(buttons(
      button(`amazon:queue:settings:custom:${queue.id}`, 'Custom Interval', ButtonStyle.Primary),
      button(`amazon:queue:settings:current:${queue.id}`, '➕ Add this channel'),
      button(`amazon:queue:channels:home:${queue.id}`, '📢 Manage Channels'),
      button(`amazon:queue:dashboard:back:${queue.id}`, 'Back'),
    ));
    return this.show(i,
      `**Queue Settings — ${escapeMarkdown(queue.name)}**\nChannel: ${queue.channel_id ? `<#${queue.channel_id}>` : 'Not configured'}\nInterval: **${queue.interval_hours}h**\n\n**Channel:** choose a saved channel from the menu. If it is missing, open /amazon queue manage inside that channel and press **➕ Add this channel** here. It is saved and used for this category.\n**Interval:** time between two posts, any whole number from **1–168 hours**.`,
      rows,
    );
  }

  private async queueAction(i: MessageComponentInteraction | ModalSubmitInteraction, id: string, action: string, scope?: string) {
    const queues = this.requireQueue();
    // Controls from before v0.5 carry no category and mean the default one.
    const queueId = scope === undefined ? undefined : Number(scope);

    if (id === 'category') return this.queueCategoryAction(i, action, queueId);
    if (id === 'channels') {
      if (action === 'home') return this.postChannelsView(i, queueId);
      if (action === 'add' && i.isButton()) return this.postChannelsView(i, queueId, `✅ <#${await this.addPostChannel(i, i.channelId)}> is saved.`);
      if (action === 'search' && i.isChannelSelectMenu()) return this.postChannelsView(i, queueId, `✅ <#${await this.addPostChannel(i, i.values[0])}> is saved.`);
      if (action === 'remove' && i.isStringSelectMenu()) {
        this.repo.removePostChannel(i.guildId!, i.values[0]);
        return this.postChannelsView(i, queueId, `<#${i.values[0]}> was removed from the list.`);
      }
    }

    if (id === 'dashboard') {
      if (action === 'add' && i.isButton()) {
        const draftId = i.id;
        const draft = this.queueDrafts.create(draftId, i.guildId!, i.user.id, 'details', { url: '', name: '', body: '', queueId: queues.getOrCreate(i.guildId!, i.user.id, queueId).id });
        return i.showModal(this.queuePostModal(draftId, draft.data));
      }
      if (action === 'view') return this.queueListView(i, queueId);
      if (action === 'settings') return this.queueSettingsView(i, queueId);
      if (action === 'refresh' || action === 'back') return this.queueDashboard(i, queueId);
      if (action === 'next') {
        const result = await this.requireQueueScheduler().runNow(i.guildId!, queueId);
        if (result === 'SENT') return this.queueDashboard(i, queueId);
        if (result === 'EMPTY') throw new UserInputError('Nothing to post. Check that this category has pending posts and a channel.');
        throw new UserInputError('Delivery could not be confirmed. The queue was paused to prevent duplicates.');
      }
      if (action === 'toggle') {
        const queue = queues.getOrCreate(i.guildId!, i.user.id, queueId);
        if (queue.enabled) queues.pause(i.guildId!, queue.id);
        else {
          if (!queue.channel_id) return this.queueSettingsView(i, queue.id);
          queues.resume(i.guildId!, Date.now() + queue.interval_hours * 60 * 60 * 1000, queue.id);
        }
        return this.queueDashboard(i, queue.id);
      }
    }

    if (id === 'item' && action === 'select' && i.isStringSelectMenu()) {
      return this.queueItemView(i, Number(i.values[0]));
    }

    if (id === 'settings') {
      const current = queues.getOrCreate(i.guildId!, i.user.id, queueId);
      if (action === 'channel' && i.isStringSelectMenu()) {
        const channelId = i.values[0];
        await this.targetChannel(i.guildId!, channelId, i.user.id);
        queues.updateSettings(i.guildId!, i.user.id, channelId, current.interval_hours, current.id);
        return this.queueSettingsView(i, current.id);
      }
      if (['3','6','12','24'].includes(action) && i.isButton()) {
        const hours = Number(action);
        const updated = queues.updateSettings(i.guildId!, i.user.id, current.channel_id, hours, current.id);
        if (updated.enabled) queues.scheduleNext(updated.id, Date.now() + hours * 60 * 60 * 1000, true);
        return this.queueSettingsView(i, current.id);
      }
      if (action === 'custom' && i.isButton()) return i.showModal(this.intervalModal(`amazon:queue:settings:custom:${current.id}`, current.interval_hours));
      if (action === 'custom' && i.isModalSubmit()) {
        const hours = this.readInterval(i);
        const updated = queues.updateSettings(i.guildId!, i.user.id, current.channel_id, hours, current.id);
        if (updated.enabled) queues.scheduleNext(updated.id, Date.now() + hours * 60 * 60 * 1000, true);
        return this.queueSettingsView(i, current.id);
      }
      if (action === 'current' && i.isButton()) {
        const channelId = await this.addPostChannel(i, i.channelId);
        queues.updateSettings(i.guildId!, i.user.id, channelId, current.interval_hours, current.id);
        return this.queueSettingsView(i, current.id);
      }
    }

    const itemId = Number(id);
    if (Number.isSafeInteger(itemId) && itemId > 0) {
      if (action === 'edit' && i.isButton()) {
        const item = queues.getItem(i.guildId!, itemId);
        const draftId = i.id;
        const draft = this.queueDrafts.create(draftId, i.guildId!, i.user.id, 'details', {
          url: item.url,
          name: item.title ?? '',
          body: item.style === 'MARKDOWN' && item.body ? item.body : `**${item.title || inferProductTitleFromAmazonUrl(item.url) || 'Amazon product'}**\n\n{affiliate_link}`,
          itemId: item.id,
          queueId: item.queue_id,
        });
        return i.showModal(this.queuePostModal(draftId, draft.data));
      }
      if (action === 'remove' && i.isButton()) {
        const item = queues.getItem(i.guildId!, itemId);
        queues.remove(i.guildId!, itemId);
        return this.queueListView(i, item.queue_id);
      }
      if (action === 'skip' && i.isButton()) {
        const item = queues.getItem(i.guildId!, itemId);
        queues.skip(i.guildId!, itemId);
        return this.queueListView(i, item.queue_id);
      }
    }

    throw new UserInputError('This queue control is no longer current. Open /amazon queue manage again.');
  }

  private async queueCategoryAction(i: MessageComponentInteraction | ModalSubmitInteraction, action: string, queueId?: number) {
    const queues = this.requireQueue();
    if (action === 'select' && i.isStringSelectMenu()) return this.queueDashboard(i, Number(i.values[0]));
    if (action === 'new') {
      if (!i.isModalSubmit()) return i.showModal(this.categoryNameModal('amazon:queue:category:new', 'New Category'));
      const created = queues.createCategory(i.guildId!, i.user.id, i.fields.getTextInputValue('name'));
      // Straight to the settings: a new category still needs its channel and interval.
      return this.queueSettingsView(i, created.id);
    }
    const queue = queues.getOrCreate(i.guildId!, i.user.id, queueId);
    if (action === 'rename') {
      if (!i.isModalSubmit()) return i.showModal(this.categoryNameModal(`amazon:queue:category:rename:${queue.id}`, 'Rename Category', queue.name));
      queues.renameCategory(i.guildId!, queue.id, i.fields.getTextInputValue('name'));
      return this.queueDashboard(i, queue.id);
    }
    if (action === 'delete' && i.isButton()) {
      const pending = queues.pending(i.guildId!, queue.id).length;
      return this.show(i,
        `**Delete category ${escapeMarkdown(queue.name)}?**\nIts **${pending} pending posts** are deleted too. This cannot be undone. Messages already published in Discord stay.`,
        [buttons(
          button(`amazon:queue:category:confirmdelete:${queue.id}`, 'Delete Category', ButtonStyle.Danger),
          button(`amazon:queue:dashboard:back:${queue.id}`, 'Keep Category'),
        )]);
    }
    if (action === 'confirmdelete' && i.isButton()) {
      queues.deleteCategory(i.guildId!, queue.id);
      return this.queueDashboard(i);
    }
    throw new UserInputError('This queue control is no longer current. Open /amazon queue manage again.');
  }

  private async queueDraftAction(i: MessageComponentInteraction | ModalSubmitInteraction, id: string, action: string) {
    const draft = this.queueDrafts.get(id, i.guildId!, i.user.id);
    if (action === 'cancel') {
      this.queueDrafts.remove(id);
      return this.queueDashboard(i, draft.data.queueId);
    }
    if (action === 'edit' && i.isButton()) {
      return i.showModal(this.queuePostModal(id, draft.data));
    }
    if (action === 'details' && i.isModalSubmit()) {
      draft.data.url = i.fields.getTextInputValue('url').trim();
      draft.data.body = i.fields.getTextInputValue('body').trim();
      draft.data.name = i.fields.getTextInputValue('name').trim();
      this.links.generate(i.guildId!, draft.data.url);
      this.affiliateMarkdown.validate(draft.data.body);
      draft.step = 'review';
      return this.queueDraftPreview(i, id);
    }
    if (action === 'save' && i.isButton()) {
      if (draft.step !== 'review') throw new UserInputError('Preview the post before saving it.');
      const queues = this.requireQueue();
      let item;
      if (draft.data.itemId) {
        item = queues.update(i.guildId!, draft.data.itemId, {
          url: draft.data.url,
          title: draft.data.name || null,
          body: draft.data.body,
          style: 'MARKDOWN',
        });
      } else {
        item = queues.add(i.guildId!, i.user.id, {
          url: draft.data.url,
          title: draft.data.name || null,
          body: draft.data.body,
          style: 'MARKDOWN',
        }, draft.data.queueId);
      }
      this.queueDrafts.remove(id);
      return this.show(i,
        `✅ **${draft.data.itemId ? 'Changes saved' : 'Added to queue'}**\nItem: **#${item.id}**\nPending posts: **${queues.pending(i.guildId!, item.queue_id).length}**`,
        [buttons(button(`amazon:queue:dashboard:back:${item.queue_id}`, 'Back to Queue Manager', ButtonStyle.Primary))]
      );
    }
    throw new UserInputError('This queue draft is no longer current.');
  }

  private requireTemplates(): AmazonProgramTemplateRepository {
    if (!this.templates) throw new UserInputError('Program templates are not available in this runtime.');
    return this.templates;
  }

  private async programsHome(i: UI) {
    const rows = new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
      new StringSelectMenuBuilder()
        .setCustomId('amazon:programs:catalog:select')
        .setPlaceholder('Choose an Amazon program')
        .addOptions(...listAmazonPrograms().map(program => ({
          label: program.title,
          value: program.key,
          description: 'Amazon.de affiliate program',
        })))
    );
    const templates = this.templates?.activeCount(i.guildId!) ?? 0;
    return this.show(i,
      `**Amazon Programs**\nChoose a saved Amazon promotion. Program links use your current Amazon.de tracking ID. No Creators API is required.\n\nTemplates: ${templates} active\nOneLink is optional and separate from program-link generation.`,
      [rows, buttons(link(ONE_LINK, 'Optional OneLink guide'))],
    );
  }

  private async programView(i: UI, key: AmazonProgramKey) {
    const program = getAmazonProgram(key);
    let status = '⚠ Missing Affiliate setup';
    try { this.programLinks.generate(i.guildId!, key); status = '✅ Ready'; } catch { /* display status only */ }
    return this.show(i,
      `**${program.title}**\nMarketplace: Amazon.de\nTracking ID: ${status}\nAffiliate link: ${status}\n\nPayouts and eligibility are controlled by Amazon and are intentionally not stored as fixed bot data.`,
      [
        buttons(
          button(`amazon:programs:${key}:create`, 'Create Post', ButtonStyle.Primary),
          button(`amazon:programs:${key}:link`, 'Show Affiliate Link'),
          link(program.officialInfoUrl, 'Official Amazon Info'),
        ),
        buttons(
          button(`amazon:programs:${key}:templates`, 'Templates'),
          button('amazon:programs:catalog:home', 'Back'),
        ),
      ],
    );
  }

  private async programsAction(i: MessageComponentInteraction | ModalSubmitInteraction, id: string, action: string) {
    if (id === 'catalog' && action === 'home') return this.programsHome(i);
    if (id === 'catalog' && action === 'select' && i.isStringSelectMenu()) {
      return this.programView(i, i.values[0] as AmazonProgramKey);
    }
    if (id === 'templates' && action === 'select' && i.isStringSelectMenu()) {
      const row = this.requireTemplates().get(i.guildId!, Number(i.values[0]));
      return this.templateView(i, row);
    }
    if (!Object.hasOwn(Object.fromEntries(listAmazonPrograms().map(p => [p.key, true])), id)) throw new UserInputError('Unknown Amazon program.');
    const key = id as AmazonProgramKey;
    if (action === 'link') {
      const result = this.programLinks.generate(i.guildId!, key);
      return this.show(i,
        `**${result.programName} Affiliate Link — only visible to you**\n<${result.affiliateUrl}>\n\nThis uses the current saved Amazon.de tracking ID. OneLink is not required.`,
        [buttons(link(result.affiliateUrl, 'Open Amazon'), link(result.officialInfoUrl, 'Official Amazon Info'), button(`amazon:programs:${key}:back`, 'Back'))],
      );
    }
    if (action === 'back') return this.programView(i, key);
    if (action === 'create' && i.isButton()) {
      const draftId = i.id;
      this.programPosts.create(draftId, i.guildId!, i.user.id, 'details', {
        programKey: key, body: '', templateName: '', revision: this.repo.getGuild(i.guildId!).revision, channelPage: 0,
      });
      return i.showModal(this.programPostModal(draftId, key));
    }
    if (action === 'templates') return this.programTemplatesView(i);
    throw new UserInputError('This program control is no longer current.');
  }

  private programPostModal(id: string, key: AmazonProgramKey, body = '', name = '') {
    const program = getAmazonProgram(key);
    const bodyInput = new TextInputBuilder()
      .setCustomId('body').setLabel('Post text · {affiliate_link} / {program_name}')
      .setStyle(TextInputStyle.Paragraph).setRequired(true).setMaxLength(1500)
      .setPlaceholder('**{program_name}**\n\n👉 {affiliate_link}\n\n#Anzeige');
    if (body) bodyInput.setValue(body.slice(0, 1500));
    const nameInput = new TextInputBuilder()
      .setCustomId('name').setLabel('Template name (optional)')
      .setStyle(TextInputStyle.Short).setRequired(false).setMaxLength(80);
    if (name) nameInput.setValue(name.slice(0, 80));
    return new ModalBuilder().setCustomId(`amazon:programpost:${id}:details`).setTitle(program.title)
      .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(bodyInput), new ActionRowBuilder<TextInputBuilder>().addComponents(nameInput));
  }

  private async programChannelView(i: UI, id: string) {
    const draft = this.programPosts.get(id, i.guildId!, i.user.id);
    const configured = this.repo.listPostChannels(i.guildId!).map(row => row.channel_id);
    const page = await this.getChannelPage(i.guildId!, draft.data.channelPage, configured);
    draft.data.channelPage = page.page;
    const rows: ActionRowBuilder<MessageActionRowComponentBuilder>[] = [];
    const select = this.channelSelectRow(`amazon:programpost:${id}:channel`, page, draft.data.channel ? [draft.data.channel] : []);
    if (select) rows.push(select);
    const nav: ButtonBuilder[] = [];
    if (page.page > 0) nav.push(button(`amazon:programpost:${id}:channel_prev`, 'Previous'));
    if (page.page + 1 < page.totalPages) nav.push(button(`amazon:programpost:${id}:channel_next`, 'Next'));
    nav.push(button(`amazon:programpost:${id}:current_channel`, 'Use this channel', ButtonStyle.Primary));
    nav.push(button(`amazon:programpost:${id}:edit`, 'Edit Post'));
    nav.push(button(`amazon:programpost:${id}:cancel`, 'Cancel', ButtonStyle.Danger));
    rows.push(buttons(...nav));
    return this.show(i,
      `**Choose a channel for this post**\nYou see your saved posting channels. To add one, open /amazon queue manage in that channel and press **📢 Channels**.\n\nPage: **${page.page + 1} / ${page.totalPages}**`,
      rows,
    );
  }

  private renderProgramDraft(guildId: string, data: ProgramPostData) {
    const linkResult = this.programLinks.generate(guildId, data.programKey);
    return {
      linkResult,
      content: this.programRenderer.render(data.body, { affiliateLink: linkResult.affiliateUrl, programName: linkResult.programName }),
    };
  }

  private async programPreview(i: UI, id: string, prefix = '') {
    const draft = this.programPosts.get(id, i.guildId!, i.user.id);
    if (this.repo.getGuild(i.guildId!).revision !== draft.data.revision) {
      throw new UserInputError('Settings changed. Start the program post again so the current tracking ID and channel can be reviewed.');
    }
    const rendered = this.renderProgramDraft(i.guildId!, draft.data);
    const rows = [
      buttons(
        button(`amazon:programpost:${id}:publish`, 'Publish', ButtonStyle.Success),
        button(`amazon:programpost:${id}:save`, 'Save Template'),
        button(`amazon:programpost:${id}:edit`, 'Edit Post'),
      ),
      buttons(button(`amazon:programpost:${id}:back`, 'Back'), button(`amazon:programpost:${id}:cancel`, 'Cancel', ButtonStyle.Danger)),
    ];
    return this.show(i, `${prefix}**Preview — not published**\nProgram: ${rendered.linkResult.programName}\nTarget: <#${draft.data.channel}>\n\n${rendered.content}`, rows);
  }

  private async programPostAction(i: MessageComponentInteraction | ModalSubmitInteraction, id: string, action: string) {
    const draft = this.programPosts.get(id, i.guildId!, i.user.id);
    if (draft.step === 'posting') throw new UserInputError('This post is already being sent. Check the selected channel before retrying.');
    if (action === 'cancel') { this.programPosts.remove(id); return this.show(i, 'Cancelled. No program post was published.'); }
    if (action === 'details' && i.isModalSubmit()) {
      draft.data.body = i.fields.getTextInputValue('body').trim();
      draft.data.templateName = i.fields.getTextInputValue('name').trim();
      this.programRenderer.validate(draft.data.body);
      draft.step = 'channel';
      return this.programChannelView(i, id);
    }
    if (action === 'edit' && i.isButton()) return i.showModal(this.programPostModal(id, draft.data.programKey, draft.data.body, draft.data.templateName));
    if (action === 'back' && i.isButton()) { draft.step = 'channel'; return this.programChannelView(i, id); }
    if (action === 'channel' && i.isStringSelectMenu()) {
      if (!i.values[0] || !this.repo.isPostChannel(i.guildId!, i.values[0])) throw new UserInputError(NOT_A_POST_CHANNEL);
      await i.deferUpdate();
      await this.targetChannel(i.guildId!, i.values[0], i.user.id);
      draft.data.channel = i.values[0];
      draft.step = 'review';
      return this.programPreview(i, id);
    }
    if (action === 'channel_prev' && i.isButton()) {
      draft.data.channelPage = Math.max(0, draft.data.channelPage - 1);
      return this.programChannelView(i, id);
    }
    if (action === 'channel_next' && i.isButton()) {
      draft.data.channelPage += 1;
      return this.programChannelView(i, id);
    }
    if (action === 'current_channel' && i.isButton()) {
      if (!i.channelId) throw new UserInputError('Start the program flow inside the text channel you want to use, or choose a channel from the picker.');
      if (!this.repo.isPostChannel(i.guildId!, i.channelId)) throw new UserInputError(NOT_A_POST_CHANNEL);
      await i.deferUpdate();
      await this.targetChannel(i.guildId!, i.channelId, i.user.id);
      draft.data.channel = i.channelId;
      draft.step = 'review';
      return this.programPreview(i, id);
    }
    if (action === 'save' && i.isButton()) {
      if (draft.step !== 'review') throw new UserInputError('Review the post before saving a template.');
      const repo = this.requireTemplates();
      const name = draft.data.templateName || `${getAmazonProgram(draft.data.programKey).title} template`;
      if (draft.data.templateId) repo.update(i.guildId!, draft.data.templateId, { name, body: draft.data.body, channelId: draft.data.channel });
      else {
        const saved = repo.create(i.guildId!, { name, programKey: draft.data.programKey, channelId: draft.data.channel, body: draft.data.body, createdBy: i.user.id });
        draft.data.templateId = saved.id;
      }
      return this.programPreview(i, id, '✅ Template saved.\n\n');
    }
    if (action === 'publish' && i.isButton()) {
      if (draft.step !== 'review') throw new UserInputError('Review the post before publishing.');
      draft.step = 'posting';
      await i.deferUpdate();
      try {
        const channel = await this.targetChannel(i.guildId!, draft.data.channel!, i.user.id);
        if (this.repo.getGuild(i.guildId!).revision !== draft.data.revision || !this.repo.isPostChannel(i.guildId!, channel.id)) {
          throw new UserInputError('Settings changed. Start the program post again so the link and channel can be reviewed.');
        }
        const rendered = this.renderProgramDraft(i.guildId!, draft.data);
        const eventId = `program:${id}`;
        if (!this.deliveries.reserve(i.guildId!, eventId, channel.id, `program:${draft.data.programKey}`)) {
          throw new UserInputError('This program post already has a delivery attempt. Check the channel before retrying.');
        }
        try {
          const message = await channel.send({ content: rendered.content, allowedMentions: NO_MENTIONS });
          this.deliveries.sent(i.guildId!, eventId, message.id);
        } catch {
          this.deliveries.unknown(i.guildId!, eventId);
          throw new UserInputError('Delivery could not be confirmed. Check the target channel; the bot will not automatically resend.');
        }
        await this.show(i, `${rendered.linkResult.programName} published in <#${channel.id}>.`);
      } finally { this.programPosts.remove(id); }
      return;
    }
    throw new UserInputError('This program post control is no longer current.');
  }

  private async programTemplatesView(i: UI) {
    const rows = this.requireTemplates().list(i.guildId!);
    if (!rows.length) return this.show(i, '**Amazon Program Templates**\nNo templates saved yet.', [buttons(button('amazon:programs:catalog:home', 'Back'))]);
    const select = new StringSelectMenuBuilder().setCustomId('amazon:programs:templates:select').setPlaceholder('Choose template')
      .addOptions(...rows.slice(0, 25).map(row => ({ label: row.name.slice(0, 100), value: String(row.id), description: `${getAmazonProgram(row.program_key as AmazonProgramKey).title} · ${row.enabled ? 'Enabled' : 'Disabled'}` })));
    return this.show(i, `**Amazon Program Templates**\n${rows.length} saved. Select one to use or manage it.`, [
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select),
      buttons(button('amazon:programs:catalog:home', 'Back')),
    ]);
  }

  private async templateView(i: UI, row: AmazonProgramTemplateRow) {
    const program = getAmazonProgram(row.program_key as AmazonProgramKey);
    return this.show(i,
      `**${row.name}**\nProgram: ${program.title}\nChannel: ${row.channel_id ? `<#${row.channel_id}>` : 'Choose when used'}\nStatus: ${row.enabled ? 'Enabled' : 'Disabled'}\n\nStored templates keep placeholders, not generated affiliate URLs.`,
      [
        buttons(
          button(`amazon:template:${row.id}:use`, 'Use', ButtonStyle.Primary),
          button(`amazon:template:${row.id}:edit`, 'Edit'),
          button(`amazon:template:${row.id}:toggle`, row.enabled ? 'Disable' : 'Enable'),
        ),
        buttons(button(`amazon:template:${row.id}:delete`, 'Delete', ButtonStyle.Danger), button('amazon:programs:catalog:home', 'Back')),
      ],
    );
  }

  private async templateAction(i: MessageComponentInteraction | ModalSubmitInteraction, id: string, action: string) {
    const repo = this.requireTemplates();
    const templateId = Number(id);
    if (!Number.isSafeInteger(templateId) || templateId <= 0) throw new UserInputError('Invalid template.');
    const row = repo.get(i.guildId!, templateId);
    if (action === 'use') {
      if (!row.enabled) throw new UserInputError('Enable this template before using it.');
      const draftId = i.id;
      const draft = this.programPosts.create(draftId, i.guildId!, i.user.id, 'channel', {
        programKey: row.program_key as AmazonProgramKey, body: row.body, templateName: row.name,
        channel: row.channel_id ?? undefined, revision: this.repo.getGuild(i.guildId!).revision, templateId: row.id, channelPage: 0,
      });
      if (draft.data.channel && this.repo.isPostChannel(i.guildId!, draft.data.channel)) {
        await this.targetChannel(i.guildId!, draft.data.channel, i.user.id);
        draft.step = 'review';
        return this.programPreview(i, draftId);
      }
      return this.programChannelView(i, draftId);
    }
    if (action === 'edit' && i.isButton()) {
      const body = new TextInputBuilder().setCustomId('body').setLabel('Template text').setStyle(TextInputStyle.Paragraph).setRequired(true).setMaxLength(1500).setValue(row.body.slice(0,1500));
      const name = new TextInputBuilder().setCustomId('name').setLabel('Template name').setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(80).setValue(row.name.slice(0,80));
      return i.showModal(new ModalBuilder().setCustomId(`amazon:templateedit:${row.id}:save`).setTitle('Edit program template')
        .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(body), new ActionRowBuilder<TextInputBuilder>().addComponents(name)));
    }
    if (action === 'toggle') {
      return this.templateView(i, repo.setEnabled(i.guildId!, row.id, !row.enabled));
    }
    if (action === 'delete') {
      return this.show(i, `**Delete template “${escapeMarkdown(row.name)}”?**\nThis removes the saved template only. It does not delete previously posted Discord messages.`, [
        buttons(button(`amazon:template:${row.id}:confirmdelete`, 'Delete permanently', ButtonStyle.Danger), button(`amazon:template:${row.id}:back`, 'Cancel')),
      ]);
    }
    if (action === 'confirmdelete') {
      repo.delete(i.guildId!, row.id);
      return this.show(i, 'Template deleted.', [buttons(button('amazon:programs:catalog:home', 'Back to Programs'))]);
    }
    if (action === 'back') return this.templateView(i, row);
    throw new UserInputError('This template control is no longer current.');
  }

  private async templateEditAction(i: MessageComponentInteraction | ModalSubmitInteraction, id: string, action: string) {
    if (action !== 'save' || !i.isModalSubmit()) throw new UserInputError('This template edit is no longer current.');
    const repo = this.requireTemplates();
    const templateId = Number(id);
    const body = i.fields.getTextInputValue('body').trim();
    const name = i.fields.getTextInputValue('name').trim();
    this.programRenderer.validate(body);
    const current = repo.get(i.guildId!, templateId);
    return this.templateView(i, repo.update(i.guildId!, templateId, { name, body, channelId: current.channel_id }));
  }

  private async homepageCommand(i: ChatInputCommandInteraction, sub: string) {
    const scheduler = this.homepageScheduler;
    if (!scheduler) throw new UserInputError('Homepage scheduler is not available in this runtime.');
    const guildId = i.guildId!;
    if (sub === 'preview') return this.show(i, scheduler.preview(guildId));
    if (sub === 'pause') {
      scheduler.pause(guildId);
      return this.show(i, 'Amazon homepage posts paused. Product queue unchanged.');
    }
    if (sub === 'start') {
      const channel = i.options.getChannel('channel', true);
      const hours = i.options.getInteger('interval_hours', true);
      scheduler.preview(guildId);
      await this.targetChannel(guildId, channel.id, i.user.id);
      scheduler.startSchedule(guildId, channel.id, hours);
      return this.show(i, `Amazon homepage posts enabled in <#${channel.id}> every ${hours}h. First post in ${hours}h. Disable the old recurring post before enabling this schedule.\n\n${scheduler.preview(guildId)}`);
    }
    if (sub === 'status') {
      const row = scheduler.status(guildId);
      return this.show(i, row ? `**Amazon Homepage Posts**\nStatus: ${row.enabled ? 'Enabled' : 'Paused'}\nChannel: <#${row.channel_id}>\nInterval: ${row.interval_hours}h\nNext: ${row.enabled && row.next_run_at !== null ? '<t:' + Math.floor(row.next_run_at / 1000) + ':R>' : 'Not scheduled'}\nLast result: ${row.last_result}\n\nUse /amazon homepage preview to review current links.` : 'No homepage schedule. Use /amazon homepage preview, then /amazon homepage start.');
    }
    throw new UserInputError('Unknown homepage command.');
  }

  private async targetChannel(guildId: string, channelId: string, userId?: string) {
    const channel = await this.client.channels.fetch(channelId).catch((error: { code?: unknown }) => {
      if (error?.code === 50001) throw new UserInputError('The bot cannot see this channel. Give it View Channel, Send Messages, Embed Links and Read Message History there.');
      throw error;
    });
    if (!channel || channel.type !== ChannelType.GuildText || channel.guildId !== guildId) throw new UserInputError('Choose a text channel in this server.');
    const me = await channel.guild.members.fetchMe();
    if (!channel.permissionsFor(me)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks, PermissionFlagsBits.ReadMessageHistory])) throw new UserInputError('The bot needs View Channel, Send Messages, Embed Links and Read Message History in the target channel.');
    if (userId) {
      const member = await channel.guild.members.fetch(userId);
      if (!member.permissions.has(PermissionFlagsBits.ManageGuild) || !channel.permissionsFor(member)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages])) throw new UserInputError('You need Manage Server and access to write in this channel.');
    }
    return channel;
  }
  private async onMessage(m: Message) {
    if (this.allowedGuildId && m.guildId !== this.allowedGuildId) return;
    if (m.author.bot || m.webhookId || !m.guildId || !this.repo.isLinkChannel(m.guildId, m.channelId)) return;
    const mode = this.repo.getGuild(m.guildId).link_mode;
    if (mode === 'OFF') return;
    for (const raw of (m.content.match(/https?:\/\/[^\s<>]+/g) ?? []).slice(0, 10)) {
      const input = raw.replace(/[),.!?;]+$/, '');
      // Do not automatically take over another publisher's attribution or repost our own tagged links.
      if (hasAffiliateTag(input)) continue;
      let result: ReturnType<ProductLinkService['generate']>;
      try { result = this.links.generate(m.guildId, input); } catch (e) { if (e instanceof UserInputError) continue; throw e; }
      await this.targetChannel(m.guildId, m.channelId);
      // Settings may change during permission fetching; re-read before publication.
      if (!this.repo.isLinkChannel(m.guildId, m.channelId) || this.repo.getGuild(m.guildId).link_mode !== mode) return;
      result = this.links.generate(m.guildId, input);
      if (!this.deliveries.reserve(m.guildId, `auto:${m.id}`, m.channelId, result.canonicalUrl, 60_000)) return;
      try {
        const inferredTitle = inferProductTitleFromAmazonUrl(input);
        const content = renderMemberLinkReply(mode, result, inferredTitle ? escapeMarkdown(inferredTitle) : undefined, this.localStore(m.guildId, result));
        // The member's own message already shows Amazon's preview; suppress a second one on the reply.
        const reply = await m.reply({ content, components: mode === 'BUTTON' ? [buttons(link(result.url, 'View on Amazon'))] : [], allowedMentions: NO_MENTIONS, flags: MessageFlags.SuppressEmbeds });
        this.deliveries.sent(m.guildId, `auto:${m.id}`, reply.id);
      } catch { this.deliveries.unknown(m.guildId, `auto:${m.id}`); console.warn(JSON.stringify({ event: 'link_delivery_unknown', guildId: m.guildId, channelId: m.channelId })); }
      return;
    }
  }
}
