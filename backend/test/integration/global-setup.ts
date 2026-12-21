import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';
import { TEST_DATABASE_URL } from './database-url';

const MIGRATIONS = join(__dirname, '../../../migrations');

/** A fresh database with every migration of the project applied. */
export default async function setup(): Promise<void> {
  const url = new URL(TEST_DATABASE_URL);
  const name = url.pathname.slice(1);
  if (!name.endsWith('_test')) {
    throw new Error(`refusing to recreate a database whose name does not end in _test: ${name}`);
  }
  url.pathname = '/postgres';
  await run(url.href, [`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`, `CREATE DATABASE ${name}`]);
  const files = readdirSync(MIGRATIONS).filter((file) => /^\d{3}_.*\.sql$/.test(file));
  await run(
    TEST_DATABASE_URL,
    files.sort().map((file) => readFileSync(join(MIGRATIONS, file), 'utf8')),
  );
}

async function run(connectionString: string, statements: string[]): Promise<void> {
  const client = new Client({ connectionString });
  await client.connect();
  try {
    for (const statement of statements) {
      await client.query(statement);
    }
  } finally {
    await client.end();
  }
}
