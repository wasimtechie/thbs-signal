"""One-shot bootstrap of isolated local lab state. Never prints credentials."""

import os
from pathlib import Path

from confluent_kafka import KafkaError
from confluent_kafka.admin import AdminClient, NewTopic
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives import serialization as keys
from psycopg import sql

from network_stream import BROKER, EVENT_TOPIC, POLL_TOPIC
from storage import connect


def write_private(path, content, uid):
    temporary = path.with_suffix(".new")
    temporary.write_bytes(content)
    temporary.chmod(0o400)
    os.chown(temporary, uid, 0)
    temporary.replace(path)


def provision_key(owner, peer, filename):
    private = Path(owner, filename)
    if not private.exists():
        key = Ed25519PrivateKey.generate()
        write_private(private, key.private_bytes(keys.Encoding.PEM, keys.PrivateFormat.OpenSSH,
                                                 keys.NoEncryption()), 10001)
    key = keys.load_ssh_private_key(private.read_bytes(), password=None)
    public = key.public_key().public_bytes(keys.Encoding.OpenSSH, keys.PublicFormat.OpenSSH)
    write_private(Path(peer, filename + ".pub"), public, 10001)


def run():
    provision_key("/host", "/client", "host")
    provision_key("/client", "/host", "viewer")
    write_private(Path("/scrape/token"), os.environ["PULSE_METRICS_KEY"].encode(), 65534)
    with connect() as db:
        if not db.execute("SELECT 1 FROM pg_roles WHERE rolname='signal_exporter'").fetchone():
            db.execute("CREATE ROLE signal_exporter LOGIN")
        db.execute(sql.SQL("ALTER ROLE signal_exporter WITH PASSWORD {}").format(
            sql.Literal(os.environ["PULSE_EXPORTER_PASSWORD"])))
        db.execute("GRANT pg_monitor TO signal_exporter")
    admin = AdminClient({"bootstrap.servers": BROKER})
    topics = [NewTopic(t, num_partitions=2, replication_factor=1) for t in (POLL_TOPIC, EVENT_TOPIC)]
    for name, future in admin.create_topics(topics, request_timeout=35).items():
        if future.exception() and future.exception().args[0].code() != KafkaError.TOPIC_ALREADY_EXISTS:
            raise future.exception()
        print(f"{name} ready")


if __name__ == "__main__":
    run()
