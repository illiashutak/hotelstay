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
  type User,
} from '../lib/api';
import { addDays, money } from '../lib/format';
import { AccessCheck } from './access-check';
import { LoginForm } from './login-form';
import { Notifications } from './notifications';
import { Prepayment } from './prepayment';
import { ProblemView } from './problem-view';

const API_URL = process.env['NEXT_PUBLIC_API_URL'] ?? 'http://localhost:8080';

/**
 * The token is kept in sessionStorage: it survives a reload of this tab and dies with it. A
 * script injected into the page could read it, which a HttpOnly cookie would prevent; in return
 * the browser never sends the token by itself, so another site cannot act for the user.
 */
const TOKEN_KEY = 'hotelstay.token';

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
  const [token, setToken] = useState<string>();
  const [user, setUser] = useState<User>();
  const api = useMemo(() => createApi(API_URL, token), [token]);

  const [hotels, setHotels] = useState<Hotel[]>([]);
  const [roomTypeId, setRoomTypeId] = useState('');
  const [checkIn, setCheckIn] = useState('2027-06-01');
  const [nights, setNights] = useState(2);
  const [guestName, setGuestName] = useState('');
  const [packageIds, setPackageIds] = useState<string[]>([]);
  const [availability, setAvailability] = useState<Night[]>([]);
  const [bookings, setBookings] = useState<Booking[]>([]);
  const [problem, setProblem] = useState<Problem>();
  const [created, setCreated] = useState<Booking>();
  const [busy, setBusy] = useState(false);
  // the key of a booking whose result is unknown: a repeat of the same booking must reuse it
  const unknown = useRef<{ intent: string; key: string }>(undefined);

  const currency =
    hotels.find((hotel) => hotel.room_types.some((type) => type.id === roomTypeId))?.currency ?? '';
  const offered =
    hotels.find((hotel) => hotel.room_types.some((type) => type.id === roomTypeId))?.packages ?? [];
  // only the packages of the hotel that is chosen now are sent
  const chosen = offered.map((each) => each.id).filter((id) => packageIds.includes(id));
  const roomTypeNames = new Map(
    hotels.flatMap((hotel) =>
      hotel.room_types.map((type) => [type.id, `${hotel.name}, ${type.name}`] as const),
    ),
  );

  /** Forgets the session and everything that was read with it. */
  const forget = useCallback(() => {
    sessionStorage.removeItem(TOKEN_KEY);
    setToken(undefined);
    setUser(undefined);
    setBookings([]);
    setCreated(undefined);
    setAvailability([]);
  }, []);

  /** Shows a failure as Problem Details. */
  const report = useCallback(
    (error: unknown) => {
      const found = toProblem(error);
      setProblem(found);
      // the session has ended: ask to log in again
      if (found.status === 401) {
        forget();
      }
    },
    [forget],
  );

  /** Runs one action of the user; its failure is shown. */
  const act = useCallback(
    async (work: () => Promise<void>) => {
      setBusy(true);
      setProblem(undefined);
      try {
        await work();
      } catch (error) {
        report(error);
      } finally {
        setBusy(false);
      }
    },
    [report],
  );

  useEffect(() => {
    setToken(sessionStorage.getItem(TOKEN_KEY) ?? undefined);
  }, []);

  useEffect(() => {
    if (!token) {
      return;
    }
    void act(async () => {
      const [me, hotelList, mine] = await Promise.all([api.me(), api.hotels(), api.bookings()]);
      setUser(me);
      setHotels(hotelList);
      setRoomTypeId((current) => current || (hotelList[0]?.room_types[0]?.id ?? ''));
      setBookings(mine);
    });
  }, [api, token, act]);

  const logIn = (login: string, password: string) =>
    void act(async () => {
      const session = await api.login(login, password);
      sessionStorage.setItem(TOKEN_KEY, session.access_token);
      setToken(session.access_token);
    });

  const logOut = () =>
    void act(async () => {
      await api.logout();
      forget();
    });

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
        ...(chosen.length > 0 ? { package_ids: chosen } : {}),
      };
      const intent = JSON.stringify([user?.id, request]);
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
      {!token && (
        <>
          <h2>Вхід</h2>
          <LoginForm busy={busy} onLogin={logIn} />
          {problem && <ProblemView problem={problem} />}
        </>
      )}
      {token && (
        <>
          <p>
            {user && (
              <>
                Ви увійшли як {user.name} ({user.role === 'staff' ? 'персонал' : 'гість'}).{' '}
              </>
            )}
            <button type="button" disabled={busy} onClick={logOut}>
              Вийти
            </button>
          </p>

          <Notifications
            api={api}
            url={API_URL}
            roomTypes={roomTypeNames}
            onArrival={() => void api.bookings().then(setBookings, report)}
            onSessionEnded={forget}
          />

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
            {offered.length > 0 && (
              <fieldset>
                <legend>Пакети послуг</legend>
                {offered.map((each) => (
                  <label key={each.id}>
                    <input
                      type="checkbox"
                      checked={packageIds.includes(each.id)}
                      onChange={(event) =>
                        setPackageIds((ids) =>
                          event.target.checked
                            ? [...ids, each.id]
                            : ids.filter((id) => id !== each.id),
                        )
                      }
                    />
                    {each.name}, {money(each.price_minor, currency)}
                    {each.per_night ? ' за ніч' : ' за проживання'}
                  </label>
                ))}
              </fieldset>
            )}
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
                  <th>Код</th>
                  <th>Заїзд</th>
                  <th>Ночей</th>
                  <th>Тип номера</th>
                  <th>Гість</th>
                  <th>Номер</th>
                  <th>Сума</th>
                  <th>Стан</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {bookings.map((booking) => (
                  <tr key={booking.id}>
                    <td>
                      <code>{booking.id}</code>
                    </td>
                    <td>{booking.check_in}</td>
                    <td>{booking.nights}</td>
                    <td>{roomTypeNames.get(booking.room_type_id) ?? booking.room_type_id}</td>
                    <td>{booking.guest_name}</td>
                    <td>{booking.room_no ?? '—'}</td>
                    <td>
                      {money(booking.total_minor, booking.currency)}
                      {(booking.packages?.length ?? 0) > 0 &&
                        ` (з пакетами: ${booking.packages!.map((each) => each.name).join(', ')})`}
                    </td>
                    <td>{STATUS[booking.status] ?? booking.status}</td>
                    <td>
                      <Prepayment
                        api={api}
                        booking={booking}
                        onFinished={refresh}
                        onError={report}
                      />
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

          <AccessCheck api={api} hotels={hotels} busy={busy} act={act} />
        </>
      )}
    </main>
  );
}
