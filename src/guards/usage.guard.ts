import {
  CanActivate,
  ExecutionContext,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { DRIZZLE_DB } from '../database/database.module';
import { NeonHttpDatabase } from 'drizzle-orm/neon-http';
import * as schema from '../database/schema';
import { REDIS_CLIENT } from '../infra/redis.module';
import { Redis } from 'ioredis';
import {
  hardLockRedisKey,
  PLAN_DEFAULTS,
  PLAN_LRU_TTL_MS,
  PLAN_REDIS_TTL_SEC,
  PlanTier,
  usageRedisKey,
} from '../configs';
import { LRUCache } from 'lru-cache/raw';
import { eq } from 'drizzle-orm';

export type CachedUsage = {
  events_used: number;
  events_limit: number;
};

export type CachedPlan = {
  name: PlanTier;
};

export const planCache = new LRUCache<string, CachedPlan>({
  max: 50_000,
  ttl: PLAN_LRU_TTL_MS,
  updateAgeOnGet: true,
  allowStale: false,
});

export const usageCache = new LRUCache<string, CachedUsage>({
  max: 50_000,
  ttl: PLAN_LRU_TTL_MS,
  updateAgeOnGet: true,
  allowStale: false,
});

@Injectable()
export class UsageGuard implements CanActivate {
  constructor(
    @Inject(DRIZZLE_DB) private readonly db: NeonHttpDatabase<typeof schema>,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {}
  private async isHardLocked(userId: string): Promise<boolean> {
    return (await this.redis.exists(hardLockRedisKey(userId))) === 1;
  }
  private async getOrCreateUsage(
    userId: string,
    planDefaults: { events_limit: number },
  ): Promise<CachedUsage> {
    const lruKey = `usage:${userId}`;
    const cached = usageCache.get(lruKey);
    if (cached) return cached;
    const rKey = usageRedisKey(userId);
    const rUsage = await this.redis.hgetall(rKey);
    if (rUsage?.events_used !== undefined) {
      void this.redis.expire(rKey, PLAN_REDIS_TTL_SEC);
      const entry: CachedUsage = {
        events_used: Number(rUsage.events_used),
        events_limit: Number(rUsage.events_limit),
      };
      usageCache.set(lruKey, entry);
      return entry;
    }
    const record = await this.db.query.usage.findFirst({
      where: (u) => eq(u.user_id, userId),
      columns: {
        events_used: true,
        events_limit: true,
      },
    });
    if (!record) {
      const entry = {
        events_used: 0,
        events_limit: PLAN_DEFAULTS[PlanTier.FREE].events_limit,
      };
      await this.db
        .insert(schema.usage)
        .values({
          user_id: userId,
          events_used: 0,
          events_limit: PLAN_DEFAULTS[PlanTier.FREE].events_limit,
        })
        .onConflictDoNothing();

      await this.redis.hset(rKey, {
        events_used: entry.events_used.toString(),
        events_limit: entry.events_limit.toString(),
      });
      await this.redis.expire(rKey, PLAN_REDIS_TTL_SEC);
      usageCache.set(lruKey, entry);
      return entry;
    }

    const entry: CachedUsage = {
      events_used: record?.events_used ?? 0,
      events_limit: record?.events_limit ?? 0,
    };

    await this.redis.hset(rKey, {
      events_used: entry.events_used.toString(),
      events_limit: entry.events_limit.toString(),
    });

    await this.redis.expire(rKey, PLAN_REDIS_TTL_SEC);
    usageCache.set(lruKey, entry);
    return entry;
  }
  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();

    const userId: string | undefined = request.user?.id;
    if (!userId) {
      throw new UnauthorizedException('Unauthorized');
    }
    if (await this.isHardLocked(userId)) {
    }
  }
}
