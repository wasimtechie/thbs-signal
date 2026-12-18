"""Addresses and MIB objects of the private Docker simulator."""

from datetime import datetime, timezone

DEVICE = "north-fiber-01"
AGGREGATION = "north-aggregation-01"
UNRELATED = "west-firewall-01"
ESTATE = [
    (DEVICE, "optical transport", "North", "Simulated fiber link", "xe-0/0/1"),
    (AGGREGATION, "aggregation switch", "North", "Simulated switch", "et-0/1"),
    (UNRELATED, "firewall", "West", "Simulated firewall", "wan0"),
    *[(f"lab-router-{i:02}", "router", "Lab", "Simulated router", "uplink0") for i in range(1, 18)],
]
DEVICES = {row[0]: 11611 + index for index, row in enumerate(ESTATE)}
DEVICE_INTERFACES = {row[0]: row[4] for row in ESTATE}
SIMULATOR = "device-simulator"
TRAP_HOST = "network-collector"
TRAP_PORT = 1162
SYSLOG_PORT = 5514
POLL_INTERVAL = 15
HEARTBEAT_INTERVAL = 5
COLLECTOR_STALE_AFTER = 20
POLL_STALE_AFTER = 45

SYS_NAME = "1.3.6.1.2.1.1.5.0"
SYS_UPTIME = "1.3.6.1.2.1.1.3.0"
IF_INDEX = "1.3.6.1.2.1.2.2.1.1.1"
IF_OPER = "1.3.6.1.2.1.2.2.1.8.1"
IF_IN = "1.3.6.1.2.1.31.1.1.1.6.1"
IF_OUT = "1.3.6.1.2.1.31.1.1.1.10.1"
IF_ERRORS = "1.3.6.1.2.1.2.2.1.14.1"
# Simulate one CDP cache entry (interface 1, neighbour 1) on each lab uplink.
CDP_CACHE = "1.3.6.1.4.1.9.9.23.1.2.1.1"
NEIGHBOR = CDP_CACHE + ".6.1.1"
REMOTE_PORT = CDP_CACHE + ".7.1.1"
POLL_OIDS = [SYS_NAME, SYS_UPTIME, IF_OPER, IF_IN, IF_OUT, IF_ERRORS, NEIGHBOR, REMOTE_PORT]
UPSTREAM = {AGGREGATION: DEVICE, **{
    f"lab-router-{i:02}": AGGREGATION if i < 5 else f"lab-router-{(i - 5) // 4 + 1:02}"
    for i in range(1, 18)
}}

TRAP_OID = "1.3.6.1.6.3.1.1.4.1.0"
NOTICES = {
    "1.3.6.1.6.3.1.1.5.1": ("restart", "SNMP cold start"),
    "1.3.6.1.6.3.1.1.5.2": ("restart", "SNMP warm start"),
    "1.3.6.1.6.3.1.1.5.5": ("authentication", "SNMP authentication failure"),
}
LINK_DOWN = "1.3.6.1.6.3.1.1.5.3"
LINK_UP = "1.3.6.1.6.3.1.1.5.4"
# 32473 is reserved for examples in RFC 5612.
EVENT_ID_OID = "1.3.6.1.4.1.32473.1.1.0"
EVENT_TIME_OID = "1.3.6.1.4.1.32473.1.2.0"


def utc_now():
    return datetime.now(timezone.utc)


def safe_syslog(device, message):
    interface = DEVICE_INTERFACES[device]
    if message in ("System restarted", "Configuration saved", "Authentication failed"):
        return message
    for state in ("up", "down"):
        known = f"Fixture interface {interface} {state}"
        if message == known:
            return known
    return "Syslog received (message omitted by the sandbox allowlist)"
