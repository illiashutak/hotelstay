-- Partner channel bookings (DPC part): accepted requests and the confirmed ones.

CREATE TABLE channel_request (
  request_id   text PRIMARY KEY,
  -- no foreign key: a request for an unknown room type is accepted and then rejected
  room_type_id text NOT NULL,
  check_in     date NOT NULL,
  nights       integer NOT NULL CHECK (nights BETWEEN 1 AND 30),
  state        text NOT NULL DEFAULT 'queued'
               CHECK (state IN ('queued', 'processing', 'done', 'rejected', 'failed')),
  reason       text,
  accepted_by  text NOT NULL,
  received_at  timestamptz NOT NULL DEFAULT now(),
  -- monotonic clock of the accepting process, nanoseconds: only differences have a meaning
  received_ns  bigint NOT NULL,
  started_ns   bigint,
  finished_ns  bigint,
  delivered_ns bigint,
  CHECK (state NOT IN ('rejected', 'failed') OR reason IS NOT NULL)
);

-- what an instance left unfinished when it stopped
CREATE INDEX channel_request_open ON channel_request (accepted_by)
  WHERE state IN ('queued', 'processing');

CREATE TABLE channel_booking (
  booking_id   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- one request is confirmed at most once
  request_id   text NOT NULL UNIQUE REFERENCES channel_request (request_id),
  room_type_id text NOT NULL REFERENCES room_type (id),
  check_in     date NOT NULL,
  nights       integer NOT NULL CHECK (nights BETWEEN 1 AND 30),
  total_minor  bigint NOT NULL CHECK (total_minor > 0),
  currency     char(3) NOT NULL,
  confirmed_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX channel_booking_room_type ON channel_booking (room_type_id);
