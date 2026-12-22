import { Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../platform/config';

export type ChargeResult =
  { status: 'accepted'; effect_id: string } | { status: 'rejected'; reason: string };

/** No final answer: the charge may or may not have happened, so only the same key may repeat. */
export class TemporaryFailure extends Error {
  constructor(
    message: string,
    readonly retryAfterMs = 0,
  ) {
    super(message);
  }
}

/** The payment gateway of the topic card. */
@Injectable()
export class Gateway {
  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  /** The key is the id of the operation: the gateway charges at most once for it. */
  async charge(key: string, payment: Record<string, unknown>): Promise<ChargeResult> {
    let response: Response;
    let body: Partial<{ status: string; effect_id: string; reason: string }>;
    try {
      response = await fetch(`${this.config.gatewayUrl}/charge`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
        body: JSON.stringify(payment),
        signal: AbortSignal.timeout(this.config.gatewayTimeoutMs),
      });
      body = (await response.json()) as typeof body;
    } catch (error) {
      throw new TemporaryFailure(`no answer of the gateway: ${String(error)}`);
    }
    if (response.status === 200 && body.status === 'accepted' && body.effect_id) {
      return { status: 'accepted', effect_id: body.effect_id };
    }
    if (response.status === 200 && body.status === 'rejected') {
      return { status: 'rejected', reason: body.reason ?? 'rejected by the gateway' };
    }
    const retryAfter = Number(response.headers.get('retry-after') ?? 0);
    throw new TemporaryFailure(`the gateway answered ${response.status}`, retryAfter * 1000);
  }
}
