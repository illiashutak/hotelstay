-- Effects of the tasks of the partner channel (DPC lab 3).

CREATE TABLE channel_effect (
  -- the key of the effect: one request has one decision, however many times it is delivered
  request_id text PRIMARY KEY REFERENCES channel_request (request_id),
  -- 'pending' exists only inside the transaction that decides
  decision   text NOT NULL DEFAULT 'pending'
             CHECK (decision IN ('pending', 'done', 'rejected', 'failed')),
  reason     text,
  booking_id uuid REFERENCES channel_booking (booking_id),
  deliveries integer NOT NULL DEFAULT 1 CHECK (deliveries > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (decision <> 'done' OR booking_id IS NOT NULL)
);
