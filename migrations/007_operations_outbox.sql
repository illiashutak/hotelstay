-- Long operations, the transactional outbox, handled events and notifications (lab 4).

CREATE TABLE operation (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    text NOT NULL REFERENCES app_user (id),
  booking_id uuid NOT NULL REFERENCES booking (id),
  kind       text NOT NULL CHECK (kind = 'prepayment'),
  status     text NOT NULL DEFAULT 'pending'
               CHECK (status IN ('pending', 'running', 'succeeded', 'failed')),
  version    integer NOT NULL DEFAULT 1 CHECK (version > 0),
  result     jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((status IN ('succeeded', 'failed')) = (result IS NOT NULL))
);

-- a booking has at most one prepayment that is unfinished or successful
CREATE UNIQUE INDEX operation_one_prepayment ON operation (booking_id) WHERE status <> 'failed';

-- Written in the transaction that changes the state; only the publisher sends it to the broker.
CREATE TABLE outbox (
  seq            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  id             uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  type           text NOT NULL,
  entity_id      text NOT NULL,
  entity_version integer NOT NULL,
  data           jsonb NOT NULL DEFAULT '{}',
  occurred_at    timestamptz NOT NULL DEFAULT now(),
  published_at   timestamptz
);

CREATE INDEX outbox_unpublished ON outbox (seq) WHERE published_at IS NULL;

-- the mark "this handler has processed this event", written with the effect
CREATE TABLE processed_message (
  handler      text NOT NULL,
  event_id     uuid NOT NULL,
  processed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (handler, event_id)
);

-- positions of a user's notifications grow in the order of commits: the counter row is locked
CREATE TABLE notification_counter (
  user_id       text PRIMARY KEY REFERENCES app_user (id),
  last_position bigint NOT NULL CHECK (last_position > 0)
);

CREATE TABLE notification (
  user_id    text NOT NULL REFERENCES app_user (id),
  position   bigint NOT NULL,
  type       text NOT NULL,
  data       jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, position)
);
