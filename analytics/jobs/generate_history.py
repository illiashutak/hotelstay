"""History of stays and the reference table of hotels (O4.1): the same seed gives the same files.

  python generate_history.py --rows 2000000 --out /data/bench

Writes history.parquet and hotels.parquet, and the same rows as CSV for the calculation
without Spark. The hot key is the ski hotel: --hot-share of all bookings.
"""

import argparse
import csv
import datetime as dt
import hashlib
import math
import random
from pathlib import Path

import pyarrow as pa
import pyarrow.parquet as pq

HOT = "h-ski"
# id, name, city, currency, price of a standard room for a night in its minor units, peak month;
# h-kyiv and h-lisbon are the hotels of the Web catalogue
HOTELS = [
    (HOT, "Карпатський схил", "Буковель", "UAH", 320000, 1),
    ("h-kyiv", "Дніпро", "Київ", "UAH", 180000, 5),
    ("h-lisbon", "Tejo", "Лісабон", "EUR", 9500, 7),
    ("h-lviv", "Ратуша", "Львів", "UAH", 160000, 8),
    ("h-odesa", "Маяк", "Одеса", "UAH", 210000, 7),
    ("h-kharkiv", "Слобода", "Харків", "UAH", 140000, 9),
    ("h-dnipro", "Поріг", "Дніпро", "UAH", 130000, 6),
    ("h-uzhhorod", "Липа", "Ужгород", "UAH", 150000, 4),
]
# the room types of the Web catalogue keep their ids
ROOM_TYPE_IDS = {
    ("h-kyiv", "standard"): "rt-standard",
    ("h-kyiv", "suite"): "rt-suite",
    ("h-kyiv", "attic"): "rt-attic",
    ("h-lisbon", "standard"): "rt-double",
}
ROOM_TYPES = [("standard", 1.0), ("suite", 1.8), ("attic", 0.8)]
NIGHTS = [1, 2, 3, 4, 5, 6, 7]
NIGHT_WEIGHTS = [30, 28, 18, 10, 6, 4, 4]
YEAR_START = dt.date(2027, 1, 1)
DAYS = 365


def season(month: int, peak: int) -> float:
    """1 +- 0.3, the largest in the peak month of the hotel."""
    return 1 + 0.3 * math.cos(2 * math.pi * (month - peak) / 12)


def generate(rows: int, hot_share: float, rng: random.Random) -> dict[str, list]:
    days = [YEAR_START + dt.timedelta(days=i) for i in range(DAYS)]
    weights = {
        hotel[0]: [season(day.month, hotel[5]) for day in days] for hotel in HOTELS
    }
    cumulative = {key: _running(value) for key, value in weights.items()}
    others = HOTELS[1:]
    columns: dict[str, list] = {
        name: []
        for name in ("booking_id", "hotel_id", "room_type_id", "check_in", "nights", "price_minor")
    }
    for number in range(1, rows + 1):
        hotel_id, _, _, _, price, peak = HOTELS[0] if rng.random() < hot_share else rng.choice(others)
        room, factor = rng.choices(ROOM_TYPES, weights=(6, 1, 3))[0]
        day = rng.choices(range(DAYS), cum_weights=cumulative[hotel_id])[0]
        check_in = days[day]
        columns["booking_id"].append(f"b-{number:08d}")
        columns["hotel_id"].append(hotel_id)
        columns["room_type_id"].append(
            ROOM_TYPE_IDS.get((hotel_id, room), f"rt-{hotel_id[2:]}-{room}")
        )
        columns["check_in"].append(check_in)
        # a stay ends inside the year of the history
        columns["nights"].append(min(rng.choices(NIGHTS, weights=NIGHT_WEIGHTS)[0], DAYS - day))
        columns["price_minor"].append(int(price * factor * season(check_in.month, peak)) // 100 * 100)
    return columns


def _running(values: list[float]) -> list[float]:
    total, result = 0.0, []
    for value in values:
        total += value
        result.append(total)
    return result


def capacity(columns: dict[str, list]) -> dict[str, int]:
    """Rooms of each hotel: about 60 % of them are sold on an average night."""
    sold = {hotel[0]: 0 for hotel in HOTELS}
    for hotel_id, nights in zip(columns["hotel_id"], columns["nights"]):
        sold[hotel_id] += nights
    return {key: max(1, math.ceil(value / DAYS / 0.6)) for key, value in sold.items()}


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--rows", type=int, default=20000)
    parser.add_argument("--out", required=True)
    parser.add_argument("--seed", type=int, default=2027)
    parser.add_argument("--hot-share", type=float, default=0.3)
    args = parser.parse_args()

    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    history = generate(args.rows, args.hot_share, random.Random(args.seed))
    rooms = capacity(history)
    hotels = {
        "hotel_id": [hotel[0] for hotel in HOTELS],
        "name": [hotel[1] for hotel in HOTELS],
        "city": [hotel[2] for hotel in HOTELS],
        "currency": [hotel[3] for hotel in HOTELS],
        "rooms": [rooms[hotel[0]] for hotel in HOTELS],
    }
    types = {"check_in": pa.date32(), "nights": pa.int32(), "price_minor": pa.int64(), "rooms": pa.int32()}
    for name, table in (("history", history), ("hotels", hotels)):
        schema = pa.schema([(column, types.get(column, pa.string())) for column in table])
        pq.write_table(pa.table(table, schema=schema), out / f"{name}.parquet")
        with open(out / f"{name}.csv", "w", newline="", encoding="utf-8") as file:
            writer = csv.writer(file, lineterminator="\n")
            writer.writerow(table)
            writer.writerows(zip(*table.values()))

    hot = history["hotel_id"].count(HOT)
    digest = hashlib.sha256((out / "history.csv").read_bytes()).hexdigest()
    print(
        f'{{"rows": {args.rows}, "seed": {args.seed}, "hot_key": "{HOT}", '
        f'"hot_share": {hot / args.rows:.4f}, "room_nights": {sum(history["nights"])}, '
        f'"parquet_bytes": {(out / "history.parquet").stat().st_size}, '
        f'"csv_bytes": {(out / "history.csv").stat().st_size}, "csv_sha256": "{digest}"}}'
    )


if __name__ == "__main__":
    main()
