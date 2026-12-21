import {
  type BeforeApplicationShutdown,
  Inject,
  Injectable,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../platform/config';
import { Database } from '../platform/database';
import { JsonLogger } from '../platform/json-logger';

/** Removes expired idempotency keys in portions, so that no statement locks many rows. */
@Injectable()
export class IdempotencyCleanup implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly database: Database,
    private readonly logger: JsonLogger,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  onApplicationBootstrap(): void {
    this.timer = setInterval(() => {
      this.removeExpired().catch((error: unknown) => {
        this.logger.warn('cleanup of idempotency keys failed', String(error));
      });
    }, this.config.idempotencyCleanupSeconds * 1000).unref();
  }

  beforeApplicationShutdown(): void {
    clearInterval(this.timer);
  }

  async removeExpired(portion = 1000): Promise<number> {
    let removed = 0;
    let last: number;
    do {
      // both replicas run this: each skips the rows the other one is removing
      const rows = await this.database.query(
        `DELETE FROM idempotency_key
          WHERE (user_id, operation, key) IN (
            SELECT user_id, operation, key FROM idempotency_key
             WHERE expires_at <= now()
             LIMIT $1
               FOR UPDATE SKIP LOCKED)
         RETURNING key`,
        [portion],
      );
      last = rows.length;
      removed += last;
    } while (last === portion);
    return removed;
  }
}
