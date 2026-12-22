/** The plan of the room allocator: which room number each booking without one gets. */

export interface Stay {
  booking_id: string;
  room_type_id: string;
  /** YYYY-MM-DD */
  check_in: string;
  nights: number;
}

export interface AssignedStay extends Stay {
  room_no: number;
}

export interface Snapshot {
  rooms: Record<string, number>;
  pending: Stay[];
  assigned: AssignedStay[];
}

const day = (date: string) => Date.parse(`${date}T00:00:00Z`) / 86_400_000;

/** Two stays share a night: the day of departure is free for the next guest. */
export function overlap(a: Stay, b: Stay): boolean {
  return (
    day(a.check_in) < day(b.check_in) + b.nights && day(b.check_in) < day(a.check_in) + a.nights
  );
}

/**
 * Earlier arrivals first, the lowest free number. A booking for which no single room is free all
 * its nights is left without one; the guest is not moved between rooms.
 */
export function allocate({ rooms, pending, assigned }: Snapshot): AssignedStay[] {
  const taken = [...assigned];
  const plan: AssignedStay[] = [];
  const queue = [...pending].sort(
    (a, b) => a.check_in.localeCompare(b.check_in) || a.booking_id.localeCompare(b.booking_id),
  );
  for (const stay of queue) {
    const busy = new Set(
      taken
        .filter((other) => other.room_type_id === stay.room_type_id && overlap(stay, other))
        .map((other) => other.room_no),
    );
    let room = 1;
    while (busy.has(room)) {
      room += 1;
    }
    if (room <= (rooms[stay.room_type_id] ?? 0)) {
      const chosen = { ...stay, room_no: room };
      taken.push(chosen);
      plan.push(chosen);
    }
  }
  return plan;
}
