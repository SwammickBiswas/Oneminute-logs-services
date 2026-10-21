import Redis from 'ioredis';
import { getNats } from '.';
import { consumerOpts } from 'nats';
import { db } from '../database/client';
import { alerts } from '../database/schema';
import { eq } from 'drizzle-orm';
import { randomUUID } from 'crypto';
import crypto from 'crypto';
type AlertCondition = {
  field: string;
  operator: string;
  value: string | number;
};

type WebhookResult = {
  eventId: string;
  status: number;
};

type AlertRule = {
  id: string;
  user_id: string;
  name: string;
  conditions: AlertCondition[];
  threshold_count: number;
  threshold_window_minutes: number;
  webhook_url: string;
  cooldown_period: string;
  last_triggered: string;
  status: 'active' | 'inactive';
  appName: string;
};

const fieldMap: Record<string, string> = {
  Type: 'type',
  Message: 'message',
  Importance: 'importance',
  'App Name': 'appName',
  Environment: 'environment',
  Service: 'service',
  Subsystem: 'subsystem',
  Operation: 'operation',
};

const importanceMap: Record<string, number> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
};

function normalize(v: any) {
  return String(v ?? ' ').toLowerCase();
}
function matchCondition(log: any, condition: AlertCondition) {
  const logField = fieldMap[condition.field];
  if (!logField) return false;
  const actual = log[logField];
  const expected = condition.value;
  if (condition.field === 'Importance') {
    const expectedImportance =
      typeof expected === 'string'
        ? importanceMap[expected.toLowerCase()]
        : Number(expected);
    if (!expectedImportance) return false;
    if (condition.operator === 'equals') {
      return Number(actual) === expectedImportance;
    }
    if (condition.operator === 'not_equals') {
      return Number(actual) !== expectedImportance;
    }
    return false;
  }
}

function parseCooldownSeconds(input: string) {
  if (input.includes('minute')) return parseInt(input) * 60;
  if (input.includes('second')) return parseInt(input);
  return 300;
}

const redis = new Redis({
  host: process.env.REDIS_HOST || '',
  port: Number(process.env.REDIS_PORT) || 6379,
  password: process.env.REDIS_PASSWORD || '',
  db: Number(process.env.REDIS_DB) || 0,
  maxRetriesPerRequest: 5,
  reconnectOnError: (err) => {
    const targetError = 'READONLY';
    if (err.message.includes(targetError)) return true;
    return false;
  },
  retryStrategy(times) {
    const delay = Math.min(times * 200, 10000);
    return delay;
  },
});

async function callWebhook(
  rule: AlertRule,
  matchedLogs: any[],
): Promise<WebhookResult> {
  const eventId = randomUUID();
  const triggeredAt = new Date().toISOString();
  const sample = matchedLogs[0];

  const payloadObject = {
    eventId,
    type: 'alert.triggered',
    alertId: rule.id,
    alertName: rule.name,
    matchedCount: matchedLogs.length,
    sampleLogs: sample || null,
    triggeredAt,
  };
  const payload = JSON.stringify(payloadObject);
  const timestamp = Date.now().toString();
  const secret = process.env.WEBHOOK_SINGING_SECRET;

  if (!secret) {
    throw new Error('WEBHOOK_SINGING_SECRET is not set');
  }
  const singature = crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.${payload}`, 'utf-8')
    .digest('hex');
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5_000);
  try {
    const response = await fetch(rule.webhook_url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'OneMinuteLogs-Webhooks/1.0',
        'x-oml-event-id': eventId,
        'x-oml-signature': singature,
        'x-oml-timestamp': timestamp,
      },
      body: payload,
      signal: controller.signal,
    });
    const responseBody = await response.json().catch(() => null);
    if (!response.ok) {
      throw new Error(
        `Webhook returned HTTP ${response.status}${responseBody ? `: ${responseBody.slice(0, 500)}` : ''}`,
      );
    }

    return { eventId, status: response.status };
  } finally {
    clearTimeout(timeout);
  }
}

export async function startAlertConsumer() {
  const { nc, jc } = await getNats();
  const js = nc.jetstream();
  const durable = 'oml-alert-worker';
  const subject = 'logs.alert.evaluate';
  const opts = consumerOpts();
  opts.durable(durable);
  opts.manualAck();
  opts.ackExplicit();
  opts.deliverTo('oml.alert.worker');
  const subscription = await js.subscribe(subject, opts);
  console.log('OML Alert Consumer Started');
  for await (const msg of subscription) {
    try {
      const data = jc.decode(msg.data) as any;
      const { logs } = data;
      const logsByUser = new Map<string, any[]>();
      for (const log of logs) {
        if (!logsByUser.has(log.userId)) logsByUser.set(log.userId, []);
        logsByUser.get(log.userId)!.push(log);
      }
      for (const [userId, userLogs] of logsByUser) {
        const redisKey = `oml:alerts:${userId}`;
        const cached = await redis.get(redisKey);
        if (!cached) continue;
        const rules: AlertRule[] = JSON.parse(cached).filter(
          (r: AlertRule) => r.status === 'active',
        );
        for (const rule of rules) {
          const matchedLogs = userLogs.filter((log) => {
            if (rule.appName && log.appName !== rule.appName) return false;
            return rule.conditions.every((condition) =>
              matchCondition(log, condition),
            );
          });
          if (matchedLogs.length === 0) continue;
          const bucket = Math.floor(
            Date.now() / (rule.threshold_window_minutes * 60 * 1000),
          );
          const counterKey = `oml:alert:count:${rule.id}:${bucket}`;
          const cooldownKey = `oml:alert:cooldown:${rule.id}`;
          const count = await redis.incrby(counterKey, matchedLogs.length);
          await redis.expire(counterKey, rule.threshold_window_minutes * 60);
          if (count < rule.threshold_count) continue;
          const cooldownExists = await redis.get(cooldownKey);
          if (cooldownExists) continue;
          const triggeredAt = new Date().toISOString();
          await callWebhook(rule, matchedLogs);
          await redis.set(
            cooldownKey,
            '1',
            'EX',
            parseCooldownSeconds(rule.cooldown_period),
          );
          rule.last_triggered = triggeredAt;
          const updatedRules = rules.map((r) =>
            r.id === rule.id ? { ...r, last_triggered: triggeredAt } : r,
          );
          await redis.set(redisKey, JSON.stringify(updatedRules));

          await db
            .update(alerts)
            .set({ last_triggered: new Date(triggeredAt) })
            .where(eq(alerts.id, rule.id));
        }
      }
      msg.ack();
    } catch (error) {
      console.log(error);
    }
  }
}
