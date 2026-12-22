"""Streaming job (lab 5): check-ins of each hotel in one-hour windows of event time.

Reads stay events from Kafka, removes repeated event_id within the watermark, and writes the
finalized windows to PostgreSQL. A microbatch that is delivered again writes the same rows:
the key is (stream, hotel, window) and the count is replaced, not added.

STAY_TOPIC, STREAM_NAME (label of the run and of its checkpoint), WATERMARK_MINUTES,
TRIGGER_SECONDS; with FAULTS=on the file /faults/stream_after_write stops the job after the
write and before Spark records the batch as done.
"""

import json
import os
import shutil
import time
from pathlib import Path

import psycopg
from pyspark.sql import DataFrame, SparkSession
from pyspark.sql import functions as F
from pyspark.sql.types import StringType, StructField, StructType

BOOTSTRAP = os.environ.get("KAFKA_BOOTSTRAP", "kafka:9092")
TOPIC = os.environ.get("STAY_TOPIC", "stay-events")
STREAM = os.environ.get("STREAM_NAME", "main")
WATERMARK = int(os.environ.get("WATERMARK_MINUTES", "15"))
TRIGGER = int(os.environ.get("TRIGGER_SECONDS", "2"))
CHECKPOINT = Path("/data/checkpoints") / STREAM
FAULT = Path("/faults/stream_after_write")

SCHEMA = StructType(
    [
        StructField("event_id", StringType()),
        StructField("booking_id", StringType()),
        StructField("hotel_id", StringType()),
        StructField("kind", StringType()),
        # ISO 8601 with Z
        StructField("event_time", StringType()),
    ]
)

UPSERT = """
INSERT INTO panel_window (stream, hotel_id, window_start, window_end, check_ins, batch_id)
VALUES (%s, %s, %s, %s, %s, %s)
ON CONFLICT (stream, hotel_id, window_start) DO UPDATE
   SET check_ins = EXCLUDED.check_ins, window_end = EXCLUDED.window_end,
       batch_id = EXCLUDED.batch_id, written_at = now()
"""


def log(message: str, **fields: object) -> None:
    print(json.dumps({"message": message, "stream": STREAM, **fields}), flush=True)


def reset_stale_checkpoint(spark: SparkSession) -> None:
    """A checkpoint that is ahead of the topic (the broker lost its data) is dropped."""
    offsets = CHECKPOINT / "offsets"
    batches = [int(f.name) for f in offsets.glob("*") if f.name.isdigit()] if offsets.is_dir() else []
    if not batches:
        return
    saved = json.loads((offsets / str(max(batches))).read_text().splitlines()[-1]).get(TOPIC, {})
    jvm = spark._jvm
    properties = jvm.java.util.Properties()
    properties.put("bootstrap.servers", BOOTSTRAP)
    admin = jvm.org.apache.kafka.clients.admin.AdminClient.create(properties)
    try:
        for partition, offset in saved.items():
            key = jvm.org.apache.kafka.common.TopicPartition(TOPIC, int(partition))
            request = jvm.java.util.HashMap()
            request.put(key, jvm.org.apache.kafka.clients.admin.OffsetSpec.latest())
            end = admin.listOffsets(request).all().get().get(key).offset()
            if offset > end:
                log("checkpoint.reset", partition=partition, saved=offset, end=end)
                shutil.rmtree(CHECKPOINT)
                return
    finally:
        admin.close()


def write_batch(batch: DataFrame, batch_id: int) -> None:
    rows = [
        (STREAM, row.hotel_id, row.window_start, row.window_end, row.check_ins, batch_id)
        for row in batch.collect()
    ]
    if not rows:
        return
    with psycopg.connect(os.environ["DATABASE_URL"]) as connection:
        connection.cursor().executemany(UPSERT, rows)
    log("panel.written", batch_id=batch_id, windows=len(rows))
    if os.environ.get("FAULTS") == "on" and FAULT.exists():
        FAULT.unlink()
        log("fault.hit", place=FAULT.name, batch_id=batch_id)
        os._exit(1)


def windows(events: DataFrame) -> DataFrame:
    return (
        events.withWatermark("event_time", f"{WATERMARK} minutes")
        .dropDuplicatesWithinWatermark(["event_id"])
        .where(F.col("kind") == "check_in")
        .groupBy(F.window("event_time", "1 hour"), "hotel_id")
        .agg(F.count("*").alias("check_ins"))
        .select(
            "hotel_id",
            F.col("window.start").alias("window_start"),
            F.col("window.end").alias("window_end"),
            "check_ins",
        )
    )


def main() -> None:
    spark = SparkSession.builder.appName(f"stream-{STREAM}").getOrCreate()
    spark.conf.set("spark.sql.shuffle.partitions", 4)
    reset_stale_checkpoint(spark)
    events = (
        spark.readStream.format("kafka")
        .option("kafka.bootstrap.servers", BOOTSTRAP)
        .option("subscribe", TOPIC)
        .option("startingOffsets", "earliest")
        .option("failOnDataLoss", "false")
        .load()
        .select(F.from_json(F.col("value").cast("string"), SCHEMA).alias("event"))
        .select("event.*")
        .withColumn("event_time", F.to_timestamp("event_time"))
        .where(F.col("event_time").isNotNull() & F.col("event_id").isNotNull())
    )
    query = (
        windows(events)
        .writeStream.outputMode("append")
        .foreachBatch(write_batch)
        .option("checkpointLocation", str(CHECKPOINT))
        .trigger(processingTime=f"{TRIGGER} seconds")
        .start()
    )
    log("stream.started", topic=TOPIC, watermark_minutes=WATERMARK)
    reported = -1
    while query.isActive:
        for progress in query.recentProgress:
            if progress["batchId"] > reported:
                reported = progress["batchId"]
                log(
                    "batch",
                    batch_id=reported,
                    input_rows=progress["numInputRows"],
                    watermark=progress.get("eventTime", {}).get("watermark"),
                    dropped_late=sum(
                        operator.get("numRowsDroppedByWatermark", 0)
                        for operator in progress["stateOperators"]
                    ),
                )
        time.sleep(0.5)
    query.awaitTermination()


if __name__ == "__main__":
    main()
