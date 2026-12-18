"""Run in the local device gateway. Only the lab SSH server is contacted."""

import unittest
import asyncio
import json
import os
import socket
import tempfile
from pathlib import Path
from fastapi import HTTPException
from unittest.mock import patch

import paramiko
from cryptography.hazmat.primitives import serialization as keys
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from pydantic import ValidationError

from device_gateway import Seed, seeds, ssh_check, ScheduledCheck, poll, fingerprint
from device_policy import DeviceCheck, LAB_ID


class AccessChecks(unittest.TestCase):
    def test_per_device_addresses_only(self):
        row = dict(id="test", user="observer", auth_file="auth", priv_file="priv")
        self.assertEqual(Seed(**row, address="10.2.3.4").address, "10.2.3.4")
        for address in ("127.0.0.1", "169.254.169.254", "::1", "example.org", "10.1.1.1/24", "192.0.2.1"):
            with self.assertRaises(ValidationError):
                Seed(**row, address=address)
        with self.assertRaises(ValidationError):
            Seed(**{**row, "auth_file": "../other"}, address="10.1.1.1")
        with self.assertRaises(ValidationError):
            DeviceCheck(device=LAB_ID, check="clock;other")

    def test_inventory_file_against_isolated_appliance(self):
        # Exercise the hardware code path with file-backed credentials and the lab IP only.
        with tempfile.TemporaryDirectory(dir="/dev/shm") as directory:
            folder = Path(directory)
            seed = {"id":"test-file-seed","address":socket.gethostbyname("lab-appliance"),
                    "user":"observer","auth_file":"auth","priv_file":"priv","snmp_port":1161,"interface_index":2}
            (folder/"inventory.json").write_text(json.dumps([seed]))
            for file, key in (("auth","PULSE_LAB_AUTH"),("priv","PULSE_LAB_PRIV")):
                (folder/file).write_text(os.environ[key])
            with patch("device_gateway.ENABLED",True), patch("device_gateway.ROOT",folder):
                probe = ScheduledCheck(device=seed["id"], identity_hash=fingerprint(seeds()[seed["id"]]),walk=True)
                value = asyncio.run(poll(probe))
                self.assertEqual(value["icmp_status"],"reachable")
                self.assertEqual(value["result"]["interface"],"Eth2")
                self.assertEqual(len(value["result"]["neighbors"]),2)
                (folder/"inventory.json").write_text(json.dumps([{**seed,"interface_index":1}]))
                with self.assertRaises(HTTPException) as err:
                    asyncio.run(poll(probe))
                self.assertEqual(err.exception.status_code,409)

    def test_wrong_pin_stops_before_authentication(self):
        with patch("device_gateway.ENABLED", False):
            seed = seeds()[LAB_ID]
        wrong = Ed25519PrivateKey.generate().public_key()
        seed.ssh.host_key = wrong.public_bytes(keys.Encoding.OpenSSH, keys.PublicFormat.OpenSSH).decode()
        with patch.object(paramiko.SSHClient, "_auth", side_effect=AssertionError("unexpected authentication")):
            with self.assertRaises(paramiko.BadHostKeyException):
                ssh_check(seed, "clock")


if __name__ == "__main__":
    unittest.main()
