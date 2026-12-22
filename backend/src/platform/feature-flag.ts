import type { Queryable } from './database';

export const SERVICE_PACKAGES = 'service_packages';

/** Read for every request, so switching a flag needs no restart. */
export async function flagEnabled(client: Queryable, name: string): Promise<boolean> {
  const { rows } = await client.query<{ enabled: boolean }>(
    'SELECT enabled FROM feature_flag WHERE name = $1',
    [name],
  );
  return rows[0]?.enabled ?? false;
}
