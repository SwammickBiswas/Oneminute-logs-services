import { Inject, Injectable } from '@nestjs/common';
import { DRIZZLE_DB } from '../src/database/database.module';
import { NeonHttpDatabase } from 'drizzle-orm/neon-http';
import * as schema from '../src/database/schema';
import { REDIS_CLIENT } from '../src/infra/redis.module';
import Redis from 'ioredis';
import { Cron } from '@nestjs/schedule';
import { usageRedisKey, VERSION } from '../src/configs';
import { eq } from 'drizzle-orm';

const USAGE_DIRTY_KEY = `oml:usage:dirty:${VERSION}`;

@Injectable()
export class UsageDBSync {
  constructor(
    @Inject(DRIZZLE_DB) private db: NeonHttpDatabase<typeof schema>,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {}
  @Cron('*/5 * * * *')
  async flushUsage() {
    const processingKey = `${USAGE_DIRTY_KEY}:processing:${Date.now()}`;
    const renamed = await this.redis
      .rename(USAGE_DIRTY_KEY, processingKey)
      .catch(() => null);
    if (!renamed) return;
    const userIds = await this.redis.smembers(processingKey);
    let syncedUsers = 0;
    for (const userId of userIds) {
      const usage = await this.redis.hgetall(usageRedisKey(userId));
      if (!usage.events_used) continue;
      await this.db
        .update(schema.usage)
        .set({
          events_used: Number(usage.events_used),
          events_limit: Number(usage.events_limit),
        })
        .where(eq(schema.usage.user_id, userId));
      syncedUsers += 1;
    }
    await this.redis.del(processingKey);
  }
}
