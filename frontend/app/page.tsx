'use client';

import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ApiError,
  type Booking,
  createApi,
  type Hotel,
  type Night,
  type Problem,
  ResultUnknownError,
} from '../lib/api';
import { addDays, money } from '../lib/format';
import { ProblemView } from './problem-view';

const API_URL = process.env['NEXT_PUBLIC_API_URL'] ?? 'http://localhost:8080';

/** Users of the demo data; login replaces this choice in lab 3. */
const USERS = [
  { id: 'u-guest1', name: 'Олена Коваль' },
  { id: 'u-guest2', name: 'Іван Петренко' },
];

const STATUS: Record<string, string> = {
  held: 'чекає передоплати',
  confirmed: 'підтверджено',
  cancelled: 'скасовано',
  expired: 'строк минув',
};

function toProblem(error: unknown): Problem {
  return error instanceof ApiError
    ? error.problem
    : { status: 0, title: 'Помилка клієнта', detail: String(error), requestId: null };
}

export default function Page() {
  const [userId, setUserId] = useState('u-guest1');
  const api = useMemo(() => createApi(API_URL, userId), [userId]);

  const [hotels, setHotels] = useState<Hotel[]>([]);
  const [roomTypeId, setRoomTypeId] = useState('');
  const [checkIn, setCheckIn] = useState('2027-06-01');
  const [nights, setNights] = useState(2);
  const [guestName, setGuestName] = useState('');
  const [availability, setAvailability] = useState<Night[]>([]);
  const [bookings, setBookings] = useState<Booking[]>([]);
  const [problem, setProblem] = useState<Problem>();
  const [created, setCreated] = useState<Booking>();
  const [busy, setBusy] = useState(false);
  // the key of a booking whose result is unknown: a repeat of the same booking must reuse it
  const unknown = useRef<{ intent: string; key: string }>(undefined);

  const currency =
    hotels.find((hotel) => hotel.room_types.some((type) => type.id === roomTypeId))?.currency ?? '';
  const roomTypeNames = new Map(
    hotels.flatMap((hotel) =>
      hotel.room_types.map((type) => [type.id, `${hotel.name}, ${type.name}`] as const),
    ),
  );

  /** Runs one action of the user; its failure is shown as Problem Details. */
  const act = useCallback(async (work: () => Promise<void>) => {
    setBusy(true);
    setProblem(undefined);
    try {
      await work();
    } catch (error) {
      setProblem(toProblem(error));
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    void act(async () => {
      const [hotelList, mine] = await Promise.all([api.hotels(), api.bookings()]);
      setHotels(hotelList);
      setRoomTypeId((current) => current || (hotelList[0]?.room_types[0]?.id ?? ''));
      setBookings(mine);
    });
  }, [api, act]);

  const loadAvailability = async () =>
    setAvailability(await api.availability(roomTypeId, checkIn, addDays(checkIn, nights)));

  const refresh = async () => {
    setBookings(await api.bookings());
    await loadAvailability();
  };

  const book = (event: FormEvent) => {
    event.preventDefault();
    setCreated(undefined);
    void act(async () => {
      const request = {
        room_type_id: roomTypeId,
        check_in: checkIn,
        nights,
        ...(guestName.trim() ? { guest_name: guestName.trim() } : {}),
      };
      const intent = JSON.stringify([userId, request]);
      const key = unknown.current?.intent === intent ? unknown.current.key : crypto.randomUUID();
      try {
        setCreated(await api.book(request, key));
        unknown.current = undefined;
      } catch (error) {
        unknown.current = error instanceof ResultUnknownError ? { intent, key } : undefined;
        // show what is left now, then report why the booking was refused
        await refresh().catch(() => undefined);
        throw error;
      }
      await refresh();
    });
  };

  return (
    <main>
      <h1>HotelStay</h1>
      <label>
        Гість
        <select
          value={userId}
          onChange={(event) => {
            setCreated(undefined);
            setUserId(event.target.value);
          }}
        >
          {USERS.map((user) => (
            <option key={user.id} value={user.id}>
              {user.name}
            </option>
          ))}
        </select>
      </label>

      <h2>Нове бронювання</h2>
      <form onSubmit={book}>
        <label>
          Тип номера
          <select
            value={roomTypeId}
            onChange={(event) => {
              setAvailability([]);
              setRoomTypeId(event.target.value);
            }}
          >
            {hotels.map((hotel) => (
              <optgroup key={hotel.id} label={hotel.name}>
                {hotel.room_types.map((type) => (
                  <option key={type.id} value={type.id}>
                    {type.name}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
        </label>
        <label>
          Заїзд
          <input
            type="date"
            required
            value={checkIn}
            onChange={(event) => setCheckIn(event.target.value)}
          />
        </label>
        <label>
          Ночей
          <input
            type="number"
            min={1}
            max={30}
            required
            value={nights}
            onChange={(event) => setNights(Number(event.target.value))}
          />
        </label>
        <label>
          Ім’я гостя (необов’язково)
          <input
            value={guestName}
            maxLength={200}
            onChange={(event) => setGuestName(event.target.value)}
          />
        </label>
        <button type="button" disabled={busy} onClick={() => void act(loadAvailability)}>
          Показати залишок
        </button>
        <button type="submit" disabled={busy || !roomTypeId}>
          Забронювати
        </button>
      </form>

      {problem && <ProblemView problem={problem} />}
      {created && (
        <p className="done" role="status">
          Заброньовано: {money(created.total_minor, created.currency)}, передоплата{' '}
          {money(created.prepayment_minor, created.currency)}. Код бронювання: {created.id}.
        </p>
      )}

      {availability.length > 0 && (
        <table>
          <thead>
            <tr>
              <th>Ніч</th>
              <th>Вільно номерів</th>
              <th>Ціна</th>
            </tr>
          </thead>
          <tbody>
            {availability.map((night) => (
              <tr key={night.night}>
                <td>{night.night}</td>
                <td>{night.closed ? 'закрито' : night.available}</td>
                <td>{money(night.price_minor, currency)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <h2>Мої бронювання</h2>
      {bookings.length === 0 ? (
        <p>Бронювань ще немає.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Заїзд</th>
              <th>Ночей</th>
              <th>Тип номера</th>
              <th>Гість</th>
              <th>Сума</th>
              <th>Стан</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {bookings.map((booking) => (
              <tr key={booking.id}>
                <td>{booking.check_in}</td>
                <td>{booking.nights}</td>
                <td>{roomTypeNames.get(booking.room_type_id) ?? booking.room_type_id}</td>
                <td>{booking.guest_name}</td>
                <td>{money(booking.total_minor, booking.currency)}</td>
                <td>{STATUS[booking.status] ?? booking.status}</td>
                <td>
                  {(booking.status === 'held' || booking.status === 'confirmed') && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        void act(async () => {
                          await api.cancel(booking.id);
                          await refresh();
                        })
                      }
                    >
                      Скасувати
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </main>
  );
}
