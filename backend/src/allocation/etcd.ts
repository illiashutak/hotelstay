/** The role in etcd: one key, held by a lease, created by exactly one coordinator. */
import { Etcd3 } from 'etcd3';

export const ROLE_KEY = '/roles/assigner';

export function createEtcd(url: string): Etcd3 {
  return new Etcd3({ hosts: url });
}

/** A call of etcd must not wait for a lost connection longer than the caller can. */
export function within<T>(work: PromiseLike<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`etcd did not answer in ${ms} ms`)), ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

export interface RoleOwner {
  owner: string | null;
  /** The create revision of the key: it grows with every new owner. */
  generation: number | null;
}

export async function roleOwner(etcd: Etcd3): Promise<RoleOwner> {
  const [kv] = (await within(etcd.get(ROLE_KEY).exec(), 2000)).kvs;
  return kv
    ? { owner: kv.value.toString(), generation: Number(kv.create_revision) }
    : { owner: null, generation: null };
}
