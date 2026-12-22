import { Inject, Injectable, Module, type OnApplicationShutdown, Optional } from '@nestjs/common';
import { Pool, type PoolClient, type QueryResultRow, types } from 'pg';
import { APP_CONFIG, type AppConfig } from './config';
import { Readiness } from './readiness';

// Calendar dates stay strings: a Date would shift them by the time zone of the process.
types.setTypeParser(types.builtins.DATE, (value) => value);
// Money and counters do not lose precision.
types.setTypeParser(types.builtins.INT8, (value) => BigInt(value));

export type Queryable = Pick<PoolClient, 'query'>;

@Injectable()
export class Database implements OnApplicationShutdown {
  private readonly pool: Pool;

  constructor(@Inject(APP_CONFIG) config: AppConfig, @Optional() readiness?: Readiness) {
    // scripts and tests use the database without an application around it
    readiness?.require(() => this.query('SELECT 1'));
    this.pool = new Pool({
      connectionString: config.databaseUrl,
      connectionTimeoutMillis: 5000,
      // timestamps are read back as text in the list cursor
      options: '-c TimeZone=UTC',
    });
    // an idle connection broken by the server must not stop the process
    this.pool.on('error', () => undefined);
  }

  async query<Row extends QueryResultRow>(text: string, values: unknown[] = []): Promise<Row[]> {
    return (await this.pool.query<Row>(text, values)).rows;
  }

  /** Commits what `work` did, or rolls all of it back when it throws. */
  async transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    let broken: Error | undefined;
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch((failure: Error) => (broken = failure));
      throw error;
    } finally {
      client.release(broken);
    }
  }

  async onApplicationShutdown(): Promise<void> {
    await this.pool.end();
  }
}

@Module({ providers: [Database], exports: [Database] })
export class DatabaseModule {}
