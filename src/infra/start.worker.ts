import { startLogsConsumer } from '../nats/consumer';

export async function startWorkers() {
  void startLogsConsumer().catch((error) => {
    console.error('OML logs consumer failed to start', error);
  });
}
