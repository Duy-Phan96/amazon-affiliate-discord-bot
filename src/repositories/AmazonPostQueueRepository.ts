import { AppDatabase } from '../persistence/Database.js';
import { UserInputError } from '../services/SetupValidation.js';
import { DEFAULT_CATEGORY_NAME, MAX_CATEGORIES, MAX_PENDING_PER_CATEGORY, categoryKey, normalizeCategoryName } from '../domain/queueCategory.js';

export type QueueItemStyle = 'AUTO' | 'BUTTON' | 'EMBED' | 'MARKDOWN';
export type QueueItemState = 'PENDING' | 'SENT' | 'SKIPPED' | 'UNKNOWN';

/** One queue is one category. Every server has one default category. */
export interface AmazonQueueRow {
  id: number;
  guild_id: string;
  channel_id: string | null;
  interval_hours: number;
  enabled: number;
  next_run_at: number | null;
  created_by: string;
  created_at: string;
  updated_at: string;
  name: string;
  name_key: string;
  is_default: number;
}
export type AmazonCategoryRow = AmazonQueueRow & { pending: number };
export interface QueueItemInput { url: string; title?: string | null; body?: string | null; style?: QueueItemStyle }

export interface AmazonQueueItemRow {
  id: number;
  queue_id: number;
  position: number;
  url: string;
  title: string | null;
  body: string | null;
  style: QueueItemStyle;
  state: QueueItemState;
  created_at: string;
  sent_at: string | null;
}

export class AmazonPostQueueRepository {
  constructor(private database: AppDatabase) {}

  /** Without queueId: the default category, created on first use. With queueId: that category of this server. */
  getOrCreate(guildId: string, createdBy: string, queueId?: number): AmazonQueueRow {
    if (queueId !== undefined) return this.require(guildId, queueId);
    const existing = this.get(guildId);
    if (existing) return existing;
    const now = new Date().toISOString();
    const result = this.database.db.prepare(
      'INSERT INTO amazon_post_queues(guild_id,channel_id,interval_hours,enabled,next_run_at,created_by,created_at,updated_at,name,name_key,is_default) VALUES(?,NULL,24,0,NULL,?,?,?,?,?,1)'
    ).run(guildId, createdBy, now, now, DEFAULT_CATEGORY_NAME, categoryKey(DEFAULT_CATEGORY_NAME));
    return this.getById(Number(result.lastInsertRowid));
  }

  get(guildId: string, queueId?: number): AmazonQueueRow | null {
    const row = queueId === undefined
      ? this.database.db.prepare('SELECT * FROM amazon_post_queues WHERE guild_id=? AND is_default=1').get(guildId)
      : this.database.db.prepare('SELECT * FROM amazon_post_queues WHERE guild_id=? AND id=?').get(guildId, queueId);
    return (row as AmazonQueueRow | undefined) ?? null;
  }

  private require(guildId: string, queueId?: number): AmazonQueueRow {
    const queue = this.get(guildId, queueId);
    if (!queue) throw new UserInputError(queueId === undefined ? 'No Amazon queue exists yet.' : 'This category no longer exists. Open /amazon queue manage again.');
    return queue;
  }

  private getById(id: number): AmazonQueueRow {
    const row = this.database.db.prepare('SELECT * FROM amazon_post_queues WHERE id=?').get(id) as AmazonQueueRow | undefined;
    if (!row) throw new Error('Queue not found');
    return row;
  }

  listCategories(guildId: string): AmazonCategoryRow[] {
    return this.database.db.prepare(
      "SELECT q.*,(SELECT count(*) FROM amazon_post_queue_items i WHERE i.queue_id=q.id AND i.state='PENDING') AS pending FROM amazon_post_queues q WHERE q.guild_id=? ORDER BY q.is_default DESC,q.name_key"
    ).all(guildId) as AmazonCategoryRow[];
  }

  findCategory(guildId: string, name: string): AmazonQueueRow | null {
    return (this.database.db.prepare('SELECT * FROM amazon_post_queues WHERE guild_id=? AND name_key=?').get(guildId, categoryKey(normalizeCategoryName(name))) as AmazonQueueRow | undefined) ?? null;
  }

  /** New categories start paused and without a channel. */
  createCategory(guildId: string, createdBy: string, rawName: string): AmazonQueueRow {
    const name = normalizeCategoryName(rawName);
    return this.database.db.transaction(() => {
      this.getOrCreate(guildId, createdBy);
      if (this.findCategory(guildId, name)) throw new UserInputError('A category with this name already exists.');
      if (this.listCategories(guildId).length >= MAX_CATEGORIES) throw new UserInputError(`A server can have at most ${MAX_CATEGORIES} categories.`);
      const now = new Date().toISOString();
      const result = this.database.db.prepare(
        'INSERT INTO amazon_post_queues(guild_id,channel_id,interval_hours,enabled,next_run_at,created_by,created_at,updated_at,name,name_key,is_default) VALUES(?,NULL,24,0,NULL,?,?,?,?,?,0)'
      ).run(guildId, createdBy, now, now, name, categoryKey(name));
      return this.getById(Number(result.lastInsertRowid));
    })();
  }

