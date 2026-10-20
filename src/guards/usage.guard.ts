import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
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
  normalizePlanTier,
  PLAN_DEFAULTS,
  PLAN_LRU_TTL_MS,
  PLAN_REDIS_TTL_SEC,
  planRedisKey,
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
  private async resolvePlan(userId: string): Promise<CachedPlan> {
    const lryKey = `plan:${userId}`;
    const cached = planCache.get(lryKey);
    if (cached) return cached;
    const rkey = planRedisKey(userId);
    const rPlan = await this.redis.hgetall(rkey);
    if (rPlan?.name) {
      void this.redis.expire(rkey, PLAN_REDIS_TTL_SEC);
      const entry: CachedPlan = { name: normalizePlanTier(rPlan.name) };
      planCache.set(lryKey, entry);
      return entry;
    }

    const record = await this.db.query.plan.findFirst({
      where: (p) => eq(p.user_id, userId),
      columns: {
        name: true,
      },
    });
    const planName = normalizePlanTier(record?.name);
    const entry: CachedPlan = { name: planName };
    await this.redis.hset(rkey, { name: planName });
    await this.redis.expire(rkey, PLAN_REDIS_TTL_SEC);
    planCache.set(lryKey, entry);
    return entry;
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
      throw new ForbiddenException(
        'Your account has been locked. You have exceeded the usage limit for your current plan.',
      );
    }

    const plan = await this.resolvePlan(userId);

    request.plan = plan.name;
    const planDefaults =
      PLAN_DEFAULTS[plan.name] ?? PLAN_DEFAULTS[PlanTier.FREE];

    const usage = await this.getOrCreateUsage(userId, planDefaults);

    const effectiveUsageLimit =
      usage.events_limit > 0 ? usage.events_limit : planDefaults.events_limit;

    if (usage.events_used >= effectiveUsageLimit) {
      throw new ForbiddenException(
        'You have reached your usage quota. Please upgrade your OneMinute logs account plan.',
      );
    }

    return true;
  }
}
