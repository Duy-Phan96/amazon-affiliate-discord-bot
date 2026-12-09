import { AppDatabase } from '../persistence/Database.js';
import { UserInputError } from '../services/SetupValidation.js';

export interface HomepageSchedule {
  guild_id: string; channel_id: string; interval_hours: number;
  enabled: number; next_run_at: number | null; generation: number; last_result: string;
}

export class AmazonHomepageRepository {
  constructor(private database: AppDatabase) {}
  get(guildId: string): HomepageSchedule | null {
    return (this.database.db.prepare('SELECT * FROM amazon_homepage_schedules WHERE guild_id=?').get(guildId) as HomepageSchedule | undefined) ?? null;
  }
  configure(guildId: string, channelId: string, hours: number, now: number): void {
    if (!Number.isInteger(hours) || hours < 1 || hours > 168) throw new UserInputError('Choose a whole-hour interval from 1 to 168.');
    this.database.db.prepare(`INSERT INTO amazon_homepage_schedules(guild_id,channel_id,interval_hours,enabled,next_run_at)
      VALUES(?,?,?,1,?) ON CONFLICT(guild_id) DO UPDATE SET channel_id=excluded.channel_id,
      interval_hours=excluded.interval_hours, enabled=1, next_run_at=excluded.next_run_at,
      generation=amazon_homepage_schedules.generation+1,last_result='WAITING'`).run(guildId,channelId,hours,now+hours*3_600_000);
  }
  pause(guildId: string): void {
    this.database.db.prepare("UPDATE amazon_homepage_schedules SET enabled=0,next_run_at=NULL,generation=generation+1,last_result='PAUSED' WHERE guild_id=?").run(guildId);
  }
  due(now: number): HomepageSchedule[] {
    return this.database.db.prepare('SELECT * FROM amazon_homepage_schedules WHERE enabled=1 AND next_run_at<=? ORDER BY next_run_at').all(now) as HomepageSchedule[];
  }
  isCurrent(row: HomepageSchedule): boolean {
    const current = this.get(row.guild_id);
    return !!current && current.enabled === 1 && current.generation === row.generation && current.next_run_at === row.next_run_at;
  }
  finish(row: HomepageSchedule, next: number | null, result: string): void {
    this.database.db.prepare('UPDATE amazon_homepage_schedules SET enabled=?,next_run_at=?,last_result=? WHERE guild_id=? AND generation=? AND next_run_at=? AND enabled=1')
      .run(next === null ? 0 : 1,next,result,row.guild_id,row.generation,row.next_run_at);
  }
}
