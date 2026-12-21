import { Inject, Injectable } from '@nestjs/common';
import { DatabaseError } from 'pg';
import { APP_CONFIG, type AppConfig } from '../platform/config';
import { JsonLogger } from '../platform/json-logger';
import { problem } from '../platform/problem';
import { ChannelQueue } from './channel-queue';
import { ChannelStore, type Effect } from './channel-store';

/** SQLSTATE classes after which the same statement may succeed later. */
const TRANSIENT = /^(08|40|53|57)/;

/** The only place where a task changes the resource: the executors call it over HTTP. */
@Injectable()
export class EffectReceiver {
  constructor(
    private readonly store: ChannelStore,
    private readonly queue: ChannelQueue,
    private readonly logger: JsonLogger,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async apply(requestId: string): Promise<Effect | undefined> {
    // with the local pool a delivered effect would compete with a worker for the same request
    if (this.config.execution !== 'tasks') {
      throw problem(409, 'tasks are not in use');
    }
    let applied;
    try {
      applied = await this.store.applyEffect(requestId);
    } catch (error) {
      if (!(error instanceof DatabaseError) || TRANSIENT.test(error.code ?? '')) {
        this.logger.error(`effect of ${requestId} not applied: ${String(error)}`);
        throw problem(503, 'the effect was not applied, deliver it again', { 'Retry-After': '1' });
      }
      // repeating cannot help: the request ends as failed
      this.logger.error(String(error), error.stack, 'effect');
      await this.store.failEffect(requestId, 'processing_error');
      applied = await this.store.applyEffect(requestId);
    }
    if (!applied) {
      return undefined;
    }
    const { effect, first, completionMs } = applied;
    this.logger.info(first ? 'effect.applied' : 'effect.replayed', { ...effect });
    this.queue.finished(requestId, completionMs);
    return effect;
  }
}
