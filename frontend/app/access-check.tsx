'use client';

import { type FormEvent, useState } from 'react';
import type { Api, Booking, Closing, Hotel } from '../lib/api';

/**
 * Both actions are open to everyone on purpose: the server, not the page, refuses a booking of
 * another user (404) and the staff function without the role (403).
 */
export function AccessCheck({
  api,
  hotels,
  busy,
  act,
}: {
  api: Api;
  hotels: Hotel[];
  busy: boolean;
  act: (work: () => Promise<void>) => Promise<void>;
}) {
  const [code, setCode] = useState('');
  const [found, setFound] = useState<Booking>();
  const [roomTypeId, setRoomTypeId] = useState('');
  const [from, setFrom] = useState('2028-12-01');
  const [to, setTo] = useState('2028-12-03');
  const [closed, setClosed] = useState<Closing>();
  const roomTypes = hotels.flatMap((hotel) =>
    hotel.room_types.map((type) => ({ id: type.id, name: `${hotel.name}, ${type.name}` })),
  );
  const selected = roomTypeId || (roomTypes[0]?.id ?? '');

  const open = (event: FormEvent) => {
    event.preventDefault();
    setFound(undefined);
    void act(async () => setFound(await api.booking(code.trim())));
  };
  const close = (event: FormEvent) => {
    event.preventDefault();
    setClosed(undefined);
    void act(async () => setClosed(await api.closeRoomType(selected, from, to)));
  };

  return (
    <>
      <h2>Відкрити бронювання за кодом</h2>
      <form onSubmit={open}>
        <label>
          Код бронювання
          <input required value={code} onChange={(event) => setCode(event.target.value)} />
        </label>
        <button type="submit" disabled={busy}>
          Відкрити
        </button>
      </form>
      {found && (
        <p className="done" role="status">
          {found.check_in}, ночей: {found.nights}, гість: {found.guest_name}.
        </p>
      )}

      <h2>Функція персоналу: закрити тип номера на ремонт</h2>
      <form onSubmit={close}>
        <label>
          Тип номера
          <select value={selected} onChange={(event) => setRoomTypeId(event.target.value)}>
            {roomTypes.map((type) => (
              <option key={type.id} value={type.id}>
                {type.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          З ночі
          <input type="date" required value={from} onChange={(e) => setFrom(e.target.value)} />
        </label>
        <label>
          До дати
          <input type="date" required value={to} onChange={(e) => setTo(e.target.value)} />
        </label>
        <button type="submit" disabled={busy || !selected}>
          Закрити
        </button>
      </form>
      {closed && (
        <p className="done" role="status">
          Закрито ночей: {closed.closed_nights}; наявних бронювань на них:{' '}
          {closed.affected_bookings}.
        </p>
      )}
    </>
  );
}
