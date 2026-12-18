"""The gateway accepts identifiers only. Command strings never come from callers."""

from typing import Literal
from pydantic import BaseModel, ConfigDict, Field

COMMANDS = {
    "interfaces": "show ip interface brief",
    "counters": "show interfaces",
    "neighbors": "show cdp neighbors",
    "routes": "show ip route",
    "version": "show version",
    "arp": "show arp",
    "neighbor_detail": "show cdp neighbors detail",
    "clock": "show clock",
}

LAB_ID = "lab-access-01"
SYS_NAME = "1.3.6.1.2.1.1.5.0"
SYS_OBJECT = "1.3.6.1.2.1.1.2.0"
UPTIME = "1.3.6.1.2.1.1.3.0"
IF_COUNT = "1.3.6.1.2.1.2.1.0"
CDP_DEVICE = "1.3.6.1.4.1.9.9.23.1.2.1.1.6"
LLDP_NAME = "1.0.8802.1.1.2.1.4.1.1.9"


class DeviceCheck(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    device: str = Field(pattern=r"^[a-z0-9][a-z0-9-]{0,47}$")
    check: Literal["discover", "interfaces", "counters", "neighbors", "routes", "version", "clock", "arp", "neighbor_detail"]
