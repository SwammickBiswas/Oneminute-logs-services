import { Injectable } from '@nestjs/common';
import { publishLogBatch } from '../../nats/producer';

@Injectable()
export class LogsService {
  constructor() {}
  async sendLogs(body: any, keyId: string, userId: string) {
    const serverReceivedAt = Date.now();
    await publishLogBatch(keyId, userId, body.logs, serverReceivedAt);
    return { message: 'OK' };
  }
}
