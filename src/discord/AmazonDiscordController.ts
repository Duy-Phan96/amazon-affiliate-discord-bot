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
import { LinkPreviewGuard } from '../services/LinkPreviewGuard.js';
import { buildQuickProductPresentation, buildSmartAutoCopy, inferProductTitleFromAmazonUrl } from '../services/ProductUrlPresentation.js';
import { AmazonPostQueueRepository, type QueueItemStyle } from '../repositories/AmazonPostQueueRepository.js';
import { AmazonQueueScheduler } from '../services/AmazonQueueScheduler.js';
import { AffiliateMarkdownRenderer, affiliateCta, LOCAL_STORE_HINT } from '../services/AffiliateMarkdownRenderer.js';
import { parseQueueImportJson, type QueueImportPost } from '../services/QueueImportParser.js';
import { hasPriceClaim } from '../services/PriceClaimDetector.js';
import { MAX_CATEGORIES, MAX_CATEGORY_NAME_LENGTH, MAX_PENDING_PER_CATEGORY, normalizeCategoryName } from '../domain/queueCategory.js';
import { AmazonHomepageScheduler } from '../services/AmazonHomepageScheduler.js';

type UI = ChatInputCommandInteraction | MessageComponentInteraction | ModalSubmitInteraction;
/** configured: false on a first run, so nothing is preselected that the user never chose. */
type SetupData = { config: SetupConfig; revision: number; channelPage?: number; configured: boolean };
type ProductData = { url: string; title: string; note: string; channel?: string; revision: number };
type ProgramPostData = { programKey: AmazonProgramKey; body: string; templateName: string; channel?: string; revision: number; templateId?: number; channelPage?: number };
type QueueDraftData = { url: string; name: string; body: string; itemId?: number; queueId: number };
/** queueId: existing category. Without it, newName is created when the import is confirmed. */
type QueueImportData = { fileName: string; posts: QueueImportPost[]; fileInterval?: number; newName?: string; queueId?: number; channelId: string | null; intervalHours: number; channelPage?: number };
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
/** What the bot needs to publish. The names match the labels in Discord's channel permissions. */
const CHANNEL_PERMISSIONS: [bigint, string][] = [
  [PermissionFlagsBits.ViewChannel, 'View Channel'],
  [PermissionFlagsBits.SendMessages, 'Send Messages'],
  [PermissionFlagsBits.EmbedLinks, 'Embed Links'],
  [PermissionFlagsBits.ReadMessageHistory, 'Read Message History'],
];
const LOCK_HINT = '-# 🔒 The bot has no access to this channel yet. Select it to see how to fix that.';
type ChannelFlow = 'new' | 'edit';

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
  private previews = new LinkPreviewGuard();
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
      if (!i.channelId) throw new UserInputError('Use /amazon post inside the channel where the product should appear.');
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
        void this.previews.ensure(message, payload.content, result.url);
      } catch {
        this.deliveries.unknown(guildId, eventId);
        throw new UserInputError('Delivery could not be confirmed. Check this channel before retrying; the bot will not automatically resend.');
      }
      return this.show(i, `Affiliate post published in <#${channel.id}>. The Amazon link stayed on its original marketplace; the bot-generated post copy remains English.`);
    }
    if (sub === 'setup') return this.startSetup(i);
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
      `**Amazon Settings**\nMode: **${g.product_mode}**\n\n**Tracking IDs**\n${marketLines.join('\n') || '_No marketplaces configured._'}\n\n**Own posts** (queue, /amazon post, auto posts)\nPromo text, product preview, ${affiliate ? '#ad · Affiliate link, ' : ''}View on Amazon button.${affiliate && markets.some(m => m.onelink_enabled) ? ' OneLink stores show “Opens your local Amazon store”.' : ''}\n\n**Replies to member links**\n${LINK_MODE_TEXT[g.link_mode] ?? g.link_mode}${g.link_mode === 'OFF' ? '' : `\nChannels: ${channels.map(row => `<#${row.channel_id}>`).join(', ') || '_none_'}`}\n\n-# Links always stay on their original Amazon marketplace.`,
      [buttons(button('amazon:setup:new:start', '✏️ Change Settings', ButtonStyle.Primary), ...(this.queues ? [button('amazon:queue:dashboard:back', 'Open Queue Manager')] : []), link(ONE_LINK, 'OneLink guide'), link(DISCLOSURE_GUIDE, 'Disclosure guide'))],
    );
  }

  /** Every text channel of the server, grouped as in Discord. focusId opens the page that contains this channel. */
  private async getChannelPage(guildId: string, requestedPage?: number, focusId?: string | null): Promise<ChannelChoicePage> {
    const guild = await this.client.guilds.fetch(guildId);
    const [fetched, me] = await Promise.all([guild.channels.fetch(), guild.members.fetchMe()]);
    const choices = [...fetched.values()]
      .filter(channel => channel && channel.type === ChannelType.GuildText)
      .map(channel => {
        const value = channel as any;
        return {
          id: value.id as string,
          name: String(value.name ?? 'channel'),
          category: value.parent?.name ? String(value.parent.name) : undefined,
          categoryPosition: value.parent ? Number(value.parent.rawPosition ?? 0) : undefined,
          position: Number(value.rawPosition ?? value.position ?? 0),
          locked: !value.permissionsFor(me)?.has(CHANNEL_PERMISSIONS.map(([flag]) => flag)),
        };
      });
    return paginateChannelChoices(choices, requestedPage, 25, focusId);
  }

  private channelSelectRow(customId: string, page: ChannelChoicePage, selectedIds: string[] = [], multiple = false) {
    if (!page.items.length) return null;
    const selected = new Set(selectedIds);
    const pages = page.totalPages > 1 ? ` · page ${page.page + 1} of ${page.totalPages}` : '';
    const menu = new StringSelectMenuBuilder()
      .setCustomId(customId)
      .setPlaceholder(`${multiple ? 'Choose up to 5 channels' : 'Choose a channel'}${pages}`)
      .addOptions(...page.items.map(channel => ({
        label: `${channel.locked ? '🔒' : '#'} ${channel.name}`.slice(0, 100),
        value: channel.id,
        description: (channel.locked ? 'The bot needs access first' : channel.category ?? 'No category').slice(0, 100),
        default: selected.has(channel.id),
      })));
    if (multiple) menu.setMinValues(0).setMaxValues(Math.min(5, page.items.length));
    return new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu);
  }

  private startSetup(i: UI) {
    const guildId = i.guildId!;
    const current = this.repo.getGuild(guildId);
    const active = this.repo.listMarketplaces(guildId).filter(m => m.enabled);
    const draft = this.setup.create(i.id, guildId, i.user.id, 'mode', {
      revision: current.revision,
      configured: active.length > 0,
      config: { productMode: current.product_mode, marketplaces: active.map(m => m.marketplace),
        tags: Object.fromEntries(active.map(m => [m.marketplace, m.affiliate_tag])),
        oneLinkDeclared: active.some(m => !!m.onelink_enabled),
        channels: this.repo.listLinkChannels(guildId).map(c => c.channel_id), linkMode: current.link_mode },
    });
    return this.setupView(i, i.id, draft);
  }

  /** Only the steps that matter for the current answers. */
  private setupSteps(c: SetupConfig): string[] {
    return ['mode', 'marketplaces', ...(c.productMode === 'AFFILIATE' ? ['tags', 'onelink'] : []),
      'behavior', ...(c.linkMode === 'OFF' ? [] : ['channels']), 'review'];
  }

  private async setupView(i: UI, id: string, draft: Draft<SetupData>) {
    const c = draft.data.config;
    const key = (action: string) => `amazon:setup:${id}:${action}`;
    const rows: ActionRowBuilder<MessageActionRowComponentBuilder>[] = [];
    const steps = this.setupSteps(c);
    const at = steps.indexOf(draft.step);
    const choice = (action: string, placeholder: string, options: { label: string; value: string; description: string; default: boolean }[]) =>
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(new StringSelectMenuBuilder().setCustomId(key(action)).setPlaceholder(placeholder).addOptions(...options));
    let title = '';
    let text = '';
    let ready = true;
    if (draft.step === 'mode') {
      title = 'Do you have an Amazon partner account?';
      text = 'With a partner account you earn a commission on purchases. Without one, the bot shares normal product links.';
      ready = draft.data.configured;
      rows.push(choice('mode', 'Choose one', [
        { label: 'Yes, use my tracking ID', value: 'AFFILIATE', description: 'Affiliate mode: your links can earn a commission', default: ready && c.productMode === 'AFFILIATE' },
        { label: 'No, normal links', value: 'BASIC', description: 'Basic mode: no Amazon account needed', default: ready && c.productMode === 'BASIC' },
      ]));
    } else if (draft.step === 'marketplaces') {
      title = 'Which Amazon stores do your links come from?';
      text = `Choose one or more.${c.productMode === 'AFFILIATE' ? ' You need your own tracking ID for each store.' : ''}`;
      ready = c.marketplaces.length > 0;
      rows.push(new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(new StringSelectMenuBuilder().setCustomId(key('marketplaces')).setPlaceholder('Choose stores').setMinValues(1).setMaxValues(Object.keys(MARKETPLACES).length)
        .addOptions(...Object.keys(MARKETPLACES).map(code => ({ label: `${marketplaceFlag(code)} ${marketplaceLabel(code)}`, value: code, default: c.marketplaces.includes(code as MarketplaceCode) })))));
    } else if (draft.step === 'tags') {
      title = 'What are your tracking IDs?';
      text = `You find them in your Amazon partner account. They look like \`yourname-21\`.\n\n${c.marketplaces.map(m => `${marketplaceFlag(m)} ${LABELS[m]}: ${c.tags[m] ? `\`${c.tags[m]}\`` : '_missing_'}`).join('\n')}\n\n-# Never enter passwords or API keys here.`;
      ready = c.marketplaces.every(m => !!c.tags[m]);
      rows.push(buttons(button(key('open_tags'), ready ? '✏️ Change IDs' : '✏️ Enter IDs', ready ? ButtonStyle.Secondary : ButtonStyle.Primary)));
    } else if (draft.step === 'onelink') {
      title = 'Do you use Amazon OneLink?';
      text = 'OneLink sends visitors to the Amazon store of their own country. You switch it on at Amazon, not here. Not sure? Choose **No**.';
      rows.push(choice('onelink', 'Choose one', [
        { label: 'No', value: 'NO', description: 'Everything else works without it', default: !c.oneLinkDeclared },
        { label: 'Yes, it is active at Amazon', value: 'YES', description: 'Posts show “Opens your local Amazon store”', default: c.oneLinkDeclared },
      ]), buttons(link(ONE_LINK, 'What is OneLink?')));
    } else if (draft.step === 'behavior') {
      title = 'Should the bot answer when members post Amazon links?';
      text = 'This is optional. Your own posts work either way.';
      rows.push(choice('behavior', 'Choose one', [
        { label: 'No, stay silent', value: 'OFF', description: 'Only your own posts are published', default: c.linkMode === 'OFF' },
        { label: 'Yes, answer with a button', value: 'BUTTON', description: 'Short answer with a View on Amazon button', default: c.linkMode === 'BUTTON' },
        { label: 'Yes, answer with a text link', value: 'REPLY', description: 'Short answer with a clickable link', default: c.linkMode === 'REPLY' },
      ]));
    } else if (draft.step === 'channels') {
      const page = await this.getChannelPage(i.guildId!, draft.data.channelPage, c.channels[0] ?? i.channelId);
      draft.data.channelPage = page.page;
      title = 'In which channels should the bot answer?';
      text = `Selected: ${c.channels.map(v => `<#${v}>`).join(', ') || '_none yet_'}${page.items.some(item => item.locked) ? `\n\n${LOCK_HINT}` : ''}`;
      ready = c.channels.length > 0;
      const select = this.channelSelectRow(key('channels'), page, c.channels, true);
      if (select) rows.push(select);
      rows.push(buttons(
        ...(page.page > 0 ? [button(key('channels_prev'), '◀ More channels')] : []),
        ...(page.page + 1 < page.totalPages ? [button(key('channels_next'), 'More channels ▶')] : []),
        button(key('current_channel'), '📍 Use this channel'),
      ));
    } else if (draft.step === 'review') {
      title = 'Is everything correct?';
      text = `**Links:** ${c.productMode === 'AFFILIATE' ? 'Affiliate, with your tracking IDs' : 'Normal links without tracking'}\n**Stores:** ${c.marketplaces.map(m => `${LABELS[m]}${c.productMode === 'AFFILIATE' ? ` (\`${c.tags[m]}\`)` : ''}`).join(', ')}${c.productMode === 'AFFILIATE' ? `\n**OneLink:** ${c.oneLinkDeclared ? 'Yes' : 'No'}` : ''}\n**Answers to member links:** ${c.linkMode === 'OFF' ? 'No' : `Yes, in ${c.channels.map(v => `<#${v}>`).join(', ')}`}\n\n${c.productMode === 'AFFILIATE' ? `Every affiliate post shows “${DISCLOSURE}”. By saving, you confirm that you checked Amazon's rules for using links on Discord. The bot cannot verify this.` : '-# Commercial promotions can still need an advertising disclosure.'}`;
      if (c.productMode === 'AFFILIATE') rows.push(buttons(link(DISCLOSURE_GUIDE, 'Amazon disclosure rules')));
    }
    rows.push(buttons(
      ...(at > 0 ? [button(key(`back_${draft.step}`), '◀ Back')] : []),
      draft.step === 'review' ? button(key('save'), '✅ Save', ButtonStyle.Success)
        : button(key(`next_${draft.step}`), 'Continue ▶', ButtonStyle.Success).setDisabled(!ready),
      button(key('cancel'), 'Cancel'),
    ));
    await this.show(i, `**Setup · Step ${at + 1} of ${steps.length}**\n### ${title}\n${text}`, rows);
  }
  private async setupAction(i: MessageComponentInteraction | ModalSubmitInteraction, id: string, action: string) {
    if (action === 'start') return this.startSetup(i);
    const draft = this.setup.get(id, i.guildId!, i.user.id);
    const c = draft.data.config;
    if (draft.step === 'saving') throw new UserInputError('Saving has already started.');
    if (action === 'cancel') { this.setup.remove(id); return this.show(i, 'Cancelled. Your saved settings were not changed.'); }
    if (action.startsWith('back_') || action.startsWith('next_')) {
      this.setup.requireStep(draft, action.slice(5));
      const steps = this.setupSteps(c);
      if (action.startsWith('next_')) {
        if (draft.step === 'mode' && !draft.data.configured) throw new UserInputError('Choose one option first.');
        if (draft.step === 'marketplaces' && !c.marketplaces.length) throw new UserInputError('Choose at least one store first.');
        if (draft.step === 'tags' && c.marketplaces.some(m => !c.tags[m])) throw new UserInputError('Enter a tracking ID for every store first.');
        if (draft.step === 'channels' && !c.channels.length) throw new UserInputError('Choose at least one channel first.');
      }
      const target = steps[steps.indexOf(draft.step) + (action.startsWith('next_') ? 1 : -1)];
      if (!target) throw new UserInputError('This control is no longer current. Start /amazon setup again.');
      if (target === 'review') validateSetup(c);
      draft.step = target;
    } else if (action === 'mode' && i.isStringSelectMenu()) {
      this.setup.requireStep(draft, 'mode');
      if (!['BASIC', 'AFFILIATE'].includes(i.values[0])) throw new UserInputError('Select a valid mode.');
      c.productMode = i.values[0] as ProductMode;
      draft.data.configured = true;
      if (c.productMode === 'BASIC') c.oneLinkDeclared = false;
    } else if (action === 'marketplaces' && i.isStringSelectMenu()) {
      this.setup.requireStep(draft, 'marketplaces');
      if (!i.values.length || i.values.length > Object.keys(MARKETPLACES).length || i.values.some(m => !Object.hasOwn(MARKETPLACES, m))) throw new UserInputError('Choose supported marketplaces.');
      c.marketplaces = i.values as MarketplaceCode[];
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
      if (Object.values(tags).some(tag => !/^[A-Za-z0-9][A-Za-z0-9-]{0,96}-\d{2}$/.test(tag ?? ''))) throw new UserInputError('Enter tracking IDs, such as example-21, not credentials. Press the button again to correct them.');
      c.tags = tags;
    } else if (action === 'onelink' && i.isStringSelectMenu()) {
      this.setup.requireStep(draft, 'onelink'); c.oneLinkDeclared = i.values[0] === 'YES';
    } else if (action === 'channels' && i.isStringSelectMenu()) {
      this.setup.requireStep(draft, 'channels');
      const page = await this.getChannelPage(i.guildId!, draft.data.channelPage);
      const pageIds = new Set(page.items.map(channel => channel.id));
      const merged = [...new Set([...c.channels.filter(channelId => !pageIds.has(channelId)), ...i.values])];
      if (merged.length > 5) throw new UserInputError('Choose at most five channels.');
      for (const channelId of merged.filter(value => !c.channels.includes(value))) await this.targetChannel(i.guildId!, channelId, i.user.id);
      c.channels = merged;
    } else if (action === 'channels_prev' && i.isButton()) {
      this.setup.requireStep(draft, 'channels');
      draft.data.channelPage = Math.max(0, (draft.data.channelPage ?? 0) - 1);
    } else if (action === 'channels_next' && i.isButton()) {
      this.setup.requireStep(draft, 'channels');
      draft.data.channelPage = (draft.data.channelPage ?? 0) + 1;
    } else if (action === 'current_channel' && i.isButton()) {
      this.setup.requireStep(draft, 'channels');
      if (!i.channelId) throw new UserInputError('Run /amazon setup inside the text channel you want to use, or choose a channel from the list.');
      const merged = [...new Set([...c.channels, i.channelId])];
      if (merged.length > 5) throw new UserInputError('Choose at most five channels.');
      await this.targetChannel(i.guildId!, i.channelId, i.user.id);
      c.channels = merged;
    } else if (action === 'behavior' && i.isStringSelectMenu()) {
      this.setup.requireStep(draft, 'behavior');
      if (!['OFF', 'REPLY', 'BUTTON'].includes(i.values[0])) throw new UserInputError('Choose a valid link behavior.');
      c.linkMode = i.values[0] as LinkMode;
    } else if (action === 'save' && i.isButton()) {
      this.setup.requireStep(draft, 'review');
      // Checked before saving starts, so a missing permission can be fixed and saved again.
      if (c.linkMode !== 'OFF') for (const channel of c.channels) await this.targetChannel(i.guildId!, channel, i.user.id);
      draft.step = 'saving'; await i.deferUpdate();
      try {
        this.repo.saveSetup(i.guildId!, c, draft.data.revision);
        const categories = this.queues?.listCategories(i.guildId!) ?? [];
        await this.show(i,
          `✅ **Setup saved**\n\n${categories.length > 1 ? 'Your categories were not changed.' : '**Next:** create a category, for example “Gaming”. The bot then publishes your products there on a schedule.'}\n-# A single product right away: /amazon post`,
          this.queues ? [buttons(
            button('amazon:queue:category:new', '📁 Create Category', categories.length > 1 ? ButtonStyle.Secondary : ButtonStyle.Primary).setDisabled(categories.length >= MAX_CATEGORIES),
            button('amazon:queue:dashboard:back', 'Open Queue Manager', categories.length > 1 ? ButtonStyle.Primary : ButtonStyle.Secondary),
          )] : []);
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

  private async queueDashboard(i: UI, queueId?: number, notice = '') {
    const queues = this.requireQueue();
    const queue = queues.getOrCreate(i.guildId!, i.user.id, queueId);
    const categories = queues.listCategories(i.guildId!);
    const pending = queues.pending(i.guildId!, queue.id).length;
    // Exactly one button is highlighted: the one that moves this category forward.
    const next = !queue.channel_id ? 'channel' : !pending ? 'add' : !queue.enabled ? 'toggle' : '';
    const step = {
      channel: 'Choose where the posts should appear: **📍 Channel**.',
      add: 'Add a product: **➕ Add Post**. Many at once: /amazon queue import.',
      toggle: `Press **▶ Start**. The first post follows after ${queue.interval_hours}h. **⏭ Post Now** publishes one immediately.`,
      '': `Nothing to do. Next post ${queue.next_run_at ? `<t:${Math.floor(queue.next_run_at / 1000)}:R>` : 'follows automatically'}.`,
    }[next];
    const style = (action: string) => action === next ? ButtonStyle.Primary : ButtonStyle.Secondary;
    const select = new StringSelectMenuBuilder()
      .setCustomId('amazon:queue:category:select')
      .setPlaceholder('Choose a category')
      .addOptions(...categories.slice(0, MAX_CATEGORIES).map(row => ({
        label: row.name,
        value: String(row.id),
        description: `${row.enabled ? 'Running' : 'Paused'} · ${row.pending} posts waiting · every ${row.interval_hours}h`,
        default: row.id === queue.id,
      })));
    return this.show(i,
      `${notice ? `${notice}\n\n` : ''}### 📁 ${escapeMarkdown(queue.name)}\n${queue.enabled ? '▶ **Running**' : '⏸ **Paused**'} · **${pending}** ${pending === 1 ? 'post' : 'posts'} waiting\nChannel: ${queue.channel_id ? `<#${queue.channel_id}>` : '_not chosen yet_'}\nOne post every **${queue.interval_hours}h**\n\n➡️ ${step}`,
      [
        new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select),
        buttons(
          button(`amazon:queue:dashboard:add:${queue.id}`, '➕ Add Post', style('add')),
          button(`amazon:queue:dashboard:view:${queue.id}`, `📋 Posts (${pending})`).setDisabled(!pending),
          button(`amazon:queue:dashboard:toggle:${queue.id}`, queue.enabled ? '⏸ Pause' : '▶ Start', style('toggle')).setDisabled(!queue.enabled && (!queue.channel_id || !pending)),
          button(`amazon:queue:dashboard:next:${queue.id}`, '⏭ Post Now').setDisabled(!queue.channel_id || !pending),
        ),
        buttons(
          button(`amazon:queue:channel:open:${queue.id}-edit`, '📍 Channel', style('channel')),
          button(`amazon:queue:interval:open:${queue.id}-edit`, '⏱️ Interval'),
          button('amazon:queue:category:new', '📁 New Category').setDisabled(categories.length >= MAX_CATEGORIES),
          button(`amazon:queue:dashboard:more:${queue.id}`, '⚙️ More'),
        ),
      ],
    );
  }

  private queueMoreView(i: UI, queueId?: number) {
    const queue = this.requireQueue().getOrCreate(i.guildId!, i.user.id, queueId);
    return this.show(i,
      `### ⚙️ ${escapeMarkdown(queue.name)}\nRename or delete this category.${queue.is_default ? '\n-# This is the default category. It can be renamed, but not deleted.' : ''}`,
      [buttons(
        button(`amazon:queue:dashboard:back:${queue.id}`, '◀ Back'),
        button(`amazon:queue:category:rename:${queue.id}`, '✏️ Rename'),
        button(`amazon:queue:category:delete:${queue.id}`, '🗑️ Delete', ButtonStyle.Danger).setDisabled(!!queue.is_default),
      )]);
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
    return new ModalBuilder().setCustomId(customId).setTitle('Time between two posts')
      .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input));
  }

  private readInterval(i: ModalSubmitInteraction): number {
    const hours = Number(i.fields.getTextInputValue('hours').trim());
    if (!Number.isInteger(hours) || hours < 1 || hours > 168) throw new UserInputError('Enter a whole number from 1 to 168 hours.');
    return hours;
  }

  /** Channel step of a category. flow "new" continues to the interval, "edit" returns to the dashboard. */
  private async queueChannelView(i: UI, queueId: number, flow: ChannelFlow, requestedPage?: number) {
    const queue = this.requireQueue().getOrCreate(i.guildId!, i.user.id, queueId);
    const page = await this.getChannelPage(i.guildId!, requestedPage, queue.channel_id ?? i.channelId);
    const id = (action: string, target = page.page) => `amazon:queue:channel:${action}:${queue.id}-${flow}-${target}`;
    const rows: ActionRowBuilder<MessageActionRowComponentBuilder>[] = [];
    const select = this.channelSelectRow(id('pick'), page, queue.channel_id ? [queue.channel_id] : []);
    if (select) rows.push(select);
    // Discord's own picker can search by name, which helps on servers with many channels.
    if (page.totalPages > 1) rows.push(
      new ActionRowBuilder<ChannelSelectMenuBuilder>().addComponents(
        new ChannelSelectMenuBuilder().setCustomId(id('search')).setPlaceholder('Or type a channel name').setChannelTypes(ChannelType.GuildText)),
      buttons(
        button(id('page', page.page - 1), '◀ More channels').setDisabled(page.page === 0),
        button(id('page', page.page + 1), 'More channels ▶').setDisabled(page.page + 1 >= page.totalPages),
      ));
    rows.push(buttons(
      button(`amazon:queue:dashboard:back:${queue.id}`, flow === 'new' ? 'Do this later' : '◀ Back'),
      button(id('here'), '📍 Use this channel'),
      button(id('done'), flow === 'new' ? 'Continue ▶' : '✅ Done', ButtonStyle.Success).setDisabled(!queue.channel_id),
    ));
    return this.show(i,
      `**${escapeMarkdown(queue.name)}${flow === 'new' ? ' · Step 2 of 3' : ''}**\n### Where should the posts appear?\nSelected: ${queue.channel_id ? `<#${queue.channel_id}>` : '_none yet_'}\n\nChoose a channel in the menu. **📍 Use this channel** takes the one you are in: <#${i.channelId}>.${page.items.some(item => item.locked) ? `\n\n${LOCK_HINT}` : ''}`,
      rows,
    );
  }

  private queueIntervalView(i: UI, queueId: number, flow: ChannelFlow) {
    const queue = this.requireQueue().getOrCreate(i.guildId!, i.user.id, queueId);
    const id = (action: string) => `amazon:queue:interval:${action}:${queue.id}-${flow}`;
    const quick = [3, 6, 12, 24];
    return this.show(i,
      `**${escapeMarkdown(queue.name)}${flow === 'new' ? ' · Step 3 of 3' : ''}**\n### How often should a post be published?\nSelected: one post every **${queue.interval_hours}h**`,
      [
        buttons(
          ...quick.map(hours => button(id(`h${hours}`), `Every ${hours}h`, queue.interval_hours === hours ? ButtonStyle.Primary : ButtonStyle.Secondary)),
          button(id('custom'), 'Other…', quick.includes(queue.interval_hours) ? ButtonStyle.Secondary : ButtonStyle.Primary),
        ),
        buttons(
          flow === 'new' ? button(`amazon:queue:channel:open:${queue.id}-new`, '◀ Back') : button(`amazon:queue:dashboard:back:${queue.id}`, '◀ Back'),
          button(id('done'), flow === 'new' ? '✅ Finish' : '✅ Done', ButtonStyle.Success),
        ),
      ],
    );
  }

  private async queueStepAction(i: MessageComponentInteraction | ModalSubmitInteraction, kind: 'channel' | 'interval', action: string, scope = '') {
    const match = /^(\d+)-(new|edit)(?:-(\d+))?$/.exec(scope);
    if (!match) throw new UserInputError('This queue control is no longer current. Open /amazon queue manage again.');
    const queues = this.requireQueue();
    const queue = queues.getOrCreate(i.guildId!, i.user.id, Number(match[1]));
    const flow = match[2] as ChannelFlow;
    const page = match[3] === undefined ? undefined : Number(match[3]);
    if (kind === 'channel') {
      if (action === 'open' || action === 'page') return this.queueChannelView(i, queue.id, flow, page);
      if (action === 'done') {
        if (!queue.channel_id) throw new UserInputError('Choose a channel first.');
        return flow === 'new' ? this.queueIntervalView(i, queue.id, flow) : this.queueDashboard(i, queue.id, `✅ Posts appear in <#${queue.channel_id}>.`);
      }
      const channelId = action === 'here' && i.isButton() ? i.channelId
        : action === 'pick' && i.isStringSelectMenu() || action === 'search' && i.isChannelSelectMenu() ? i.values[0] : null;
      if (channelId) {
        await this.targetChannel(i.guildId!, channelId, i.user.id);
        queues.updateSettings(i.guildId!, i.user.id, channelId, queue.interval_hours, queue.id);
        // Without a page the view opens where the chosen channel is.
        return this.queueChannelView(i, queue.id, flow, action === 'pick' ? page : undefined);
      }
    } else {
      if (action === 'open') return this.queueIntervalView(i, queue.id, flow);
      if (action === 'done') return this.queueDashboard(i, queue.id, flow === 'new' ? '✅ **Category ready**' : `✅ One post every ${queue.interval_hours}h.`);
      if (action === 'custom' && !i.isModalSubmit()) return i.showModal(this.intervalModal(`amazon:queue:interval:custom:${queue.id}-${flow}`, queue.interval_hours));
      const hours = action === 'custom' && i.isModalSubmit() ? this.readInterval(i) : /^h(3|6|12|24)$/.test(action) ? Number(action.slice(1)) : null;
      if (hours !== null) {
        const updated = queues.updateSettings(i.guildId!, i.user.id, queue.channel_id, hours, queue.id);
        if (updated.enabled && hours !== queue.interval_hours) queues.scheduleNext(updated.id, Date.now() + hours * 60 * 60 * 1000, true);
        return this.queueIntervalView(i, queue.id, flow);
      }
    }
    throw new UserInputError('This queue control is no longer current. Open /amazon queue manage again.');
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
    if (!data.channelId) notes.push('ℹ️ No channel chosen yet. You can also do this later.');
    notes.push(target?.enabled ? '▶ This category is running. The new posts join its schedule.' : '⏸ This category is paused. Nothing is posted until you press Start.');

    const names = data.posts.slice(0, 3).map(post => `• ${escapeMarkdown(post.name || inferProductTitleFromAmazonUrl(post.url) || 'Amazon product').slice(0, 90)}`);
    if (data.posts.length > 3) names.push(`… and ${data.posts.length - 3} more`);
    const page = await this.getChannelPage(i.guildId!, data.channelPage, data.channelId ?? i.channelId);
    data.channelPage = page.page;
    const channelRow = this.channelSelectRow(`amazon:import:${id}:channel`, page, data.channelId ? [data.channelId] : []);
    const quick = [3, 6, 12, 24];
    return this.show(i,
      `**Import Preview — nothing saved yet**\nFile: **${escapeMarkdown(data.fileName).slice(0, 100)}** · **${data.posts.length} posts**\n${names.join('\n')}\n\nCategory: **${escapeMarkdown(target?.name ?? data.newName!)}**${target ? '' : ' (new)'}\nChannel: ${data.channelId ? `<#${data.channelId}>` : '_not chosen yet_'}\nInterval: **${data.intervalHours}h**\n\n${notes.join('\n')}`,
      [
        new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
          new StringSelectMenuBuilder().setCustomId(`amazon:import:${id}:category`).setPlaceholder('Choose a category').addOptions(...options)),
        ...(channelRow ? [channelRow] : []),
        ...(page.totalPages > 1 ? [buttons(
          button(`amazon:import:${id}:channel_prev`, '◀ More channels').setDisabled(page.page === 0),
          button(`amazon:import:${id}:channel_next`, 'More channels ▶').setDisabled(page.page + 1 >= page.totalPages),
        )] : []),
        buttons(
          ...quick.map(hours => button(`amazon:import:${id}:h${hours}`, `Every ${hours}h`, data.intervalHours === hours ? ButtonStyle.Primary : ButtonStyle.Secondary)),
          button(`amazon:import:${id}:custom`, 'Other…', quick.includes(data.intervalHours) ? ButtonStyle.Secondary : ButtonStyle.Primary),
        ),
        buttons(
          button(`amazon:import:${id}:save`, `Import ${data.posts.length} Posts`, ButtonStyle.Success).setDisabled(tooMany || noRoom),
          button(`amazon:import:${id}:newcategory`, '📁 New Category').setDisabled(categories.length >= MAX_CATEGORIES),
          button(`amazon:import:${id}:here`, '📍 Use this channel'),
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
    if (action === 'here' && i.isButton()) {
      await this.targetChannel(i.guildId!, i.channelId, i.user.id);
      data.channelId = i.channelId;
      data.channelPage = undefined;
      return this.queueImportView(i, id);
    }
    if ((action === 'channel_prev' || action === 'channel_next') && i.isButton()) {
      data.channelPage = Math.max(0, (data.channelPage ?? 0) + (action === 'channel_next' ? 1 : -1));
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
        `✅ **Queue import complete**\nCategory: **${escapeMarkdown(queue.name)}**\nImported: **${data.posts.length} posts**\nPending total: **${queues.pending(i.guildId!, queue.id).length}**\nInterval: **${queue.interval_hours}h**\nChannel: ${queue.channel_id ? `<#${queue.channel_id}>` : '_not chosen yet_'}\nStatus: **${queue.enabled ? 'Running' : 'Paused'}**\n\n${queue.enabled ? 'The imported posts join the existing schedule automatically.' : 'Open the Queue Manager to finish and press Start when you are ready.'}`,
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
      .setCustomId('body').setLabel('Your text (empty = automatic text)')
      .setStyle(TextInputStyle.Paragraph).setRequired(false).setMaxLength(1600)
      .setPlaceholder('🖱️ **Product name**\nShort description.\n\nThe link and button are added automatically.');
    if (draft?.body) body.setValue(draft.body.slice(0, 1600));

    const name = new TextInputBuilder()
      .setCustomId('name').setLabel('Product name (optional)')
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

  /** Without an own text the post uses the automatic copy, exactly as the scheduler publishes it. */
  private queuePostText(guildId: string, url: string, title: string | null, body: string | null, markdown: boolean): string {
    const result = this.links.generate(guildId, url);
    const localStoreHint = this.localStore(guildId, result);
    return markdown && body
      ? this.affiliateMarkdown.render(body, result.url, { localStoreHint })
      : buildSmartAutoCopy(escapeMarkdown(title || inferProductTitleFromAmazonUrl(url) || `Amazon product ${result.asin}`), result.url, result.affiliate, localStoreHint, body ? escapeMarkdown(body) : null);
  }

  private async queueDraftPreview(i: UI, id: string) {
    const { data } = this.queueDrafts.get(id, i.guildId!, i.user.id);
    return this.show(i,
      `**Preview · not ${data.itemId ? 'saved' : 'added'} yet**\n\n${this.queuePostText(i.guildId!, data.url, data.name, data.body, true)}`,
      [
        buttons(
          button(`amazon:queuedraft:${id}:edit`, '✏️ Edit'),
          button(`amazon:queuedraft:${id}:save`, data.itemId ? '✅ Save' : '✅ Add Post', ButtonStyle.Success),
          button(`amazon:queuedraft:${id}:cancel`, 'Cancel'),
        ),
      ],
    );
  }

  private async queueListView(i: UI, queueId?: number) {
    const queue = this.requireQueue().getOrCreate(i.guildId!, i.user.id, queueId);
    const pending = this.requireQueue().pending(i.guildId!, queue.id);
    const back = button(`amazon:queue:dashboard:back:${queue.id}`, '◀ Back');
    if (!pending.length) return this.show(i, `### 📋 ${escapeMarkdown(queue.name)}\nNo posts waiting.`, [buttons(back)]);
    const select = new StringSelectMenuBuilder()
      .setCustomId('amazon:queue:item:select')
      .setPlaceholder('Choose a post')
      .addOptions(...pending.slice(0, 25).map(item => ({
        label: (item.title || inferProductTitleFromAmazonUrl(item.url) || `Queue item #${item.id}`).slice(0, 100),
        value: String(item.id),
        description: `#${item.id}`,
      })));
    return this.show(i,
      `### 📋 ${escapeMarkdown(queue.name)}\n**${pending.length}** posts waiting. Choose one to preview, edit or remove it.${pending.length > 25 ? '\n-# The menu shows the next 25.' : ''}`,
      [
        new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select),
        buttons(back),
      ],
    );
  }

  private async queueItemView(i: UI, itemId: number) {
    const item = this.requireQueue().getItem(i.guildId!, itemId);
    if (item.state !== 'PENDING') throw new UserInputError('This queue item is no longer pending.');
    const body = this.queuePostText(i.guildId!, item.url, item.title, item.body, item.style === 'MARKDOWN');
    return this.show(i,
      `**Post #${item.id}**\n\n${body}`,
      [
        buttons(
          button(`amazon:queue:${item.id}:edit`, 'Edit', ButtonStyle.Primary),
          button(`amazon:queue:${item.id}:remove`, 'Remove', ButtonStyle.Danger),
          button(`amazon:queue:${item.id}:skip`, 'Skip'),
        ),
        buttons(button(`amazon:queue:dashboard:view:${item.queue_id}`, '◀ Back')),
      ],
    );
  }

  private async queueAction(i: MessageComponentInteraction | ModalSubmitInteraction, id: string, action: string, scope?: string) {
    const queues = this.requireQueue();
    // Controls from before v0.5 carry no category and mean the default one.
    const queueId = scope === undefined ? undefined : Number(scope);

    if (id === 'category') return this.queueCategoryAction(i, action, queueId);
    if (id === 'channel' || id === 'interval') return this.queueStepAction(i, id, action, scope);

    if (id === 'dashboard') {
      if (action === 'add' && i.isButton()) {
        const draftId = i.id;
        const draft = this.queueDrafts.create(draftId, i.guildId!, i.user.id, 'details', { url: '', name: '', body: '', queueId: queues.getOrCreate(i.guildId!, i.user.id, queueId).id });
        return i.showModal(this.queuePostModal(draftId, draft.data));
      }
      if (action === 'view') return this.queueListView(i, queueId);
      if (action === 'more') return this.queueMoreView(i, queueId);
      // Button of v0.5.0 dashboards that are still open.
      if (action === 'settings') return this.queueChannelView(i, queues.getOrCreate(i.guildId!, i.user.id, queueId).id, 'edit');
      if (action === 'refresh' || action === 'back') return this.queueDashboard(i, queueId);
      if (action === 'next') {
        const { channel_id: channelId } = queues.getOrCreate(i.guildId!, i.user.id, queueId);
        // Checked here first: the scheduler would otherwise give up on the post.
        if (channelId) await this.targetChannel(i.guildId!, channelId, i.user.id);
        const result = await this.requireQueueScheduler().runNow(i.guildId!, queueId);
        if (result === 'SENT') return this.queueDashboard(i, queueId, `✅ Published in <#${channelId}>.`);
        if (result === 'EMPTY') throw new UserInputError('Nothing to post. Check that this category has pending posts and a channel.');
        throw new UserInputError('Delivery could not be confirmed. The queue was paused to prevent duplicates.');
      }
      if (action === 'toggle') {
        const queue = queues.getOrCreate(i.guildId!, i.user.id, queueId);
        if (queue.enabled) queues.pause(i.guildId!, queue.id);
        else {
          if (!queue.channel_id) return this.queueChannelView(i, queue.id, 'edit');
          await this.targetChannel(i.guildId!, queue.channel_id, i.user.id);
          queues.resume(i.guildId!, Date.now() + queue.interval_hours * 60 * 60 * 1000, queue.id);
        }
        return this.queueDashboard(i, queue.id);
      }
    }

    if (id === 'item' && action === 'select' && i.isStringSelectMenu()) {
      return this.queueItemView(i, Number(i.values[0]));
    }

    const itemId = Number(id);
    if (Number.isSafeInteger(itemId) && itemId > 0) {
      if (action === 'edit' && i.isButton()) {
        const item = queues.getItem(i.guildId!, itemId);
        const draftId = i.id;
        const draft = this.queueDrafts.create(draftId, i.guildId!, i.user.id, 'details', {
          url: item.url,
          name: item.title ?? '',
          body: item.body ?? '',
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
      if (!i.isModalSubmit()) return i.showModal(this.categoryNameModal('amazon:queue:category:new', 'New category · Step 1 of 3'));
      const created = queues.createCategory(i.guildId!, i.user.id, i.fields.getTextInputValue('name'));
      return this.queueChannelView(i, created.id, 'new');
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
      if (draft.data.body) this.affiliateMarkdown.validate(draft.data.body);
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
          body: draft.data.body || null,
          style: draft.data.body ? 'MARKDOWN' : 'AUTO',
        });
      } else {
        item = queues.add(i.guildId!, i.user.id, {
          url: draft.data.url,
          title: draft.data.name || null,
          body: draft.data.body || null,
          style: draft.data.body ? 'MARKDOWN' : 'AUTO',
        }, draft.data.queueId);
      }
      this.queueDrafts.remove(id);
      return this.queueDashboard(i, item.queue_id, `✅ **${draft.data.itemId ? 'Changes saved' : 'Post added'}**`);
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
        programKey: key, body: '', templateName: '', revision: this.repo.getGuild(i.guildId!).revision,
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
    const page = await this.getChannelPage(i.guildId!, draft.data.channelPage, draft.data.channel ?? i.channelId);
    draft.data.channelPage = page.page;
    const rows: ActionRowBuilder<MessageActionRowComponentBuilder>[] = [];
    const select = this.channelSelectRow(`amazon:programpost:${id}:channel`, page, draft.data.channel ? [draft.data.channel] : []);
    if (select) rows.push(select);
    const nav: ButtonBuilder[] = [];
    if (page.page > 0) nav.push(button(`amazon:programpost:${id}:channel_prev`, '◀ More channels'));
    if (page.page + 1 < page.totalPages) nav.push(button(`amazon:programpost:${id}:channel_next`, 'More channels ▶'));
    nav.push(button(`amazon:programpost:${id}:current_channel`, '📍 Use this channel', ButtonStyle.Primary));
    nav.push(button(`amazon:programpost:${id}:edit`, 'Edit Post'));
    nav.push(button(`amazon:programpost:${id}:cancel`, 'Cancel', ButtonStyle.Danger));
    rows.push(buttons(...nav));
    return this.show(i,
      `### Where should this post appear?\nChoose a channel in the menu, or use the one you are in: <#${i.channelId}>.${page.items.some(item => item.locked) ? `\n\n${LOCK_HINT}` : ''}`,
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
      if (!i.values[0]) throw new UserInputError('Choose a channel first.');
      await i.deferUpdate();
      await this.targetChannel(i.guildId!, i.values[0], i.user.id);
      draft.data.channel = i.values[0];
      draft.step = 'review';
      return this.programPreview(i, id);
    }
    if (action === 'channel_prev' && i.isButton()) {
      draft.data.channelPage = Math.max(0, (draft.data.channelPage ?? 0) - 1);
      return this.programChannelView(i, id);
    }
    if (action === 'channel_next' && i.isButton()) {
      draft.data.channelPage = (draft.data.channelPage ?? 0) + 1;
      return this.programChannelView(i, id);
    }
    if (action === 'current_channel' && i.isButton()) {
      if (!i.channelId) throw new UserInputError('Start the program flow inside the text channel you want to use, or choose a channel from the picker.');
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
        if (this.repo.getGuild(i.guildId!).revision !== draft.data.revision) {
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
        channel: row.channel_id ?? undefined, revision: this.repo.getGuild(i.guildId!).revision, templateId: row.id,
      });
      if (draft.data.channel) {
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

  private channelAccessError(channelId: string, missing: string[]) {
    return new UserInputError(`🔒 **The bot has no access to <#${channelId}> yet**\nMissing: **${missing.join(', ')}**\n\n**How to fix it**\n1. Right-click the channel and open **Edit Channel → Permissions**.\n2. Add ${this.client.user ? `<@${this.client.user.id}>` : 'this bot'} under **Roles/Members**.\n3. Allow ✅ ${CHANNEL_PERMISSIONS.map(([, name]) => name).join(', ')} and save.\n4. Come back here and choose the channel again.`);
  }

  private async targetChannel(guildId: string, channelId: string, userId?: string) {
    const channel = await this.client.channels.fetch(channelId).catch((error: { code?: unknown }) => {
      if (error?.code === 50001) throw this.channelAccessError(channelId, ['View Channel']);
      throw error;
    });
    if (!channel || channel.type !== ChannelType.GuildText || channel.guildId !== guildId) throw new UserInputError('Choose a normal text channel in this server.');
    const permissions = channel.permissionsFor(await channel.guild.members.fetchMe());
    const missing = CHANNEL_PERMISSIONS.filter(([flag]) => !permissions?.has(flag)).map(([, name]) => name);
    if (missing.length) throw this.channelAccessError(channelId, missing);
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
