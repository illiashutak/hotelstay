/** Watches a long operation until it ends, waiting as long as the server asks. */

import { ApiError, type OperationState } from './api.ts';

export interface FollowOptions {
  read: () => Promise<OperationState>;
  onState: (state: OperationState) => void;
  /** True once nobody is interested any more. */
  stopped?: () => boolean;
  sleep?: (ms: number) => Promise<void>;
  /** How many looks before giving up; the operation itself goes on on the server. */
  attempts?: number;
}

const DEFAULT_PAUSE_S = 2;

export function isFinished(state: OperationState): boolean {
  const { status } = state.operation;
  return status === 'succeeded' || status === 'failed';
}

export async function followOperation(
  first: OperationState,
  options: FollowOptions,
): Promise<OperationState> {
  const {
    read,
    onState,
    stopped = () => false,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    attempts = 60,
  } = options;
  let state = first;
  let pause = first.retryAfter ?? DEFAULT_PAUSE_S;
  onState(state);
  for (let look = 0; look < attempts && !isFinished(state) && !stopped(); look += 1) {
    await sleep(pause * 1000);
    try {
      state = await read();
      pause = state.retryAfter ?? DEFAULT_PAUSE_S;
      onState(state);
    } catch (error) {
      // no answer or a temporary failure: the operation is still there, look again later
      const status = error instanceof ApiError ? error.problem.status : -1;
      if (![0, 429, 500, 502, 503, 504].includes(status)) {
        throw error;
      }
      pause = (error as ApiError).problem.retryAfter ?? DEFAULT_PAUSE_S;
    }
  }
  return state;
}
