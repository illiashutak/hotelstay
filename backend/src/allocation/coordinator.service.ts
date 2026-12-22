/**
 * The room allocator (role coordinator). Two run; the one whose lease holds the role key works.
 * Its generation is the create revision of the key; it registers it on the resource and sends it
 * with every write.
 */
import {
  type BeforeApplicationShutdown,
  Inject,
  Injectable,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import type { Etcd3, Lease } from 'etcd3';
import { APP_CONFIG, type AppConfig } from '../platform/config';
import { Faults } from '../platform/faults';
import { JsonLogger } from '../platform/json-logger';
import { allocate, type Snapshot } from './allocate';
import { createEtcd, ROLE_KEY, within } from './etcd';

interface Term {
  lease: Lease;
  generation: number;
  registered: boolean;
  renewedAt: number;
  timer: NodeJS.Timeout;
}

/** How often the owner looks for new bookings and the other one for a free role. */
const TICK_MS = 500;

@Injectable()
export class CoordinatorService implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly etcd: Etcd3;
  private readonly stop = new AbortController();
  private term: Term | undefined;
  private loop: Promise<void> = Promise.resolve();

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly faults: Faults,
    private readonly logger: JsonLogger,
  ) {
    this.etcd = createEtcd(config.etcdUrl);
  }

  onApplicationBootstrap(): void {
    this.loop = this.run();
  }

  /** A planned stop gives the role away at once instead of waiting for the lease to run out. */
  async beforeApplicationShutdown(): Promise<void> {
    this.stop.abort();
    await this.loop;
    const term = this.term;
    if (term) {
      this.end('released');
      await within(term.lease.revoke(), 2000).catch(() => undefined);
    }
    this.etcd.close();
  }

  private async run(): Promise<void> {
    while (!this.stop.signal.aborted) {
      try {
        await (this.term ? this.work(this.term) : this.campaign());
      } catch (error) {
        this.logger.info('coordinator.retry', { error: String(error) });
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, TICK_MS);
        this.stop.signal.addEventListener('abort', () => (clearTimeout(timer), resolve()), {
          once: true,
        });
      });
    }
  }

  /** Takes the role when its key does not exist: one transaction of etcd decides who. */
  private async campaign(): Promise<void> {
    if ((await within(this.etcd.get(ROLE_KEY).exec(), 2000)).kvs.length > 0) {
      return;
    }
    const lease = this.etcd.lease(this.config.leaseTtlSeconds, { autoKeepAlive: false });
    // the client reports a lease it could not get here as well; the grant below fails then
    lease.on('lost', () => undefined);
    const id = await within(lease.grant(), 2000);
    const reply = await within(
      this.etcd
        .if(ROLE_KEY, 'Create', '==', 0)
        .then(this.etcd.put(ROLE_KEY).value(this.config.instance).lease(id))
        .commit(),
      2000,
    );
    if (!reply.succeeded) {
      await within(lease.revoke(), 2000);
      return;
    }
    const term: Term = {
      lease,
      generation: Number(reply.header.revision),
      registered: false,
      renewedAt: Date.now(),
      timer: setInterval(() => void this.renew(term), (this.config.leaseTtlSeconds * 1000) / 3),
    };
    this.term = term;
    this.logger.info('role.acquired', { generation: term.generation });
  }

  private async renew(term: Term): Promise<void> {
    const sent = Date.now();
    try {
      const reply = await within(term.lease.keepaliveOnce(), 1000);
      if (Number(reply.TTL) > 0) {
        term.renewedAt = sent;
        return;
      }
    } catch (error) {
      // an unanswered renewal is no loss while the lease may still be alive
      const expired = Date.now() - term.renewedAt >= this.config.leaseTtlSeconds * 1000;
      if (!expired && !String(error).includes('lease not found')) {
        return;
      }
    }
    if (this.term === term) {
      this.end('lease lost');
    }
  }

  private end(reason: string): void {
    if (!this.term) {
      return;
    }
    clearInterval(this.term.timer);
    this.logger.info('role.lost', { generation: this.term.generation, reason });
    this.term = undefined;
  }

  private async work(term: Term): Promise<void> {
    const me = { owner: this.config.instance, generation: term.generation };
    if (!term.registered) {
      const status = (await this.call('POST', '/v1/allocation/generations', me)).status;
      if (status === 409) {
        await this.resign(term, 'a newer generation is registered');
        return;
      }
      if (status !== 200) {
        throw new Error(`registration answered ${status}`);
      }
      term.registered = true;
    }
    const answer = await this.call('GET', '/v1/allocation/snapshot');
    if (!answer.ok) {
      throw new Error(`snapshot answered ${answer.status}`);
    }
    for (const stay of allocate((await answer.json()) as Snapshot)) {
      // the owner looks before it writes; a pause between the two is what fencing is for
      if (this.term !== term) {
        return;
      }
      await this.faults.hold(`allocator_hold_${this.config.instance}`, this.stop.signal);
      const reply = await this.call('POST', '/v1/allocation/assignments', {
        ...me,
        booking_id: stay.booking_id,
        room_no: stay.room_no,
      });
      this.logger.info(reply.ok ? 'write.accepted' : 'write.refused', {
        generation: me.generation,
        booking_id: stay.booking_id,
        room_no: stay.room_no,
        status: reply.status,
      });
      if (reply.status === 409) {
        await this.resign(term, 'the resource refused the generation');
        return;
      }
    }
  }

  private async resign(term: Term, reason: string): Promise<void> {
    if (this.term === term) {
      this.end(reason);
      await within(term.lease.revoke(), 2000).catch(() => undefined);
    }
  }

  private call(method: 'GET' | 'POST', path: string, body?: unknown): Promise<Response> {
    return fetch(`${this.config.computeUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.config.apiToken}`,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(3000),
    });
  }
}