  renameCategory(guildId: string, queueId: number, rawName: string): AmazonQueueRow {
    const name = normalizeCategoryName(rawName);
    const queue = this.require(guildId, queueId);
    const other = this.findCategory(guildId, name);
    if (other && other.id !== queue.id) throw new UserInputError('A category with this name already exists.');
    this.database.db.prepare('UPDATE amazon_post_queues SET name=?,name_key=?,updated_at=? WHERE id=?')
      .run(name, categoryKey(name), new Date().toISOString(), queue.id);
    return this.getById(queue.id);
  }

  /** Removes the category with all of its posts. Published Discord messages and delivery records are not touched. */
  deleteCategory(guildId: string, queueId: number): void {
    const queue = this.require(guildId, queueId);
    if (queue.is_default) throw new UserInputError('The default category cannot be deleted. You can rename or pause it.');
    this.database.db.transaction(() => {
      this.database.db.prepare('DELETE FROM amazon_post_queue_items WHERE queue_id=?').run(queue.id);
      this.database.db.prepare('DELETE FROM amazon_post_queues WHERE id=?').run(queue.id);
    })();
  }

  /** Creates the category if needed, adds all posts and applies channel/interval, or changes nothing at all. */
  importPosts(guildId: string, createdBy: string, target: { queueId: number } | { newName: string }, settings: { channelId: string | null; intervalHours: number }, inputs: QueueItemInput[], now = Date.now()): AmazonQueueRow {
    return this.database.db.transaction(() => {
      const before = 'queueId' in target ? this.require(guildId, target.queueId) : this.createCategory(guildId, createdBy, target.newName);
      this.addMany(guildId, createdBy, inputs, before.id);
      const queue = this.updateSettings(guildId, createdBy, settings.channelId, settings.intervalHours, before.id);
      if (queue.enabled && before.interval_hours !== queue.interval_hours) {
        this.scheduleNext(queue.id, now + queue.interval_hours * 60 * 60 * 1000, true);
      }
      return this.getById(queue.id);
    })();
  }

  configure(guildId: string, createdBy: string, channelId: string, intervalHours: number, startAt: number): AmazonQueueRow {
    this.validateInterval(intervalHours);
    const queue = this.getOrCreate(guildId, createdBy);
    this.database.db.prepare(
      'UPDATE amazon_post_queues SET channel_id=?,interval_hours=?,enabled=1,next_run_at=?,updated_at=? WHERE id=?'
    ).run(channelId, intervalHours, startAt, new Date().toISOString(), queue.id);
    return this.getById(queue.id);
  }

  pause(guildId: string, queueId?: number): AmazonQueueRow {
    const queue = this.require(guildId, queueId);
    this.database.db.prepare('UPDATE amazon_post_queues SET enabled=0,updated_at=? WHERE id=?')
      .run(new Date().toISOString(), queue.id);
    return this.getById(queue.id);
  }

  resume(guildId: string, nextRunAt: number, queueId?: number): AmazonQueueRow {
    const queue = this.get(guildId, queueId);
    if (!queue || !queue.channel_id) throw new UserInputError('Choose a posting channel in Queue Settings first.');
    this.database.db.prepare('UPDATE amazon_post_queues SET enabled=1,next_run_at=?,updated_at=? WHERE id=?')
      .run(nextRunAt, new Date().toISOString(), queue.id);
    return this.getById(queue.id);
  }

  updateSettings(guildId: string, createdBy: string, channelId: string | null, intervalHours: number, queueId?: number): AmazonQueueRow {
    this.validateInterval(intervalHours);
    const queue = this.getOrCreate(guildId, createdBy, queueId);
    this.database.db.prepare(
      'UPDATE amazon_post_queues SET channel_id=?,interval_hours=?,updated_at=? WHERE id=?'
    ).run(channelId, intervalHours, new Date().toISOString(), queue.id);
    return this.getById(queue.id);
  }

  private validateInterval(intervalHours: number): void {
    if (!Number.isInteger(intervalHours) || intervalHours < 1 || intervalHours > 168) {
      throw new UserInputError('Queue interval must be a whole number from 1 to 168 hours.');
    }
  }

  scheduleNext(queueId: number, nextRunAt: number | null, enabled: boolean): void {
    this.database.db.prepare('UPDATE amazon_post_queues SET next_run_at=?,enabled=?,updated_at=? WHERE id=?')
      .run(nextRunAt, enabled ? 1 : 0, new Date().toISOString(), queueId);
  }

