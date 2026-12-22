"""Batch report (O4.2): average price and occupancy by hotel and month.

A booking is spread over its nights, the nights are joined with the table of hotels and
grouped by hotel and month. Counts and sums of kopiykas are integers; the average price and
the occupancy are computed from those totals.

  spark-submit report.py --history /data/report/history.csv --hotels /data/report/hotels.csv \\
      --format csv --out /data/reports/main.json [--salt 8] [--partitions 16] [--plan plan.txt]

SPARK_AQE=on|off, BROADCAST_THRESHOLD=10m|-1.
"""

import argparse
import json
import os
from pathlib import Path

from pyspark.sql import DataFrame, SparkSession
from pyspark.sql import functions as F
from pyspark.sql.types import (
    DateType,
    IntegerType,
    LongType,
    StringType,
    StructField,
    StructType,
)

HISTORY = StructType(
    [
        StructField("booking_id", StringType()),
        StructField("hotel_id", StringType()),
        StructField("room_type_id", StringType()),
        StructField("check_in", DateType()),
        StructField("nights", IntegerType()),
        StructField("price_minor", LongType()),
    ]
)
HOTELS = StructType(
    [
        StructField("hotel_id", StringType()),
        StructField("name", StringType()),
        StructField("city", StringType()),
        StructField("currency", StringType()),
        StructField("rooms", IntegerType()),
    ]
)


def session(name: str) -> SparkSession:
    aqe = os.environ.get("SPARK_AQE", "on") == "on"
    return (
        SparkSession.builder.appName(name)
        .config("spark.sql.adaptive.enabled", aqe)
        .config("spark.sql.autoBroadcastJoinThreshold", os.environ.get("BROADCAST_THRESHOLD", "10m"))
        .getOrCreate()
    )


def build(history: DataFrame, hotels: DataFrame, salt: int) -> DataFrame:
    nights = history.select(
        "booking_id",
        "hotel_id",
        "price_minor",
        F.explode(
            F.sequence("check_in", F.date_add("check_in", F.col("nights") - 1))
        ).alias("night"),
    )
    if salt > 1:
        # the rows of a hotel are spread over `salt` keys; the hotel is repeated for each
        nights = nights.withColumn("salt", F.pmod(F.hash("booking_id"), F.lit(salt)))
        hotels = hotels.withColumn("salt", F.explode(F.sequence(F.lit(0), F.lit(salt - 1))))
    joined = nights.join(hotels, ["hotel_id", "salt"] if salt > 1 else ["hotel_id"])
    return (
        joined.groupBy(
            "hotel_id", "name", "currency", "rooms",
            F.date_format("night", "yyyy-MM").alias("month"),
        )
        .agg(F.count("*").alias("room_nights"), F.sum("price_minor").alias("revenue_minor"))
        .withColumn(
            "capacity_nights",
            F.col("rooms") * F.dayofmonth(F.last_day(F.to_date("month", "yyyy-MM"))),
        )
        .withColumn("avg_price_minor", F.col("revenue_minor") / F.col("room_nights"))
        .withColumn("occupancy", F.col("room_nights") / F.col("capacity_nights"))
    )


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--history", required=True)
    parser.add_argument("--hotels", required=True)
    parser.add_argument("--format", choices=["csv", "parquet"], default="parquet")
    parser.add_argument("--out", required=True)
    parser.add_argument("--run", default="")
    parser.add_argument("--salt", type=int, default=0)
    parser.add_argument("--partitions", type=int, default=0)
    parser.add_argument("--plan", default="")
    args = parser.parse_args()

    spark = session("report")
    if args.partitions:
        spark.conf.set("spark.sql.shuffle.partitions", args.partitions)

    def read(path: str, schema: StructType) -> DataFrame:
        if args.format == "csv":
            return spark.read.csv(path, schema=schema, header=True)
        return spark.read.parquet(path)

    report = build(read(args.history, HISTORY), read(args.hotels, HOTELS), args.salt)
    # the report is a row per hotel and month: small enough for the driver
    rows = sorted((row.asDict() for row in report.collect()), key=lambda r: (r["hotel_id"], r["month"]))
    for row in rows:
        row["revenue_minor"] = str(row["revenue_minor"])

    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    # a reader sees either the previous report or the whole new one
    partial = out.with_suffix(".tmp")
    partial.write_text(json.dumps({"run": args.run, "rows": rows}, ensure_ascii=False), encoding="utf-8")
    partial.replace(out)
    if args.plan:
        plan = report._jdf.queryExecution().executedPlan().toString()
        Path(args.plan).write_text(plan, encoding="utf-8")
    print(f"report: {len(rows)} rows written to {out}; application {spark.sparkContext.applicationId}")
    spark.stop()


if __name__ == "__main__":
    main()
