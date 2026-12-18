"""Private Kafka transport. The API owns validation, deduplication and storage."""

import json
import os
import sys
from time import sleep
from urllib.request import Request, urlopen

from confluent_kafka import Consumer, KafkaException, Producer

BROKER = "kafka:9092"
POLL_TOPIC = "signal.polls"
EVENT_TOPIC = "signal.events"
GROUP = "signal-ingest-v1"


def topic(item):
    return POLL_TOPIC if item["source"] == "poll" else EVENT_TOPIC


class Publisher:
    def __init__(self):
        self.client = Producer({"bootstrap.servers": BROKER, "client.id": "signal-collector",
                                "enable.idempotence": True, "acks": "all", "message.timeout.ms": 8000,
                                "queue.buffering.max.messages": 512, "linger.ms": 10})

    def publish(self, items):
        failed = []

        def on_delivery(error, _):
            if error:
                failed.append(error.code())

        try:
            # Retry the whole SQLite batch on partial failure. Each original ID
            # remains stable so an acknowledged replay has no duplicate effects.
            for item in items:
                self.client.produce(topic(item), key=item["device"], value=json.dumps(item), on_delivery=on_delivery)
            if self.client.flush(10) or failed:
                raise OSError("Kafka delivery not acknowledged")
        except (KafkaException, BufferError) as error:
            raise OSError("Kafka producer unavailable") from error


def deliver(items):
    request = Request("http://api:8000/api/v1/internal/network/observations",
                      data=json.dumps({"items": items}).encode(), method="POST",
                      headers={"Content-Type": "application/json",
                               "Authorization": "Bearer " + os.environ["PULSE_COLLECTOR_KEY"]})
    with urlopen(request, timeout=5) as response:
        ack = json.load(response)
        if ack["accepted"] + ack["duplicates"] != len(items):
            raise ValueError("Incomplete database acknowledgement")
        return ack


def consume():
    topics = sys.argv[1:] or [POLL_TOPIC, EVENT_TOPIC]
    if not set(topics) <= {POLL_TOPIC, EVENT_TOPIC}:
        raise ValueError("Unknown stream")
    client = Consumer({"bootstrap.servers": BROKER, "group.id": GROUP, "auto.offset.reset": "earliest",
                       "enable.auto.commit": False, "enable.auto.offset.store": False,
                       "client.id": "signal-ingest", "session.timeout.ms": 15000})
    try:
        client.subscribe(topics)
        while True:
            batch = client.consume(num_messages=60, timeout=1)
            if not batch:
                continue
            items = []
            for record in batch:
                if record.error():
                    raise KafkaException(record.error())
                item = json.loads(record.value())
                if topic(item) != record.topic() or item["device"].encode() != record.key():
                    raise ValueError("Unexpected topic or device")
                item["position"] = {"topic":record.topic(), "partition":record.partition(), "offset":record.offset()}
                items.append(item)
            deliver(items)
            for record in batch:
                client.store_offsets(message=record)
            if any(part.error for part in client.commit(asynchronous=False)):
                raise RuntimeError("Offset commit failed")
    finally:
        client.close()


if __name__ == "__main__":
    while True:
        try:
            consume()
        except Exception as error:
            # Do not log observation contents or skip rejected data.
            print(f"Batch not committed ({type(error).__name__}). Retrying from stored offsets.")
            sleep(3)
