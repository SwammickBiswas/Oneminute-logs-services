import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { DRIZZLE_DB } from '../../database/database.module';
import { REDIS_CLIENT } from '../../infra/redis.module';
import { Redis } from 'ioredis';
import { count, eq } from 'drizzle-orm';
import { api_key } from '../../database/schema';
import crypto, { randomBytes } from 'crypto';
import argron2 from 'argon2';

@Injectable()
export class ApiKeyService {
  constructor(
    @Inject(DRIZZLE_DB) private readonly db: any,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {}
  private generatekey(): { plainTextKey: string; keyId: string } {
    const keyId = crypto.randomUUID().replace(/-/g, '');
    const secret = randomBytes(32).toString('base64url');
    const plainTextKey = `OML_${keyId}_${secret}`;
    return { plainTextKey, keyId };
  }
  async createApiKey(userId: string) {
    const [result] = await this.db
      .select({ count: count() })
      .from(api_key)
      .where(eq(api_key.user_id, userId));
    if (result.count >= 5) {
      throw new BadRequestException(
        'You have reached the maximum limit of 5 API keys. Please contact support for more',
      );
    }

    const { plainTextKey, keyId } = this.generatekey();
    const hash = await argron2.hash(plainTextKey, {
      type: argron2.argon2id,
      timeCost: 3,
      memoryCost: 1 << 16,
      parallelism: 1,
    });

    const prefix = plainTextKey.substring(0, 18) + '...';
    await this.db.insert(api_key).values({
      id: keyId,
      user_id: userId,
      value: hash,
      prefix,
    });
    return { key: plainTextKey };
  }
}
