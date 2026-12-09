import { ChannelType, PermissionFlagsBits, type Client } from 'discord.js';
import { ConfigRepository } from '../repositories/ConfigRepository.js';
import { DeliveryRepository } from '../repositories/DeliveryRepository.js';
import { AmazonHomepageRepository, type HomepageSchedule } from '../repositories/AmazonHomepageRepository.js';
import { renderAmazonHomepage } from './AmazonHomepageRenderer.js';

export class AmazonHomepageScheduler {
  private timer?: NodeJS.Timeout;
  private running = false;
  constructor(private client: Client, private config: ConfigRepository, private schedules: AmazonHomepageRepository,
    private deliveries: DeliveryRepository, private allowedGuildId?: string, private now = () => Date.now()) {}
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.tick().catch(() => console.warn(JSON.stringify({ event: 'homepage_tick_failed' }))); }, 60_000);
    this.timer.unref();
  }
  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = undefined; }
  preview(guildId: string): string {
    return renderAmazonHomepage(this.config.getProductMode(guildId), this.config.listMarketplaces(guildId));
  }
  status(guildId: string) { return this.schedules.get(guildId); }
  pause(guildId: string) { this.schedules.pause(guildId); }
  startSchedule(guildId: string, channelId: string, hours: number) {
    this.preview(guildId);
    this.schedules.configure(guildId, channelId, hours, this.now());
  }
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      for (const row of this.schedules.due(this.now())) {
        if (!this.allowedGuildId || row.guild_id === this.allowedGuildId) await this.deliver(row);
      }
    } finally { this.running = false; }
  }
  private async deliver(row: HomepageSchedule): Promise<void> {
    const guildId = row.guild_id;
    const eventId = 'homepage:' + row.generation + ':' + row.next_run_at;
    let reserved = false;
    try {
      const channel = await this.client.channels.fetch(row.channel_id);
      if (!channel || channel.type !== ChannelType.GuildText || channel.guildId !== guildId) {
        this.schedules.finish(row, null, 'CHANNEL_UNAVAILABLE'); return;
      }
      const me = await channel.guild.members.fetchMe();
      if (!channel.permissionsFor(me)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages])) {
        this.schedules.finish(row, null, 'PERMISSION_DENIED'); return;
      }
      if (!this.schedules.isCurrent(row)) return;
      const content = this.preview(guildId);
      reserved = this.deliveries.reserve(guildId,eventId,channel.id,'amazon-homepage');
      if (!reserved) { this.schedules.finish(row, null, 'DELIVERY_UNCONFIRMED'); return; }
      const message = await channel.send({ content, allowedMentions: { parse: [], repliedUser: false }, flags: 4 });
      this.deliveries.sent(guildId,eventId,message.id);
      this.schedules.finish(row,this.now()+row.interval_hours*3_600_000,'SENT');
    } catch {
      if (reserved) this.deliveries.unknown(guildId,eventId);
      this.schedules.finish(row,null,reserved ? 'DELIVERY_UNCONFIRMED' : 'CONFIG_OR_CHANNEL_ERROR');
    }
  }
}
