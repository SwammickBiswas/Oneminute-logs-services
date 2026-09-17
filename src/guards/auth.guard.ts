import {
  CanActivate,
  ExecutionContext,
  Inject,
  Injectable,
} from '@nestjs/common';
import { DRIZZLE_DB } from '../database/database.module';
import { NeonHttpDatabase } from 'drizzle-orm/neon-http';
import * as schema from '../database/schema';
import { REDIS_CLIENT } from '../infra/redis.module';
import { Redis } from 'ioredis';
import { extractKeyId } from '../utils/apiKeyVerifier';

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    @Inject(DRIZZLE_DB) private readonly db: NeonHttpDatabase<typeof schema>,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const apiKey = request.headers['x-api-key'];
    if (apiKey) {
      const keyId = extractKeyId(apiKey);
    }
    return true;
  }
}
