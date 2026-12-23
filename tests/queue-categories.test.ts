import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChannelType, PermissionFlagsBits } from 'discord.js';
import { ConfigRepository } from '../src/repositories/ConfigRepository.js';
import { AppDatabase } from '../src/persistence/Database.js';
import { AmazonPostQueueRepository } from '../src/repositories/AmazonPostQueueRepository.js';
import { DeliveryRepository } from '../src/repositories/DeliveryRepository.js';
import { AmazonQueueScheduler } from '../src/services/AmazonQueueScheduler.js';
import { parseQueueImportJson } from '../src/services/QueueImportParser.js';
import { hasPriceClaim } from '../src/services/PriceClaimDetector.js';
import { AmazonDiscordController } from '../src/discord/AmazonDiscordController.js';

const GUILD = '222222222222222222';
const OTHER = '999999999999999999';
const CH_A = '333333333333333333';
const CH_B = '444444444444444444';
const HIDDEN = '666666666666666666';
const READ_ONLY = '777777777777777777';
const USER = '555555555555555555';
const url = (n: number) => `https://www.amazon.com/dp/B0${String(n).padStart(8, '0')}`;
const post = (n: number, markdown = `**Post ${n}**\n👉 {affiliate_link}`) => ({ url: url(n), name: `Post ${n}`, markdown });
const items = (from: number, count: number) => Array.from({ length: count }, (_, n) => ({ url: url(from + n), body: `**P${from + n}**`, style: 'MARKDOWN' as const }));

let db: AppDatabase;
let queues: AmazonPostQueueRepository;
beforeEach(() => { db = new AppDatabase(':memory:'); queues = new AmazonPostQueueRepository(db); });
afterEach(() => { db.close(); vi.unstubAllGlobals(); });

