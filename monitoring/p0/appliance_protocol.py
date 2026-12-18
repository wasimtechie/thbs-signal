"""Read the selected IF-MIB interface and measure echo separately from SNMP."""
import asyncio
import os
import socket
import struct

IF_FIELDS = {
    "interface": "1.3.6.1.2.1.31.1.1.1.1",
    "state": "1.3.6.1.2.1.2.2.1.8",
    "in_octets": "1.3.6.1.2.1.31.1.1.1.6",
    "out_octets": "1.3.6.1.2.1.31.1.1.1.10",
    "in_errors": "1.3.6.1.2.1.2.2.1.14",
}
REMOTE = {"CDP": "1.3.6.1.4.1.9.9.23.1.2.1.1.7", "LLDP": "1.0.8802.1.1.2.1.4.1.1.7"}


async def echo(host):
    loop = asyncio.get_running_loop()
    nonce = os.urandom(8)
    try:
        async with asyncio.timeout(1.6):
            with socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_ICMP) as sock:
                sock.setblocking(False)
                ip = await loop.getaddrinfo(host, None, family=socket.AF_INET, type=socket.SOCK_DGRAM)
                sock.connect((ip[0][4][0], 0))
                start = loop.time()
                await loop.sock_sendall(sock, struct.pack("!BBHHH", 8, 0, 0, 0, 1) + nonce)
                reply = await loop.sock_recv(sock, 64)
                if reply[:2] == b"\0\0" and reply[8:] == nonce:
                    return {"icmp_status": "reachable", "icmp_ms": round((loop.time()-start)*1000, 3)}
    except TimeoutError:
        return {"icmp_status": "timeout"}
    except OSError:
        pass
    return {"icmp_status": "unavailable"}
