import { consumerOpts } from 'nats';
import { getNats } from './index';
import Redis from 'ioredis';
import { VERSION } from '../configs';

const redis = new Redis({
  host: process.env.REDIS_HOST || 'localhost',
  port: Number(process.env.REDIS_PORT) || 6379,
  password: process.env.REDIS_PASSWORD,
  db: Number(process.env.REDIS_DB) || 0,
  maxRetriesPerRequest: 5,
  reconnectOnError: (error) => {
    const targetError = 'READONLY';
    if (error.message.includes(targetError)) return true;
    return false;
  },
  retryStrategy(times) {
    const delay = Math.min(times * 300, 10000);
    return delay;
  },
});

export async function startLogsConsumer() {
  const { nc, jc } = await getNats();
  const js = nc.jetstream();
  const jsm = await nc.jetstreamManager();

  const durable = 'oml-log-worker';
  const subject = 'logs.ingest';
  const streamName = 'OML_LOGS';

  const opts = consumerOpts();
  opts.durable(durable);
  opts.manualAck();
  opts.ackExplicit();
  opts.deliverTo('oml.logs.worker');
  try {
    const existing = await jsm.consumers.info(streamName, durable);
    const cfg: any = (existing as any)?.config;
    if (cfg && !cfg.deliver_subject) {
      console.warn(
        `JetStream durable ${durable} is pull-based (missing deliver_subject)`,
      );
    }
    await jsm.consumers.delete(streamName, durable);
  } catch (error) {}
  const sub = await js.subscribe(subject, opts);
  console.log('OML Logs consumer started');
  for await (const msg of sub) {
    try {
      const data = jc.decode(msg.data);
      const { keyId, logs, serverReceivedAt } = data as any;
      const now = Date.now();
      const meta = await redis.hgetall(`oml:key_meta:${VERSION}:${keyId}`);
      const userId = meta.user_id;
      const transformed = logs.map((log: any) => {
        const now = Date.now();
        const latency = now - serverReceivedAt;
        redis.lpush('ingest:latency', latency);
        redis.ltrim('ingest:latency', 0, 59);
        const ts = log?.timestamps?.eventTime
          ? new Date(log.timestamps.eventTime).getTime()
          : Date.now();
        const timestamps = Math.floor(ts / 1000);
      });
    } catch (error) {}
  }
}
