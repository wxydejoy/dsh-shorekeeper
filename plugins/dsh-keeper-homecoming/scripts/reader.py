#!/usr/bin/env python3
"""常驻的米家属性读取器：读一行 JSON 请求，回一行 JSON 结果。

为什么不在 Node 里每轮起一次 `mijiaAPI get`：
每次 spawn 要重新 import 一整套 Python 依赖、重新构造 api 与设备对象，实测 2 秒左右；
而真正访问米家云端只要 0.2–0.5 秒。回家问候要求「推门就开口」，
轮询间隔必须压到几秒级，2 秒的进程启动成本就变成了主要延迟。
所以这里把 api 与设备对象留在内存里，进程一直活着，Node 侧只写一行请求。

协议（stdin/stdout 各一行 JSON）：
  请求  {"did": "blt...", "prop": "occupancy-status"}
  应答  {"ok": true, "value": true}
        {"ok": false, "error": "..."}

出错一律回 ok:false 并丢掉缓存的 api（下次重建，顺带刷新可能过期的登录态），
**绝不猜一个值**：调用方把 ok:false 当作「没读到」，不会据此判断有人/没人。
"""

from __future__ import annotations

import json
import sys

from mijiaAPI import mijiaAPI, mijiaDevice


def main() -> int:
    if len(sys.argv) < 2:
        print(json.dumps({"ok": False, "error": "缺少认证文件路径"}), flush=True)
        return 2
    auth_path = sys.argv[1]

    api = None
    devices: dict[str, mijiaDevice] = {}

    def get_api():
        nonlocal api
        if api is None:
            api = mijiaAPI(auth_path)
        return api

    print(json.dumps({"ok": True, "ready": True}), flush=True)

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
            did = str(req["did"])
            prop = str(req["prop"])
            dev = devices.get(did)
            if dev is None:
                # sleep_time 默认 0.5s，是给「连续下发控制指令」防限流用的；
                # 这里只在读，而且调用方已经在控制频率，留着白白多 500ms 延迟。
                dev = mijiaDevice(get_api(), did=did, sleep_time=0)
                devices[did] = dev
            value = dev.get(prop)
            if isinstance(value, (bool, int, float, str)):
                print(json.dumps({"ok": True, "value": value}, ensure_ascii=False), flush=True)
            else:
                print(
                    json.dumps({"ok": False, "error": f"非标量值: {type(value).__name__}"}, ensure_ascii=False),
                    flush=True,
                )
        except Exception as exc:  # noqa: BLE001 —— 任何异常都只能回「没读到」
            api = None
            devices.clear()
            print(
                json.dumps({"ok": False, "error": f"{type(exc).__name__}: {exc}"[:200]}, ensure_ascii=False),
                flush=True,
            )
    return 0


if __name__ == "__main__":
    sys.exit(main())
