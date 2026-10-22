import Redis from 'ioredis';
import { getNats } from '.';
import { consumerOpts } from 'nats';
import { db } from '../database/client';
import { alerts } from '../database/schema';
import { eq } from 'drizzle-orm';
import { randomUUID, createHmac } from 'crypto';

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
  last_triggered: string | null;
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

function normalize(value: unknown): string {
  return String(value ?? '')
    .trim()
    .toLowerCase();
}

function matchCondition(
  log: Record<string, any>,
  condition: AlertCondition,
): boolean {
  const logField = fieldMap[condition.field];

  if (!logField) {
    console.log('[Alert Debug] Unsupported condition field:', condition.field);
    return false;
  }

  const actual = log[logField];
  const expected = condition.value;

  if (condition.field === 'Importance') {
    const expectedImportance =
      typeof expected === 'string'
        ? importanceMap[expected.toLowerCase()]
        : Number(expected);

    const actualImportance =
      typeof actual === 'string'
        ? (importanceMap[actual.toLowerCase()] ?? Number(actual))
        : Number(actual);

    if (
      !Number.isFinite(expectedImportance) ||
      !Number.isFinite(actualImportance)
    ) {
      return false;
    }

    if (condition.operator === 'equals') {
      return actualImportance === expectedImportance;
    }

    if (condition.operator === 'not_equals') {
      return actualImportance !== expectedImportance;
    }

    return false;
  }

  switch (condition.operator) {
    case 'equals':
      return normalize(actual) === normalize(expected);

    case 'not_equals':
      return normalize(actual) !== normalize(expected);

    default:
      console.log(
        '[Alert Debug] Unsupported condition operator:',
        condition.operator,
      );
      return false;
  }
}

function parseCooldownSeconds(input: string): number {
  const value = normalize(input);
  const amount = Number.parseInt(value, 10);

  if (!Number.isFinite(amount) || amount < 0) {
    return 300;
  }

  if (value.includes('minute')) return amount * 60;
  if (value.includes('second')) return amount;
  if (value.includes('hour')) return amount * 60 * 60;

  return 300;
}

const redis = new Redis({
  host: process.env.REDIS_HOST || 'localhost',
  port: Number(process.env.REDIS_PORT) || 6379,
  password: process.env.REDIS_PASSWORD || undefined,
  db: Number(process.env.REDIS_DB) || 0,
  maxRetriesPerRequest: 5,

  reconnectOnError: (error) => error.message.includes('READONLY'),

  retryStrategy(times) {
    return Math.min(times * 200, 10000);
  },
});

async function callWebhook(
  rule: AlertRule,
  matchedLogs: any[],
): Promise<WebhookResult> {
  const eventId = randomUUID();
  const triggeredAt = new Date().toISOString();

  const payload = JSON.stringify({
    eventId,
    type: 'alert.triggered',
    alertId: rule.id,
    alertName: rule.name,
    matchedCount: matchedLogs.length,
    sampleLogs: matchedLogs[0] ?? null,
    triggeredAt,
  });

  const timestamp = Date.now().toString();
  const secret = process.env.WEBHOOK_SIGNING_SECRET;

  if (!secret) {
    throw new Error('WEBHOOK_SIGNING_SECRET is not set');
  }

  const signature = createHmac('sha256', secret)
    .update(`${timestamp}.${payload}`, 'utf8')
    .digest('hex');

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);

  try {
    console.log('[Alert Debug] Sending webhook:', {
      alert: rule.name,
      url: rule.webhook_url,
      matchedCount: matchedLogs.length,
      eventId,
    });

    const response = await fetch(rule.webhook_url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'OneMinuteLogs-Webhooks/1.0',
        'x-oml-event-id': eventId,
        'x-oml-signature': signature,
        'x-oml-timestamp': timestamp,
      },
      body: payload,
      signal: controller.signal,
    });

    const responseText = await response.text();

    console.log('[Alert Debug] Webhook response:', {
      status: response.status,
      body: responseText.slice(0, 500),
      eventId,
    });

    if (!response.ok) {
      throw new Error(
        `Webhook returned HTTP ${response.status}: ${responseText.slice(0, 500)}`,
      );
    }

    return {
      eventId,
      status: response.status,
    };
  } finally {
    clearTimeout(timeout);
  }
}

