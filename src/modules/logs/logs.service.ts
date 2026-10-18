import { Injectable } from '@nestjs/common';
import { publishLogBatch } from '../../nats/producer';
import { Response } from 'express';
import { clickhouse } from '../../clickhouse/client';
import { addClient } from '../../sse/sseRegistry';
@Injectable()
export class LogsService {
  constructor() {}
  async sendLogs(body: any, keyId: string, userId: string) {
    const serverReceivedAt = Date.now();
    await publishLogBatch(keyId, userId, body.logs, serverReceivedAt);
    return { message: 'OK' };
  }
  async startSSE(req: any, res: Response) {
    const userId = req.user.id;
    const limit = Number(req.query.limit) || 500;
    const type = req.query.type as string | undefined;
    const env = req.query.env as string | undefined;
    const appName = req.query.appName as string | undefined;
    const search = req.query.search as string | undefined;

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();
    const conditions = [`userId = {userId:String}`];
    if (type) conditions.push(`type = {type:String}`);
    if (env) conditions.push(`environment = {env:string}`);
    if (appName) conditions.push(`appName = {appName:String}`);
    if (search) conditions.push(`message ILIKE {search:String}`);
    const query = `
    SELECT * FROM logs.events   WHERE   ${conditions.join(' AND ')}
    ORDER BY timestamp DESC
    LIMIT {limit:UInt32}

    `;
    const rs = await clickhouse.query({
      query,
      format: 'JSONEachRow',
      query_params: { userId, type, env, appName, search, limit },
    });
    const initialRows = await rs.json();
    res.write(
      `data: ${JSON.stringify({
        type: 'initial',
        logs: initialRows.reverse(),
      })}\n\n`,
    );

    addClient(res, { userId, type, env, appName, search });
    req.on('close', () => {
      res.send();
    });
  }
}
