import { describe, it, expect, vi } from 'vitest';
import { ChannelType } from 'discord.js';
import { AppDatabase } from '../src/persistence/Database.js';
import { ConfigRepository } from '../src/repositories/ConfigRepository.js';
import { DeliveryRepository } from '../src/repositories/DeliveryRepository.js';
import { AmazonHomepageRepository } from '../src/repositories/AmazonHomepageRepository.js';
import { AmazonHomepageScheduler } from '../src/services/AmazonHomepageScheduler.js';
import { renderAmazonHomepage } from '../src/services/AmazonHomepageRenderer.js';
import { MARKETPLACES, type MarketplaceCode } from '../src/domain/amazon.js';
import { AmazonUrlParser } from '../src/services/AmazonUrlParser.js';

const G = '123456789012345678', C = '234567890123456789';
const keys = Object.keys(MARKETPLACES) as MarketplaceCode[];
const tags = Object.fromEntries(keys.map(k => [k, 'example-' + k.toLowerCase() + '-21']));
function fixture() {
  const db = new AppDatabase(':memory:');
  const config = new ConfigRepository(db);
  config.saveSetup(G,{ productMode:'AFFILIATE', marketplaces:keys, tags, oneLinkDeclared:false, channels:[C], linkMode:'OFF' },config.getGuild(G).revision);
  const schedules = new AmazonHomepageRepository(db);
  const deliveries = new DeliveryRepository(db);
  let now = 1000;
  const send = vi.fn(async (_payload: unknown) => ({ id: 'message' }));
  const channel = { type:ChannelType.GuildText, guildId:G, id:C, guild:{members:{fetchMe:async()=>({})}}, permissionsFor:()=>({has:()=>true}), send };
  const client = { channels:{fetch:async()=>channel} } as any;
  const scheduler = new AmazonHomepageScheduler(client,config,schedules,deliveries,G,()=>now);
  return { db,config,schedules,deliveries,scheduler,send,advance:()=>{now+=3_600_000;} };
}
describe('homepage posts', () => {
  it('uses the exact enabled marketplace IDs and homepage URLs, never product links', () => {
    const x = fixture();
    try {
      const content = x.scheduler.preview(G);
      for (const key of keys) {
        expect(content).toContain('https://www.'+MARKETPLACES[key].domain+'/?tag='+tags[key]);
        expect(new AmazonUrlParser().parse('https://www.'+MARKETPLACES[key].domain+'/dp/B0ABCDEF12').marketplace).toBe(key);
      }
      expect(content).toContain('#ad'); expect(content).not.toContain('/dp/');
      expect(renderAmazonHomepage('AFFILIATE',x.config.listMarketplaces(G).filter(m=>m.marketplace==='DE'))).not.toContain('amazon.com');
      expect(()=>renderAmazonHomepage('BASIC',x.config.listMarketplaces(G))).toThrow();
    } finally { x.db.close(); }
  });
  it('publishes independently of product queue, uses changed IDs, and pauses cleanly', async () => {
    const x = fixture();
    try {
      x.scheduler.startSchedule(G,C,1);
      await x.scheduler.tick(); expect(x.send).not.toHaveBeenCalled();
      x.config.setMarketplace(G,'DE','changed-21');
      x.advance(); await x.scheduler.tick(); await x.scheduler.tick();
      expect(x.send).toHaveBeenCalledTimes(1);
      expect(x.send.mock.calls[0][0]).toMatchObject({content:expect.stringContaining('tag=changed-21')});
      expect(x.schedules.get(G)?.last_result).toBe('SENT');
      x.scheduler.pause(G); x.advance(); await x.scheduler.tick();
      expect(x.send).toHaveBeenCalledTimes(1);
    } finally { x.db.close(); }
  });
  it('pauses on an uncertain send instead of retrying', async () => {
    const x = fixture();
    try {
      x.send.mockRejectedValueOnce(new Error('timeout'));
      x.scheduler.startSchedule(G,C,1); x.advance(); await x.scheduler.tick();
      expect(x.schedules.get(G)?.enabled).toBe(0);
      expect(x.schedules.get(G)?.last_result).toBe('DELIVERY_UNCONFIRMED');
      x.advance(); await x.scheduler.tick(); expect(x.send).toHaveBeenCalledTimes(1);
    } finally { x.db.close(); }
  });
  it('does not overwrite a newer schedule with an old completion', () => {
    const x = fixture();
    try {
      x.scheduler.startSchedule(G,C,1); const old=x.schedules.get(G)!;
      x.scheduler.startSchedule(G,C,2);
      x.schedules.finish(old,null,'DELIVERY_UNCONFIRMED');
      expect(x.schedules.get(G)?.interval_hours).toBe(2);
      expect(x.schedules.get(G)?.enabled).toBe(1);
    } finally { x.db.close(); }
  });
});
