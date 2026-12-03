#!/usr/bin/env python3
"""把 Windows 的心跳转到 dsh 的 k20 网关。

两条上报路线，都原样透传到上游同名路径（Authorization 一起带过去）：
- POST /v1/telemetry  {pc: {online, cpu, memory, gpu}, running, idle_sec}   旧探针
- POST /v1/desk       {online, cpu, memory, gpu}                            k20-desk 心跳

这个口绑 0.0.0.0，不校验 token，也不改 Host——所以 Windows 走哪块网卡、
在哪个网段，只要能在二层摸到 Mac（含 WiFi 侧），敲 17890 就能上报。
Mac 侧 UDP 17891 的发现服务（k20-desk-discovery.py）会把「当前网段该用哪个
地址」告诉 Windows，脚本自己跟随，不再写死 10.14.14.117。

GET /k20/desk.ps1 直接吐出仓库里的心跳脚本，方便 Windows 侧一条 iwr 自更新。
"""

from __future__ import annotations

import json
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

UPSTREAM = sys.argv[1] if len(sys.argv) > 1 else "http://10.14.14.117:3090"
LISTEN = ("0.0.0.0", 17890)
SCRIPT_PATH = Path(__file__).resolve().parent.parent / "win" / "k20-desk" / "desk.ps1"

# 只转发这两条心跳，别的路径一律 404。
FORWARD_PATHS = {"/v1/telemetry", "/v1/desk"}


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def do_GET(self) -> None:  # noqa: N802
        path = self.path.split("?", 1)[0].rstrip("/") or "/"
        if path == "/health":
            self._json(200, {"ok": True, "service": "telemetry-forward"})
            return
        if path == "/k20/desk.ps1":
            try:
                raw = SCRIPT_PATH.read_bytes()
            except OSError as exc:
                self._json(500, {"error": {"code": "missing", "message": str(exc)}})
                return
            self.send_response(200)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)
            return
        self._json(404, {"error": {"code": "not_found", "message": "只转发 /v1/telemetry 与 /v1/desk"}})

    def do_POST(self) -> None:  # noqa: N802
        path = self.path.split("?", 1)[0].rstrip("/") or "/"
        length = int(self.headers.get("Content-Length") or "0")
        body = self.rfile.read(length) if length else b""
        if path not in FORWARD_PATHS:
            self._json(404, {"error": {"code": "not_found", "message": "只转发 /v1/telemetry 与 /v1/desk"}})
            return
        headers = {"Content-Type": self.headers.get("Content-Type") or "application/json", "Accept": "application/json"}
        auth = self.headers.get("Authorization")
        if auth:
            headers["Authorization"] = auth
        req = Request(UPSTREAM.rstrip("/") + path, data=body, method="POST", headers=headers)
        try:
            with urlopen(req, timeout=3) as resp:
                payload = resp.read()
                self.send_response(resp.status)
                self.send_header("Content-Type", resp.headers.get("Content-Type") or "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
        except HTTPError as exc:
            payload = exc.read()
            self.send_response(exc.code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
        except URLError as exc:
            self._json(502, {"error": {"code": "upstream", "message": str(exc.reason)}})

    def log_message(self, fmt: str, *args: object) -> None:
        sys.stderr.write("%s %s\n" % (self.address_string(), fmt % args))

    def _json(self, status: int, payload: dict[str, object]) -> None:
        raw = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)


def main() -> None:
    server = ThreadingHTTPServer(LISTEN, Handler)
    print(f"telemetry-forward {LISTEN[0]}:{LISTEN[1]} -> {UPSTREAM}/v1/telemetry|/v1/desk", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
