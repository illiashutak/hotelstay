'use client';

import { useEffect, useRef, useState } from 'react';
import { type Api, type Booking, type OperationState, ResultUnknownError } from '../lib/api';
import { money } from '../lib/format';
import { followOperation, isFinished } from '../lib/operation';

/** The prepayment of one booking: starts it, watches it and shows how it ended. */
export function Prepayment({
  api,
  booking,
  onFinished,
  onError,
}: {
  api: Api;
  booking: Booking;
  onFinished: () => Promise<void>;
  onError: (error: unknown) => void;
}) {
  const [state, setState] = useState<OperationState>();
  const [watching, setWatching] = useState(false);
  // the key of a start whose result is unknown is used again
  const unknownKey = useRef<string>(undefined);
  const gone = useRef(false);

  useEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true;
    };
  }, []);

  const start = async () => {
    const key = unknownKey.current ?? crypto.randomUUID();
    setWatching(true);
    setState(undefined);
    try {
      const first = await api.prepay(booking.id, key);
      unknownKey.current = undefined;
      const last = await followOperation(first, {
        read: () => api.operation(first.operation.id),
        onState: setState,
        stopped: () => gone.current,
      });
      if (isFinished(last) && !gone.current) {
        await onFinished();
      }
    } catch (error) {
      unknownKey.current = error instanceof ResultUnknownError ? key : undefined;
      onError(error);
    } finally {
      setWatching(false);
    }
  };

  const operation = state?.operation;
  return (
    <>
      {booking.status === 'held' && (
        <button type="button" disabled={watching} onClick={() => void start()}>
          Передоплатити {money(booking.prepayment_minor, booking.currency)}
        </button>
      )}
      {(watching || operation) && (
        <p role="status">
          {operation?.status === 'succeeded' && 'Передоплату отримано.'}
          {operation?.status === 'failed' &&
            `Передоплата не вдалася: ${operation.result?.reason ?? 'причина невідома'}.` +
              (operation.result?.refund_required
                ? ' Гроші списано: зверніться до адміністратора готелю по повернення.'
                : '')}
          {(!state || !isFinished(state)) &&
            (watching ? 'Платіж обробляється…' : 'Платіж ще обробляється, перевірте пізніше.')}
        </p>
      )}
    </>
  );
}
