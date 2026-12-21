-- Results of operations repeated with the same Idempotency-Key (lab 2).
CREATE TABLE idempotency_key (
  user_id     text        NOT NULL REFERENCES app_user (id),
  operation   text        NOT NULL,
  key         text        NOT NULL,
  -- SHA-256 of the parameters: the same key with another body is refused
  fingerprint text        NOT NULL,
  state       text        NOT NULL CHECK (state IN ('processing', 'completed')),
  status      int,
  response    jsonb,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  PRIMARY KEY (user_id, operation, key),
  CHECK (state = 'processing' OR (status IS NOT NULL AND response IS NOT NULL))
);

CREATE INDEX idempotency_key_expires_at ON idempotency_key (expires_at);
