/**
 * The payment gateway of the topic card, a TypeScript port of tools/external-sim of the Web
 * course scaffold (see NOTICE). A final result is remembered by key, so a repeat creates no
 * second charge; 503 is not remembered. Exactly one process: the memory of keys is local.
 */
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { SimulatorSettings } from '../platform/config';

export type FinalResult = { key: string; provider: string } & (
  | { status: 'accepted'; effect_id: string; done_at: string }
  | { status: 'rejected'; reason: string }
);

export type Answer = { result: FinalResult } | { unavailable: true; retryAfterS: number };

const PROVIDER = 'payment-gateway';

export class Simulator {
  private readonly results = new Map<string, FinalResult>();
  private readonly effects = new Map<string, string[]>();
  private readonly attempts = new Map<string, number>();
  private readonly queues = new Map<string, Promise<unknown>>();
  private downUntil = 0;
  private active = 0;

  constructor(
    private readonly settings: SimulatorSettings,
    private readonly log: (event: string, fields: Record<string, unknown>) => void,
  ) {
    const { stateFile } = settings;
    if (stateFile && existsSync(stateFile)) {
      for (const line of readFileSync(stateFile, 'utf8').split('\n').filter(Boolean)) {
        this.remember(JSON.parse(line) as FinalResult);
      }
    }
  }

  /** Requests with one key are served one after another: still one effect. */
  async operate(key: string): Promise<Answer> {
    this.active += 1;
    const turn = (this.queues.get(key) ?? Promise.resolve()).then(() => this.attempt(key));
    this.queues.set(
      key,
      turn.catch(() => undefined),
    );
    try {
      return await turn;
    } finally {
      this.active -= 1;
    }
  }

  report(keys: string[]) {
    const chosen = keys.length ? keys : [...this.effects.keys()];
    const ids = (key: string) => this.effects.get(key) ?? [];
    return {
      effects: Object.fromEntries(
        chosen.map((key) => [
          key,
          {
            effects: ids(key).length,
            ids: ids(key),
            result: this.results.get(key)?.status ?? null,
          },
        ]),
      ),
      total_effects: [...this.effects.values()].reduce((sum, list) => sum + list.length, 0),
      keys_with_duplicates: [...this.effects.keys()].filter((key) => ids(key).length > 1),
    };
  }

  /** Every operation request gets 503 for this long, repeats included. */
  unavailable(seconds: number): void {
    this.downUntil = Date.now() + seconds * 1000;
    this.log('down', { seconds });
  }

  /** Forgets everything; refused while a request is running or waiting for its key. */
  reset(): boolean {
    if (this.active > 0) {
      return false;
    }
    if (this.settings.stateFile && existsSync(this.settings.stateFile)) {
      writeFileSync(this.settings.stateFile, '');
    }
    for (const memory of [this.results, this.effects, this.attempts, this.queues]) {
      memory.clear();
    }
    this.downUntil = 0;
    this.log('reset', {});
    return true;
  }

  private async attempt(key: string): Promise<Answer> {
    if (Date.now() < this.downUntil) {
      return { unavailable: true, retryAfterS: 2 };
    }
    const known = this.results.get(key);
    if (known) {
      this.log('repeat', { key, status: known.status });
      return { result: known };
    }
    const attempt = (this.attempts.get(key) ?? 0) + 1;
    this.attempts.set(key, attempt);
    const { delayMinMs: min, delayMaxMs: max, errorShare, rejectShare } = this.settings;
    await sleep(min + (max - min) * this.draw(`${key}/delay`, attempt));
    const draw = this.draw(key, attempt);
    if (draw < errorShare) {
      this.log('temporary_error', { key, attempt });
      return { unavailable: true, retryAfterS: 1 };
    }
    const result = this.final(key, attempt, draw < errorShare + rejectShare);
    this.save(result);
    this.remember(result);
    this.log('final', { key, attempt, status: result.status });
    return { result };
  }

  private final(key: string, attempt: number, rejected: boolean): FinalResult {
    const common = { key, provider: PROVIDER };
    if (rejected) {
      const reasons = this.settings.rejectReasons;
      const chosen = Math.floor(this.draw(`${key}/reason`, attempt) * reasons.length);
      return { status: 'rejected', reason: reasons[chosen] ?? 'rejected', ...common };
    }
    return {
      status: 'accepted',
      effect_id: `pay-${randomUUID().slice(0, 13)}`,
      done_at: new Date().toISOString(),
      ...common,
    };
  }

  /** A number in [0, 1), reproducible from (seed, key, attempt) when the seed is set. */
  private draw(key: string, attempt: number): number {
    if (!this.settings.seed) {
      return Math.random();
    }
    const digest = createHash('sha256').update(`${this.settings.seed}/${key}/${attempt}`).digest();
    return digest.readUInt32BE(0) / 2 ** 32;
  }

  private remember(result: FinalResult): void {
    this.results.set(result.key, result);
    if (result.status === 'accepted') {
      this.effects.set(result.key, [...(this.effects.get(result.key) ?? []), result.effect_id]);
    }
  }

  /** Written before the result is published in memory or returned. */
  private save(result: FinalResult): void {
    if (this.settings.stateFile) {
      mkdirSync(dirname(this.settings.stateFile), { recursive: true });
      appendFileSync(this.settings.stateFile, `${JSON.stringify(result)}\n`);
    }
  }
}