export async function startAlertConsumer() {
  const { nc, jc } = await getNats();

  const js = nc.jetstream();
  const opts = consumerOpts();

  opts.durable('oml-alert-worker');
  opts.manualAck();
  opts.ackExplicit();
  opts.deliverTo('oml.alert.worker');

  const subscription = await js.subscribe('logs.alert.evaluate', opts);

  console.log('OML Alert Consumer Started');
  for await (const msg of subscription) {
    try {
      const data = jc.decode(msg.data) as {
        logs?: Record<string, any>[];
      };

      const logs = data?.logs;

      if (!Array.isArray(logs) || logs.length === 0) {
        console.log('[Alert Debug] Message contains no logs');
        msg.ack();
        continue;
      }

      const logsByUser = new Map<string, Record<string, any>[]>();

      for (const log of logs) {
        if (!log.userId) {
          console.log('[Alert Debug] Skipping log without userId');
          continue;
        }

        const userLogs = logsByUser.get(log.userId) ?? [];
        userLogs.push(log);
        logsByUser.set(log.userId, userLogs);
      }

      for (const [userId, userLogs] of logsByUser) {
        const redisKey = `oml:alerts:${userId}`;
        const cached = await redis.get(redisKey);

        if (!cached) {
          console.log('[Alert Debug] No alert cache for user:', userId);
          continue;
        }

        const rules = (JSON.parse(cached) as AlertRule[]).filter(
          (rule) => rule.status === 'active',
        );

        for (const rule of rules) {
          const matchedLogs = userLogs.filter((log) => {
            if (
              rule.appName &&
              normalize(log.appName) !== normalize(rule.appName)
            ) {
              console.log('[Alert Debug] App mismatch:', {
                expected: rule.appName,
                actual: log.appName,
              });
              return false;
            }

            return rule.conditions.every((condition) =>
              matchCondition(log, condition),
            );
          });
          if (matchedLogs.length === 0) {
            console.log('[Alert Debug] No match; skipping:', rule.name);
            continue;
          }

          const windowMinutes = Number(rule.threshold_window_minutes);

          if (!Number.isFinite(windowMinutes) || windowMinutes <= 0) {
            console.error('[Alert Error] Invalid threshold window:', {
              alert: rule.name,
              value: rule.threshold_window_minutes,
            });
            continue;
          }

          const bucket = Math.floor(Date.now() / (windowMinutes * 60 * 1000));

          const counterKey = `oml:alert:count:${rule.id}:${bucket}`;
          const cooldownKey = `oml:alert:cooldown:${rule.id}`;

          const count = await redis.incrby(counterKey, matchedLogs.length);
          await redis.expire(counterKey, windowMinutes * 60);

          const requiredCount = Number(rule.threshold_count);

          if (!Number.isFinite(requiredCount) || requiredCount < 1) {
            console.error('[Alert Error] Invalid threshold count:', {
              alert: rule.name,
              requiredCount,
            });
            continue;
          }

          if (count < requiredCount) {
            console.log('[Alert Debug] Threshold not reached:', rule.name);
            continue;
          }

          const cooldownExists = await redis.exists(cooldownKey);

          if (cooldownExists) {
            console.log('[Alert Debug] Alert is in cooldown:', rule.name);
            continue;
          }
          const result = await callWebhook(rule, matchedLogs);

          const triggeredAt = new Date().toISOString();
          await db
            .update(alerts)
            .set({ last_triggered: new Date(triggeredAt) })
            .where(eq(alerts.id, rule.id));
          await redis.set(
            cooldownKey,
            '1',
            'EX',
            parseCooldownSeconds(rule.cooldown_period),
          );

          const updatedRules = rules.map((existingRule) =>
            existingRule.id === rule.id
              ? { ...existingRule, last_triggered: triggeredAt }
              : existingRule,
          );

          await redis.set(redisKey, JSON.stringify(updatedRules));
        }
      }

      msg.ack();
    } catch (error) {
      console.error('[Alert Error] Failed to process alert message:', error);
      try {
        msg.nak();
      } catch (nakError) {
        console.error(
          '[Alert Error] Failed to negatively acknowledge:',
          nakError,
        );
      }
    }
  }
}