describe('upgrade of an existing database', () => {
  it('keeps the queue, its settings and all posts, and can be opened repeatedly', () => {
    const dir = mkdtempSync(join(tmpdir(), 'amazon-queue-'));
    const path = join(dir, 'old.sqlite');
    try {
      const old = new Database(path);
      old.exec(`CREATE TABLE amazon_post_queues (id INTEGER PRIMARY KEY AUTOINCREMENT, guild_id TEXT NOT NULL UNIQUE, channel_id TEXT,
          interval_hours INTEGER NOT NULL DEFAULT 24, enabled INTEGER NOT NULL DEFAULT 0, next_run_at INTEGER,
          created_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE amazon_post_queue_items (id INTEGER PRIMARY KEY AUTOINCREMENT, queue_id INTEGER NOT NULL, position INTEGER NOT NULL,
          url TEXT NOT NULL, title TEXT, body TEXT, style TEXT NOT NULL DEFAULT 'AUTO', state TEXT NOT NULL DEFAULT 'PENDING',
          created_at TEXT NOT NULL, sent_at TEXT);`);
      old.prepare("INSERT INTO amazon_post_queues VALUES(7,?,?,3,1,123456789,'admin','c','u')").run(GUILD, CH_A);
      const add = old.prepare("INSERT INTO amazon_post_queue_items(queue_id,position,url,title,body,style,state,created_at) VALUES(7,?,?,?,?,'MARKDOWN',?,'c')");
      for (let n = 1; n <= 96; n++) add.run(n, url(n), `Post ${n}`, '**x**', n === 1 ? 'SENT' : 'PENDING');
      const itemsBefore = old.prepare('SELECT * FROM amazon_post_queue_items').all();
      old.close();

      for (let open = 0; open < 2; open++) {
        const upgraded = new AppDatabase(path);
        const repo = new AmazonPostQueueRepository(upgraded);
        expect(repo.get(GUILD)).toMatchObject({ id: 7, channel_id: CH_A, interval_hours: 3, enabled: 1, next_run_at: 123456789, created_by: 'admin', name: 'Standard', is_default: 1 });
        expect(upgraded.db.prepare('SELECT * FROM amazon_post_queue_items').all()).toEqual(itemsBefore);
        expect(repo.pending(GUILD)).toHaveLength(95);
        upgraded.close();
      }
      const again = new AppDatabase(path);
      expect(new AmazonPostQueueRepository(again).createCategory(GUILD, 'admin', 'Gaming').id).toBe(8);
      again.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('categories', () => {
  it('keep channel, interval, pause and the 100-post limit separate', () => {
    queues.addMany(GUILD, USER, items(0, 100));
    const gaming = queues.createCategory(GUILD, USER, '  Gaming ');
    expect(gaming).toMatchObject({ name: 'Gaming', enabled: 0, channel_id: null, is_default: 0 });
    queues.addMany(GUILD, USER, items(200, 100), gaming.id);
    expect(() => queues.add(GUILD, USER, { url: url(400) }, gaming.id)).toThrow(/100 pending posts/);
    queues.updateSettings(GUILD, USER, CH_A, 6);
    queues.updateSettings(GUILD, USER, CH_B, 12, gaming.id);
    queues.resume(GUILD, 1000);
    queues.resume(GUILD, 2000, gaming.id);
    queues.pause(GUILD, gaming.id);
    expect(queues.get(GUILD)).toMatchObject({ channel_id: CH_A, interval_hours: 6, enabled: 1 });
    expect(queues.get(GUILD, gaming.id)).toMatchObject({ channel_id: CH_B, interval_hours: 12, enabled: 0 });
  });

  it('rejects duplicate and invalid names and more than 25 categories', () => {
    queues.createCategory(GUILD, USER, 'Anime');
    expect(() => queues.createCategory(GUILD, USER, 'ANIME')).toThrow(/already exists/);
    expect(() => queues.createCategory(GUILD, USER, 'standard')).toThrow(/already exists/);
    for (const bad of ['', '   ', 'x'.repeat(41), 'a\u0007b']) expect(() => queues.createCategory(GUILD, USER, bad)).toThrow(/1 to 40/);
    for (let n = 0; n < 23; n++) queues.createCategory(GUILD, USER, `C${n}`);
    expect(() => queues.createCategory(GUILD, USER, 'one more')).toThrow(/at most 25/);
  });

  it('renames any category but deletes only additional ones, with their posts', () => {
    const anime = queues.createCategory(GUILD, USER, 'Anime');
    queues.add(GUILD, USER, { url: url(1) });
    queues.add(GUILD, USER, { url: url(2) }, anime.id);
    const standard = queues.get(GUILD)!;
    expect(queues.renameCategory(GUILD, standard.id, 'Tech').name).toBe('Tech');
    expect(queues.renameCategory(GUILD, anime.id, 'ANIME').name).toBe('ANIME');
    expect(() => queues.renameCategory(GUILD, anime.id, 'tech')).toThrow(/already exists/);
    expect(() => queues.deleteCategory(GUILD, standard.id)).toThrow(/cannot be deleted/);
    queues.deleteCategory(GUILD, anime.id);
    expect(db.db.prepare('SELECT count(*) n FROM amazon_post_queue_items').get()).toEqual({ n: 1 });
    expect(queues.pending(GUILD)).toHaveLength(1);
  });

  it('never reaches a category of another server', () => {
    const own = queues.createCategory(GUILD, USER, 'Gaming');
    queues.createCategory(OTHER, USER, 'Gaming');
    expect(queues.get(OTHER, own.id)).toBeNull();
    expect(() => queues.add(OTHER, USER, { url: url(1) }, own.id)).toThrow(/no longer exists/);
    expect(() => queues.deleteCategory(OTHER, own.id)).toThrow(/no longer exists/);
    expect(queues.listCategories(OTHER)).toHaveLength(2);
  });

  it('import changes nothing when it does not fit', () => {
    expect(() => queues.importPosts(GUILD, USER, { newName: 'Gaming' }, { channelId: null, intervalHours: 6 }, items(0, 101))).toThrow(/100/);
    expect(queues.findCategory(GUILD, 'Gaming')).toBeNull();
  });

  it('import into a running category reschedules only when the interval changes', () => {
    queues.configure(GUILD, USER, CH_A, 3, 5000);
    const id = queues.get(GUILD)!.id;
    expect(queues.importPosts(GUILD, USER, { queueId: id }, { channelId: CH_A, intervalHours: 3 }, items(0, 1), 1000).next_run_at).toBe(5000);
    expect(queues.importPosts(GUILD, USER, { queueId: id }, { channelId: CH_A, intervalHours: 6 }, items(5, 1), 1000).next_run_at).toBe(1000 + 6 * 3_600_000);
  });
});

describe('import file', () => {
  it('accepts an optional category and still parses files without one', () => {
    expect(parseQueueImportJson(JSON.stringify({ version: 1, posts: [post(1)] })).category).toBeUndefined();
    expect(parseQueueImportJson(JSON.stringify({ category: ' gaming  gear ', posts: [post(1)] })).category).toBe('gaming gear');
    for (const category of [5, null, '', 'x'.repeat(41)]) expect(() => parseQueueImportJson(JSON.stringify({ category, posts: [post(1)] }))).toThrow(/categor/i);
  });

  it('recognises price and discount claims but not product specs', () => {
    for (const text of ['Now only $29', 'für 19,99 €', '30% off today', 'Save 20% now', 'Jetzt -25 %', 'Best price ever', '20 % Rabatt', 'EUR 15']) expect(hasPriceClaim(text), text).toBe(true);
    for (const text of ['A 75% keyboard with hot-swap', '27" 144Hz monitor', '100% cotton', 'without breaking the bank', 'USB 3.2, 10 Gbps', 'Check the current price on Amazon.']) expect(hasPriceClaim(text), text).toBe(false);
  });
});

describe('scheduler', () => {
  function scheduler() {
    const send = { [CH_A]: vi.fn(async () => ({ id: '1' })), [CH_B]: vi.fn(async () => ({ id: '2' })) } as Record<string, ReturnType<typeof vi.fn>>;
    const fetch = vi.fn(async (id: string) => ({
      id, type: ChannelType.GuildText, guildId: GUILD, guild: { members: { fetchMe: async () => ({}) } },
      permissionsFor: () => ({ has: () => true }), send: send[id],
    }));
    const config = { getProductMode: () => 'AFFILIATE', isMarketplaceEnabled: () => true, getTag: () => 'test-20', listMarketplaces: () => [] };
    return { send, fetch, run: new AmazonQueueScheduler({ channels: { fetch } } as any, config as any, queues, new DeliveryRepository(db), () => 10_000) };
  }
  function twoCategories() {
    const gaming = queues.createCategory(GUILD, USER, 'Gaming');
    queues.importPosts(GUILD, USER, { queueId: queues.get(GUILD)!.id }, { channelId: CH_A, intervalHours: 3 }, items(0, 2));
    queues.importPosts(GUILD, USER, { queueId: gaming.id }, { channelId: CH_B, intervalHours: 6 }, items(10, 2));
    return gaming;
  }

  it('publishes each due category in its own channel and rhythm, with disclosure', async () => {
    const gaming = twoCategories(); const s = scheduler();
    queues.resume(GUILD, 1); queues.resume(GUILD, 2, gaming.id);
    await s.run.tick();
    for (const channel of [CH_A, CH_B]) {
      expect(s.send[channel]).toHaveBeenCalledTimes(1);
      expect((s.send[channel].mock.calls[0] as any)[0].content).toContain('#ad · Affiliate link');
    }
    expect(queues.get(GUILD)!.next_run_at).toBe(10_000 + 3 * 3_600_000);
    expect(queues.get(GUILD, gaming.id)!.next_run_at).toBe(10_000 + 6 * 3_600_000);
  });

  it('skips paused categories and survives a broken channel in another one', async () => {
    const gaming = twoCategories(); const s = scheduler();
    queues.resume(GUILD, 2, gaming.id);
    await s.run.tick();
    expect(s.send[CH_A]).not.toHaveBeenCalled(); expect(s.send[CH_B]).toHaveBeenCalledTimes(1);

    queues.resume(GUILD, 1); queues.resume(GUILD, 2, gaming.id);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    s.fetch.mockRejectedValueOnce(new Error('Unknown Channel'));
    await s.run.tick();
    expect(s.send[CH_A]).not.toHaveBeenCalled(); expect(s.send[CH_B]).toHaveBeenCalledTimes(2);
    expect(queues.pending(GUILD)).toHaveLength(2);
  });

  it('Post Next publishes only from the chosen category', async () => {
    const gaming = twoCategories(); const s = scheduler();
    expect(await s.run.runNow(GUILD, gaming.id)).toBe('SENT');
    expect(s.send[CH_A]).not.toHaveBeenCalled(); expect(queues.pending(GUILD, gaming.id)).toHaveLength(1);
  });
});

describe('Discord flow', () => {
  function app(extraChannels: string[] = []) {
    const repo = new ConfigRepository(db);
    repo.saveSetup(GUILD, { productMode: 'AFFILIATE', marketplaces: ['US'], tags: { US: 'test-20' }, oneLinkDeclared: false, channels: [CH_A], linkMode: 'REPLY' }, repo.getGuild(GUILD).revision);
    // CH_B is deliberately not enabled in /amazon setup; HIDDEN is a private channel, READ_ONLY only lets the bot read.
    const allowed = { has: () => true };
    const readable: unknown[] = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory];
    const permissionsFor = (id: string) => id === HIDDEN ? { has: () => false }
      : id === READ_ONLY ? { has: (p: unknown) => (Array.isArray(p) ? p : [p]).every(flag => readable.includes(flag)) } : allowed;
    const channel = (id: string) => ({ id, name: `ch-${id.slice(0, 1)}`, type: ChannelType.GuildText, guildId: GUILD, rawPosition: Number(id.slice(0, 1)), permissionsFor: () => permissionsFor(id),
      guild: { members: { fetchMe: async () => ({}), fetch: async () => ({ permissions: allowed }) } } });
    const client = { user: { id: '101010101010101010' },
      guilds: { fetch: async () => ({ members: { fetchMe: async () => ({}) }, channels: { fetch: async () => new Map([CH_A, CH_B, HIDDEN, READ_ONLY, ...extraChannels].map(id => [id, channel(id)])) } }) },
      channels: { fetch: async (id: string) => {
        if (id === HIDDEN) throw Object.assign(new Error('Missing Access'), { code: 50001 });
        return channel(id);
      } } };
    const scheduler = { runNow: vi.fn(async () => 'SENT') } as any;
    const controller = new AmazonDiscordController(client as any, repo as any, {} as any, GUILD, undefined, queues, scheduler) as any;
    // Serialising runs discord.js' own validation (option counts, label lengths, default selections).
    const view = (payload: any) => ({ content: payload.content as string, rows: (payload.components ?? []).map((row: any) => row.toJSON().components) });
    const base = { guildId: GUILD, user: { id: USER }, memberPermissions: { has: () => true }, deferred: false, replied: false };
    const press = async (customId: string, extra: { values?: string[]; fields?: Record<string, string>; channelId?: string } = {}) => {
      const update = vi.fn(async (_p: any) => undefined), reply = vi.fn(async (_p: any) => undefined), showModal = vi.fn(async (_m: any) => undefined);
      const i: any = { ...base, id: `i${Math.random()}`, customId, channelId: extra.channelId ?? CH_A, values: extra.values, update, reply, showModal,
        fields: { getTextInputValue: (key: string) => extra.fields?.[key] ?? '' },
        isChatInputCommand: () => false, isMessageComponent: () => !extra.fields, isModalSubmit: () => !!extra.fields, isFromMessage: () => true,
        isButton: () => !extra.fields && !extra.values, isStringSelectMenu: () => !!extra.values && !customId.includes(':search:'), isChannelSelectMenu: () => !!extra.values && customId.includes(':search:'),
        deferUpdate: async () => { i.deferred = true; }, editReply: update };
      await controller.handle(i);
      if (showModal.mock.calls.length) return { modal: showModal.mock.calls[0][0].toJSON(), content: '', rows: [] };
      return view((update.mock.calls[0] ?? reply.mock.calls[0])[0]);
    };
    const command = async (sub: string, file?: unknown, name = 'gaming.json') => {
      if (file) vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(file))));
      const reply = vi.fn(async (_p: any) => undefined);
      await controller.handle({ ...base, id: 'imp1', commandName: 'amazon', reply, isChatInputCommand: () => true, isMessageComponent: () => false, isModalSubmit: () => false,
        channelId: CH_A, options: { getSubcommandGroup: () => sub === 'setup' ? null : 'queue', getSubcommand: () => sub, getAttachment: () => ({ size: 10, name, url: 'https://cdn.test/f' }) } });
      return view(reply.mock.calls[0][0]);
    };
    return { press, command, repo, scheduler };
  }
  const find = (view: { rows: any[][] }, id: string) => view.rows.flat().find((c: any) => c.custom_id === id);
  const label = (view: { rows: any[][] }, text: string) => view.rows.flat().find((c: any) => c.label?.includes(text));
  const primary = (view: { rows: any[][] }) => view.rows.flat().filter((c: any) => c.type === 2 && c.style === 1).map((c: any) => c.label);

  it('old file: preview first, then import into the default category', async () => {
    const { press, command } = app();
    const preview = await command('import', { version: 1, interval_hours: 3, posts: [post(1), post(2)] });
    expect(preview.content).toContain('nothing saved yet'); expect(preview.content).toContain('Category: **Standard**'); expect(preview.content).toContain('Interval: **3h**');
    expect(queues.pending(GUILD)).toHaveLength(0);
    const done = await press('amazon:import:imp1:save');
    expect(done.content).toContain('Imported: **2 posts**');
    expect(queues.pending(GUILD)).toHaveLength(2); expect(queues.get(GUILD)!.interval_hours).toBe(3);
    expect((await press('amazon:import:imp1:save')).content).toContain('expired');
    expect(queues.pending(GUILD)).toHaveLength(2);
  });

  it('creates the category from the file on confirmation, with the chosen channel and interval', async () => {
    const { press, command } = app();
    const preview = await command('import', { category: 'Gaming', posts: [post(1), post(2, '**X** now 30% off {affiliate_link}')] });
    expect(preview.content).toContain('**Gaming** (new)'); expect(preview.content).toContain('claims** in post #2');
    await press('amazon:import:imp1:channel', { values: [CH_B] });
    const custom = await press('amazon:import:imp1:custom', { fields: { hours: '5' } });
    expect(custom.content).toContain('Interval: **5h**'); expect(custom.content).toContain(`<#${CH_B}>`);
    expect(queues.findCategory(GUILD, 'gaming')).toBeNull();
    await press('amazon:import:imp1:save');
    const gaming = queues.findCategory(GUILD, 'gaming')!;
    expect(gaming).toMatchObject({ channel_id: CH_B, interval_hours: 5, enabled: 0 });
    expect(queues.pending(GUILD, gaming.id)).toHaveLength(2); expect(queues.pending(GUILD)).toHaveLength(0);
  });

  it('blocks a full category, and a new one can be chosen instead', async () => {
    queues.addMany(GUILD, USER, items(0, 96));
    const { press, command } = app();
    const preview = await command('import', { version: 1, posts: Array.from({ length: 10 }, (_, n) => post(200 + n)) });
    expect(preview.content).toContain('Too many posts'); expect(find(preview, 'amazon:import:imp1:save').disabled).toBe(true);
    const moved = await press('amazon:import:imp1:newcategory', { fields: { name: 'Anime' } });
    expect(find(moved, 'amazon:import:imp1:save').disabled).toBe(false);
    await press('amazon:import:imp1:save');
    expect(queues.pending(GUILD, queues.findCategory(GUILD, 'Anime')!.id)).toHaveLength(10);
  });

  it('cancel saves nothing', async () => {
    const { press, command } = app();
    await command('import', { category: 'Gaming', posts: [post(1)] });
    await press('amazon:import:imp1:cancel');
    expect(queues.findCategory(GUILD, 'Gaming')).toBeNull(); expect(queues.pending(GUILD)).toHaveLength(0);
  });

  it('a new category is set up in three steps and ends in the dashboard', async () => {
    const { press, command } = app();
    expect((await command('manage')).content).toContain('Standard');
    expect((await press('amazon:queue:category:new')).modal).toMatchObject({ custom_id: 'amazon:queue:category:new', title: 'New category · Step 1 of 3' });
    const channelStep = await press('amazon:queue:category:new', { fields: { name: 'Anime' } });
    const id = queues.findCategory(GUILD, 'Anime')!.id;
    expect(channelStep.content).toContain('Step 2 of 3'); expect(label(channelStep, 'Continue').disabled).toBe(true);
    const picked = await press(`amazon:queue:channel:pick:${id}-new-0`, { values: [CH_B] });
    expect(picked.content).toContain(`Selected: <#${CH_B}>`); expect(label(picked, 'Continue').disabled).toBe(false);
    const intervalStep = await press(label(picked, 'Continue').custom_id);
    expect(intervalStep.content).toContain('Step 3 of 3');
    await press(`amazon:queue:interval:h12:${id}-new`);
    expect((await press(`amazon:queue:interval:custom:${id}-new`)).modal.custom_id).toBe(`amazon:queue:interval:custom:${id}-new`);
    expect((await press(`amazon:queue:interval:custom:${id}-new`, { fields: { hours: '5' } })).content).toContain('every **5h**');
    const done = await press(`amazon:queue:interval:done:${id}-new`);
    expect(done.content).toContain('Category ready'); expect(done.content).toContain('Anime');
    expect(queues.get(GUILD, id)).toMatchObject({ channel_id: CH_B, interval_hours: 5, enabled: 0 });
    expect(queues.get(GUILD)).toMatchObject({ channel_id: null, interval_hours: 24, enabled: 0 });
  });

  it('the dashboard highlights only the next useful button', async () => {
    const { press, command, scheduler } = app();
    const home = await command('manage'); const id = queues.get(GUILD)!.id;
    expect(primary(home)).toEqual(['📍 Channel']); expect(label(home, 'Start').disabled).toBe(true); expect(label(home, 'Post Now').disabled).toBe(true);
    await press(`amazon:queue:channel:pick:${id}-edit-0`, { values: [CH_B] });
    expect(primary(await press(`amazon:queue:channel:done:${id}-edit-0`))).toEqual(['➕ Add Post']);
    queues.add(GUILD, USER, { url: url(1) });
    const ready = await press(`amazon:queue:dashboard:refresh:${id}`);
    expect(primary(ready)).toEqual(['▶ Start']);
    expect((await press(`amazon:queue:dashboard:next:${id}`)).content).toContain(`Published in <#${CH_B}>`);
    expect(scheduler.runNow).toHaveBeenCalledWith(GUILD, id);
    const running = await press(`amazon:queue:dashboard:toggle:${id}`);
    expect(running.content).toContain('**Running**'); expect(primary(running)).toEqual([]);
  });

  it('renames and deletes a category under More', async () => {
    const { press } = app();
    const id = queues.createCategory(GUILD, USER, 'Anime').id; queues.add(GUILD, USER, { url: url(1) }, id);
    expect(label(await press(`amazon:queue:dashboard:more:${id}`), 'Delete').disabled).toBe(false);
    expect(label(await press(`amazon:queue:dashboard:more:${queues.get(GUILD)!.id}`), 'Delete').disabled).toBe(true);
    expect((await press(`amazon:queue:category:rename:${id}`, { fields: { name: 'Manga' } })).content).toContain('Manga');
    expect((await press(`amazon:queue:dashboard:view:${id}`)).content).toContain('**1** posts waiting');
    expect((await press(`amazon:queue:category:delete:${id}`)).content).toContain('**1 pending posts**');
    expect(queues.get(GUILD, id)).not.toBeNull();
    expect((await press(`amazon:queue:category:confirmdelete:${id}`)).content).toContain('Standard');
    expect(queues.get(GUILD, id)).toBeNull();
    expect((await press(`amazon:queue:dashboard:refresh:${id}`)).content).toContain('no longer exists');
  });

  it('shows every channel, marks locked ones and explains the missing permissions', async () => {
    const { press, repo, scheduler } = app();
    const id = queues.getOrCreate(GUILD, USER).id;
    const view = await press(`amazon:queue:channel:open:${id}-edit`);
    expect(find(view, `amazon:queue:channel:pick:${id}-edit-0`).options.map((o: any) => o.label)).toEqual(['# ch-3', '# ch-4', '🔒 ch-6', '🔒 ch-7']);
    const readOnly = await press(`amazon:queue:channel:pick:${id}-edit-0`, { values: [READ_ONLY] });
    expect(readOnly.content).toContain('Missing: **Send Messages, Embed Links**'); expect(readOnly.content).toContain('Edit Channel → Permissions'); expect(readOnly.content).toContain('<@101010101010101010>');
    expect((await press(`amazon:queue:channel:here:${id}-edit-0`, { channelId: HIDDEN })).content).toContain('Missing: **View Channel**');
    expect(queues.get(GUILD, id)!.channel_id).toBeNull();
    await press(`amazon:queue:channel:here:${id}-edit-0`, { channelId: CH_B });
    expect(queues.get(GUILD, id)!.channel_id).toBe(CH_B); expect(repo.isLinkChannel(GUILD, CH_B)).toBe(false);
    // Losing access later must not cost a post: neither Start nor Post Now touch the queue.
    queues.updateSettings(GUILD, USER, READ_ONLY, 24); queues.add(GUILD, USER, { url: url(1) });
    for (const action of ['toggle', 'next']) expect((await press(`amazon:queue:dashboard:${action}:${id}`)).content).toContain('has no access');
    expect(scheduler.runNow).not.toHaveBeenCalled(); expect(queues.get(GUILD, id)!.enabled).toBe(0); expect(queues.pending(GUILD)).toHaveLength(1);
  });

  it('large servers: opens the page of the current channel and pages through all others', async () => {
    const { press, command } = app(Array.from({ length: 60 }, (_, n) => `8${String(n).padStart(17, '0')}`));
    const id = queues.getOrCreate(GUILD, USER).id;
    const last = `8${'59'.padStart(17, '0')}`;
    const view = await press(`amazon:queue:channel:open:${id}-edit`, { channelId: last });
    const menu = (v: any) => v.rows.flat().find((c: any) => c.custom_id?.includes(':channel:pick:'));
    expect(menu(view).placeholder).toContain('page 3 of 3'); expect(menu(view).options.some((o: any) => o.value === last)).toBe(true);
    const seen = new Set<string>();
    for (const page of [0, 1, 2]) for (const o of menu(await press(`amazon:queue:channel:page:${id}-edit-${page}`)).options) seen.add(o.value);
    expect(seen.size).toBe(64);
    expect((await press(`amazon:queue:channel:search:${id}-edit-0`, { values: [last] })).content).toContain(`Selected: <#${last}>`);
    const preview = await command('import', { category: 'Anime', posts: [post(1)] });
    expect(preview.rows).toHaveLength(5);
    expect(find(await press('amazon:import:imp1:channel_next'), 'amazon:import:imp1:channel').placeholder).toContain('page 2 of 3');
  });

  it('import can use the current channel', async () => {
    const { press, command } = app();
    await command('import', { category: 'Anime', posts: [post(1)] });
    expect((await press('amazon:import:imp1:here', { channelId: CH_B })).content).toContain(`Channel: <#${CH_B}>`);
    await press('amazon:import:imp1:save');
    expect(queues.findCategory(GUILD, 'Anime')!.channel_id).toBe(CH_B);
  });

  it('setup: choosing never jumps ahead, every step has Continue, and only needed steps appear', async () => {
    const { press, command, repo } = app();
    const run = (action: string, extra = {}) => press(`amazon:setup:imp1:${action}`, extra);
    const isStep = (view: any, n: number, of: number) => { expect(view.content).toContain(`Step ${n} of ${of}**`); expect(view.content.length).toBeLessThan(2000); expect(label(view, n === of ? 'Save' : 'Continue')).toBeDefined(); return view; };
    isStep(await command('setup'), 1, 7);
    isStep(await run('mode', { values: ['BASIC'] }), 1, 5);
    isStep(await run('mode', { values: ['AFFILIATE'] }), 1, 7);
    isStep(await run('next_mode'), 2, 7);
    isStep(await run('marketplaces', { values: ['US', 'DE'] }), 2, 7);
    const tags = isStep(await run('next_marketplaces'), 3, 7);
    expect(tags.content).toContain('Amazon.de: _missing_'); expect(label(tags, 'Continue').disabled).toBe(true);
    expect((await run('next_tags')).content).toContain('every store first');
    expect(label(isStep(await run('tags', { fields: { US: 'test-20', DE: 'test-21' } }), 3, 7), 'Continue').disabled).toBe(false);
    isStep(await run('next_tags'), 4, 7); isStep(await run('onelink', { values: ['YES'] }), 4, 7);
    isStep(await run('next_onelink'), 5, 7); isStep(await run('behavior', { values: ['REPLY'] }), 5, 7);
    isStep(await run('next_behavior'), 6, 7);
    expect((await run('channels', { values: [READ_ONLY] })).content).toContain('has no access');
    expect(isStep(await run('current_channel', { channelId: CH_B }), 6, 7).content).toContain(`<#${CH_B}>`);
    isStep(await run('next_channels'), 7, 7);
    isStep(await run('back_review'), 6, 7);
    expect((await run('back_review')).content).toContain('no longer current');
    await run('next_channels');
    const saved = await run('save');
    expect(saved.content).toContain('Setup saved'); expect(primary(saved)).toEqual(['📁 Create Category']);
    expect(repo.isLinkChannel(GUILD, CH_B)).toBe(true); expect(repo.getTag(GUILD, 'DE')).toBe('test-21');
  });

  it('first setup: nothing is preselected, and silent mode needs no channel', async () => {
    const { press, command, repo } = app();
    db.db.exec('DELETE FROM marketplace_configs; DELETE FROM link_channels; DELETE FROM guild_configs;');
    const run = (action: string, extra = {}) => press(`amazon:setup:imp1:${action}`, extra);
    expect(label(await command('setup'), 'Continue').disabled).toBe(true);
    await run('mode', { values: ['BASIC'] });
    expect(label(await run('next_mode'), 'Continue').disabled).toBe(true);
    await run('marketplaces', { values: ['US'] });
    expect((await run('next_marketplaces')).content).toContain('Step 3 of 4');
    expect((await run('next_behavior')).content).toContain('Is everything correct?');
    await run('save');
    expect(repo.getGuild(GUILD)).toMatchObject({ product_mode: 'BASIC', link_mode: 'OFF' }); expect(repo.listLinkChannels(GUILD)).toEqual([]);
    expect(repo.isMarketplaceEnabled(GUILD, 'US')).toBe(true);
  });

  it('a post needs only a link: empty text uses the automatic copy', async () => {
    const { press } = app(); const id = queues.getOrCreate(GUILD, USER).id;
    const { modal } = await press(`amazon:queue:dashboard:add:${id}`);
    expect((await press(modal.custom_id, { fields: { url: url(1), body: '', name: 'Mouse' } })).content).toContain('Mouse');
    expect((await press(modal.custom_id.replace(':details', ':save'))).content).toContain('Post added');
    expect(queues.pending(GUILD)[0]).toMatchObject({ style: 'AUTO', body: null, title: 'Mouse' });
  });

  it('new post editor saves into the selected category; old buttons without category use the default', async () => {
    const { press } = app();
    const id = queues.createCategory(GUILD, USER, 'Gaming').id;
    for (const [button, target] of [[`amazon:queue:dashboard:add:${id}`, id], ['amazon:queue:dashboard:add', undefined]] as const) {
      const { modal } = await press(button);
      const preview = await press(modal.custom_id, { fields: { url: url(1), body: '**X** {affiliate_link}', name: 'X' } });
      expect(preview.content).toContain('Preview');
      await press(modal.custom_id.replace(':details', ':save'));
      expect(queues.pending(GUILD, target)).toHaveLength(1);
    }
  });
});
