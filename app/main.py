#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""PROXY HUB (proxy-core) entrypoint: supervised mihomo kernel + Endfield WebUI control plane."""
from __future__ import annotations

import os
import signal
import sys
import threading

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

from app.mihomo_config import MihomoConfigManager
from app.mihomo_supervisor import MihomoSupervisor
from app.server import APP_VERSION, create_server
from app.store import DataStore
from app.traffic_store import TrafficStore


def main() -> int:
    host = os.environ.get("PX_HOST", "0.0.0.0")
    port = int(os.environ.get("PX_PORT", "11030"))
    data_dir = os.environ.get("PX_DATA_DIR", "/data")
    mihomo_dir = os.environ.get("PX_MIHOMO_DIR", os.path.join(data_dir, "mihomo"))
    mihomo_bin = os.environ.get("PX_MIHOMO_BIN", "mihomo")
    manage_mihomo = os.environ.get("PX_MANAGE_MIHOMO", "1").strip().lower() not in ("0", "false", "no")
    web_dir = os.environ.get("PX_WEB_DIR", os.path.join(ROOT, "web"))

    store = DataStore(data_dir)
    traffic_store = TrafficStore(data_dir)
    cfg_mgr = MihomoConfigManager(mihomo_dir)
    supervisor = MihomoSupervisor(
        cfg_mgr,
        binary=mihomo_bin,
        manage_process=manage_mihomo,
        store=store,
        traffic_store=traffic_store,
    )
    supervisor.start()

    httpd = create_server(host, port, web_dir, store, cfg_mgr, supervisor, traffic_store=traffic_store)

    shutting_down = threading.Event()

    def _shutdown(_signum, _frame):
        if shutting_down.is_set():
            return
        shutting_down.set()
        threading.Thread(target=httpd.shutdown, name="px-shutdown", daemon=True).start()

    signal.signal(signal.SIGTERM, _shutdown)
    signal.signal(signal.SIGINT, _shutdown)

    print(
        f"Proxy Hub v{APP_VERSION} listening on http://{host}:{port} "
        f"(data={data_dir}, mihomo_dir={mihomo_dir}, managed={manage_mihomo})",
        flush=True,
    )
    try:
        httpd.serve_forever(poll_interval=0.5)
    except KeyboardInterrupt:
        pass
    finally:
        supervisor.stop()
        httpd.server_close()
        print("Proxy Hub stopped cleanly.", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
