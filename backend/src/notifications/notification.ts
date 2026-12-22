/** A notification as the feed returns it and as a gateway sends it. */
export interface Notification {
  position: number;
  kind: string;
  payload: Record<string, unknown>;
  created_at: string;
}

export const TICKET_TTL_SECONDS = 30;
