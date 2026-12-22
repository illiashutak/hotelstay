export type OperationStatus = 'pending' | 'running' | 'succeeded' | 'failed';

export interface Operation {
  id: string;
  booking_id: string;
  status: OperationStatus;
  version: number;
  result: Record<string, unknown> | null;
}

export const OPERATION_COLUMNS = 'id, booking_id, status, version, result';

export function finished(status: OperationStatus): boolean {
  return status === 'succeeded' || status === 'failed';
}

/** How soon a client is asked to look at an unfinished operation again, seconds. */
export const RETRY_AFTER_S = 2;