  add(guildId: string, createdBy: string, input: QueueItemInput, queueId?: number): AmazonQueueItemRow {
    const queue = this.getOrCreate(guildId, createdBy, queueId);
    const count = (this.database.db.prepare("SELECT count(*) n FROM amazon_post_queue_items WHERE queue_id=? AND state='PENDING'").get(queue.id) as {n:number}).n;
    if (count >= MAX_PENDING_PER_CATEGORY) throw new UserInputError('A category can hold at most 100 pending posts.');
    const position = ((this.database.db.prepare('SELECT coalesce(max(position),0) p FROM amazon_post_queue_items WHERE queue_id=?').get(queue.id) as {p:number}).p ?? 0) + 1;
    const now = new Date().toISOString();
    const result = this.database.db.prepare(
      "INSERT INTO amazon_post_queue_items(queue_id,position,url,title,body,style,state,created_at,sent_at) VALUES(?,?,?,?,?,?,'PENDING',?,NULL)"
    ).run(queue.id, position, input.url, input.title?.trim() || null, input.body?.trim() || null, input.style ?? 'AUTO', now);
    return this.getItem(guildId, Number(result.lastInsertRowid));
  }

  addMany(guildId: string, createdBy: string, inputs: QueueItemInput[], queueId?: number): AmazonQueueItemRow[] {
    const existing = this.pending(guildId, queueId).length;
    if (existing + inputs.length > MAX_PENDING_PER_CATEGORY) throw new UserInputError(`Import would exceed the limit of 100 pending posts per category. Current pending: ${existing}.`);
    return this.database.db.transaction(() => inputs.map(input => this.add(guildId, createdBy, input, queueId)))();
  }

  list(guildId: string, queueId?: number): AmazonQueueItemRow[] {
    const queue = this.get(guildId, queueId);
    if (!queue) return [];
    return this.database.db.prepare('SELECT * FROM amazon_post_queue_items WHERE queue_id=? ORDER BY position,id').all(queue.id) as AmazonQueueItemRow[];
  }

  pending(guildId: string, queueId?: number): AmazonQueueItemRow[] {
    return this.list(guildId, queueId).filter(row => row.state === 'PENDING');
  }

  nextPendingByQueueId(queueId: number): AmazonQueueItemRow | null {
    return (this.database.db.prepare("SELECT * FROM amazon_post_queue_items WHERE queue_id=? AND state='PENDING' ORDER BY position,id LIMIT 1").get(queueId) as AmazonQueueItemRow | undefined) ?? null;
  }

  dueQueues(now: number): AmazonQueueRow[] {
    return this.database.db.prepare('SELECT * FROM amazon_post_queues WHERE enabled=1 AND next_run_at IS NOT NULL AND next_run_at<=? ORDER BY next_run_at,id').all(now) as AmazonQueueRow[];
  }

  markSent(itemId: number): void {
    this.database.db.prepare("UPDATE amazon_post_queue_items SET state='SENT',sent_at=? WHERE id=?").run(new Date().toISOString(), itemId);
  }

  markUnknown(itemId: number): void {
    this.database.db.prepare("UPDATE amazon_post_queue_items SET state='UNKNOWN' WHERE id=?").run(itemId);
  }

  update(
    guildId: string,
    itemId: number,
    input: { url?: string; title?: string | null; body?: string | null; style?: QueueItemStyle },
  ): AmazonQueueItemRow {
    const item = this.getItem(guildId, itemId);
    if (item.state !== 'PENDING') throw new UserInputError('Only pending queue items can be edited.');
    const url = input.url === undefined ? item.url : input.url.trim();
    const title = input.title === undefined ? item.title : input.title?.trim() || null;
    const body = input.body === undefined ? item.body : input.body?.trim() || null;
    const style = input.style ?? item.style;
    this.database.db.prepare(
      'UPDATE amazon_post_queue_items SET url=?,title=?,body=?,style=? WHERE id=?'
    ).run(url, title, body, style, item.id);
    return this.getItem(guildId, item.id);
  }

  skip(guildId: string, itemId: number): void {
    const item = this.getItem(guildId, itemId);
    if (item.state !== 'PENDING') throw new UserInputError('Only pending queue items can be skipped.');
    this.database.db.prepare("UPDATE amazon_post_queue_items SET state='SKIPPED' WHERE id=?").run(item.id);
  }

  remove(guildId: string, itemId: number): void {
    const item = this.getItem(guildId, itemId);
    if (item.state !== 'PENDING') throw new UserInputError('Only pending queue items can be removed.');
    this.database.db.prepare('DELETE FROM amazon_post_queue_items WHERE id=?').run(item.id);
  }

  getItem(guildId: string, itemId: number): AmazonQueueItemRow {
    const row = this.database.db.prepare(
      'SELECT i.* FROM amazon_post_queue_items i JOIN amazon_post_queues q ON q.id=i.queue_id WHERE q.guild_id=? AND i.id=?'
    ).get(guildId, itemId) as AmazonQueueItemRow | undefined;
    if (!row) throw new UserInputError('Queue item not found.');
    return row;
  }
}
