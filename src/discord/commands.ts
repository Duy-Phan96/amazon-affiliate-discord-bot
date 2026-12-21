import { SlashCommandBuilder, PermissionFlagsBits, ChannelType } from 'discord.js';
export const amazonCommand = new SlashCommandBuilder()
  .setName('amazon').setDescription('Generate affiliate links and share Amazon products — no product API required')
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
  .setDMPermission(false)
  .addSubcommand(s => s.setName('post').setDescription('Publish an Amazon product in this channel')
    .addStringOption(o => o.setName('url').setDescription('Full Amazon product URL').setRequired(true).setMaxLength(1500))
    .addStringOption(o => o.setName('title').setDescription('Optional title').setRequired(false).setMaxLength(120))
    .addStringOption(o => o.setName('text').setDescription('Optional description').setRequired(false).setMaxLength(500))
    .addStringOption(o => o.setName('style').setDescription('Post style').setRequired(false).addChoices(
      { name: 'Auto — recommended', value: 'AUTO' },
      { name: 'Button only', value: 'BUTTON' },
      { name: 'Embed', value: 'EMBED' }
    )))
  .addSubcommandGroup(g => g.setName('queue').setDescription('Scheduled Amazon posts')
    .addSubcommand(s => s.setName('manage').setDescription('Open the queue dashboard'))
    .addSubcommand(s => s.setName('import').setDescription('Import multiple Markdown posts from a JSON file')
      .addAttachmentOption(o => o.setName('file').setDescription('JSON queue file').setRequired(true))))
  .addSubcommandGroup(g => g.setName('homepage').setDescription('Recurring Amazon marketplace homepage posts')
    .addSubcommand(s => s.setName('preview').setDescription('Preview current country-specific affiliate homepage links'))
    .addSubcommand(s => s.setName('start').setDescription('Enable or replace the homepage schedule (first post after interval)')
      .addChannelOption(o => o.setName('channel').setDescription('Target channel').addChannelTypes(ChannelType.GuildText).setRequired(true))
      .addIntegerOption(o => o.setName('interval_hours').setDescription('Hours between posts').setMinValue(1).setMaxValue(168).setRequired(true)))
    .addSubcommand(s => s.setName('pause').setDescription('Pause recurring homepage posts'))
    .addSubcommand(s => s.setName('status').setDescription('View homepage schedule status')))
  .addSubcommand(s => s.setName('programs').setDescription('Create and manage Amazon program posts'))
  .addSubcommand(s => s.setName('settings').setDescription('Tracking IDs, OneLink, own posts and member link replies'))
  .addSubcommand(s => s.setName('setup').setDescription('First-time Amazon bot setup'));
