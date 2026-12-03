#!/usr/bin/env python3
"""k20 桌面心跳的 Mac 发现口（UDP 17891）。

Windows 那台会在网卡之间跳（有线掉线就只剩主 WiFi，IP 从 10.14.14.x 变成
192.168.0.0/19 的地址），心跳的目标地址写死就必然失联。这个服务让心跳
自己找路：

  Windows 广播 "K20-DISCOVER" 到 17891 → 本机用「和它同网段的那块网卡地址」
  回一句 "K20-HERE http://<ip>:17890" → Windows 把心跳打到那里。

回复的源地址必须是被问到的那块网卡（en0 有线 / en1 WiFi），否则 Windows
收到的是另一个网段的地址，照样连不上——所以这里按 peer 的网段反查本地地址，
再用该地址 bind 一个临时 socket 回包，而不是直接 s.sendto。

无状态、无依赖，绑 0.0.0.0，launchd: cn.weiekko.k20-desk-discovery。
"""

from __future__ import annotations

import re
import socket
import subprocess
import sys
import time

PORT = 17891
MAGIC = "K20-DISCOVER"
REPLY = "K20-HERE http://{ip}:17890"
IFACE_TTL = 5.0

_cache: tuple[float, list[tuple[str, str, int]]] = (0.0, [])


def ipv4_ifaces() -> list[tuple[str, str, int]]:
    """[(ifname, ip, netmask_int)]，跳过回环与自分配地址。"""
    global _cache
    now = time.monotonic()
    if now - _cache[0] < IFACE_TTL and _cache[1]:
        return _cache[1]
    out: list[tuple[str, str, int]] = []
    text = ""
    # launchd 的 PATH 里常常没有 /sbin，ifconfig 得用绝对路径。
    for cmd in ("/sbin/ifconfig", "/usr/sbin/ifconfig", "ifconfig"):
        try:
            text = subprocess.run([cmd, "-a"], capture_output=True, text=True, timeout=4).stdout
            if text:
                break
        except (OSError, subprocess.SubprocessError):
            continue
    if not text:
        return _cache[1]
    current = ""
    for line in text.splitlines():
        if line and not line[0].isspace():
            current = line.split(":", 1)[0]
            continue
        m = re.search(r"inet (\d+\.\d+\.\d+\.\d+) netmask (0x[0-9a-fA-F]+)", line)
        if not m or not current:
            continue
        ip = m.group(1)
        if ip.startswith("127.") or ip.startswith("169.254."):
            continue
        out.append((current, ip, int(m.group(2), 16)))
    _cache = (now, out)
    return out


def local_ip_for(peer: str) -> str | None:
    """挑一块和 peer 同网段的本地地址。"""
    try:
        peer_int = int.from_bytes(socket.inet_aton(peer), "big")
    except OSError:
        return None
    for _name, ip, mask in ipv4_ifaces():
        ip_int = int.from_bytes(socket.inet_aton(ip), "big")
        if peer_int & mask == ip_int & mask:
            return ip
    return None


def main() -> None:
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
    sock.bind(("0.0.0.0", PORT))
    print(f"k20-desk-discovery udp/{PORT} ready", flush=True)
    while True:
        try:
            data, peer = sock.recvfrom(512)
        except OSError as exc:
            print(f"recv failed: {exc}", file=sys.stderr, flush=True)
            continue
        if data.strip() != MAGIC.encode():
            continue
        ip = local_ip_for(peer[0])
        if ip is None:
            print(f"discover from {peer[0]}: no local ip in same subnet", file=sys.stderr, flush=True)
            continue
        payload = REPLY.format(ip=ip).encode()
        try:
            # 用该网卡地址作源回包，Windows 才不会拿到另一条网段的地址。
            reply = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            reply.bind((ip, 0))
            reply.sendto(payload, peer)
            reply.close()
        except OSError as exc:
            print(f"reply to {peer[0]} via {ip} failed: {exc}", file=sys.stderr, flush=True)
            continue
        print(f"discover {peer[0]} -> {ip}", flush=True)


if __name__ == "__main__":
    main()
