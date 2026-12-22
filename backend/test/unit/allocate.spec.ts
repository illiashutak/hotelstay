import { allocate, overlap, type Snapshot } from '../../src/allocation/allocate';

const stay = (id: string, checkIn: string, nights: number) => ({
  booking_id: id,
  room_type_id: 'rt',
  check_in: checkIn,
  nights,
});
const rooms = (plan: { booking_id: string; room_no: number }[]) =>
  Object.fromEntries(plan.map((each) => [each.booking_id, each.room_no]));

describe('plan of the room allocator', () => {
  it('lets the next guest in on the day of departure', () => {
    expect(overlap(stay('a', '2028-02-28', 2), stay('b', '2028-03-01', 1))).toBe(false);
    expect(overlap(stay('a', '2028-02-28', 3), stay('b', '2028-03-01', 1))).toBe(true);
  });

  it('gives earlier arrivals the lowest free numbers', () => {
    const plan = allocate({
      rooms: { rt: 3 },
      pending: [stay('late', '2027-06-02', 1), stay('early', '2027-06-01', 3)],
      assigned: [],
    });
    expect(rooms(plan)).toEqual({ early: 1, late: 2 });
  });

  it('leaves a booking without a room when none is free all its nights', () => {
    const snapshot: Snapshot = {
      rooms: { rt: 2 },
      // room 1 is taken on the first night, room 2 on the second: neither holds two nights
      assigned: [
        { ...stay('x', '2027-06-01', 1), room_no: 1 },
        { ...stay('y', '2027-06-02', 1), room_no: 2 },
      ],
      pending: [stay('two-nights', '2027-06-01', 2), stay('one-night', '2027-06-02', 1)],
    };
    expect(rooms(allocate(snapshot))).toEqual({ 'one-night': 1 });
  });
});
