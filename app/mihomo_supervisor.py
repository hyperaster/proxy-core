# -*- coding: utf-8 -*-
"""Mihomo subprocess supervisor + loopback REST API client + traffic sampler."""
from __future__ import annotations

import collections
import datetime
import json
import os
import shutil
import signal
import subprocess
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Optional

from app.mihomo_config import MihomoConfigManager


class MihomoError(RuntimeError):
    def __init__(self, message: str, status: int = 502):
        super().__init__(message)
        self.status = status


class MihomoSupervisor:
    def __init__(
        self,
        cfg_mgr: MihomoConfigManager,
        binary: str = "mihomo",
        manage_process: bool = True,
    ):
        self.cfg_mgr = cfg_mgr
        self.binary = binary
        self.manage_process = manage_process
        self._opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

        self._proc_lock = threading.RLock()
        self._proc: Optional[subprocess.Popen[str]] = None
        self._stop_event = threading.Event()
        self._restart_requested = threading.Event()
        self._wake_event = threading.Event()
        self._sup_thread: Optional[threading.Thread] = None
        self._traffic_thread: Optional[threading.Thread] = None

        self._logs: collections.deque[dict[str, str]] = collections.deque(maxlen=500)
        self._logs_lock = threading.Lock()

        self._traffic: dict[str, int] = {"up": 0, "down": 0}
        self._memory: dict[str, int] = {"inuse": 0, "oslimit": 0}
        self._traffic_lock = threading.Lock()
        self._started_at: float = 0.0
        self._restart_count: int = 0

    def _append_log(self, level: str, payload: str) -> None:
        line = payload.strip()
        if not line:
            return
        ts = datetime.datetime.now().strftime("%H:%M:%S")
        with self._logs_lock:
            self._logs.append({"time": ts, "level": level, "payload": line})

    def get_logs(self, limit: int = 200) -> list[dict[str, str]]:
        with self._logs_lock:
            items = list(self._logs)
        return items[-max(1, min(500, limit)) :]

    def clear_logs(self) -> None:
        with self._logs_lock:
            self._logs.clear()

    def binary_available(self) -> bool:
        return bool(shutil.which(self.binary) or os.path.isfile(self.binary))

    def start(self) -> None:
        self._stop_event.clear()
        if self.manage_process:
            if self.binary_available():
                self._sup_thread = threading.Thread(
                    target=self._supervise_loop, name="mihomo-supervisor", daemon=True
                )
                self._sup_thread.start()
            else:
                self._append_log("warning", f"未找到 mihomo 可执行文件 ({self.binary})，当前以纯配置管理模式运行")
        self._traffic_thread = threading.Thread(
            target=self._traffic_loop, name="mihomo-traffic", daemon=True
        )
        self._traffic_thread.start()

    def stop(self) -> None:
        self._stop_event.set()
        self._wake_event.set()
        self._terminate_proc()
        if self._sup_thread and self._sup_thread.is_alive():
            self._sup_thread.join(timeout=4)

    def restart(self) -> None:
        if not self.manage_process or not self.binary_available():
            raise MihomoError("当前环境未托管 mihomo 进程，无法重启内核", status=400)
        self._restart_requested.set()
        self._wake_event.set()
        self._terminate_proc()

    def _terminate_proc(self) -> None:
        with self._proc_lock:
            proc = self._proc
        if proc is None or proc.poll() is not None:
            return
        try:
            proc.send_signal(signal.SIGTERM)
        except Exception:
            pass
        deadline = time.time() + 4.0
        while time.time() < deadline and proc.poll() is None:
            time.sleep(0.1)
        if proc.poll() is None:
            try:
                proc.kill()
            except Exception:
                pass

    def _supervise_loop(self) -> None:
        backoff = 1.0
        while not self._stop_event.is_set():
            self._restart_requested.clear()
            self._wake_event.clear()
            self.cfg_mgr.ensure_config()
            cmd = [self.binary, "-d", self.cfg_mgr.mihomo_dir]
            self._append_log("info", f"启动 mihomo 内核: {' '.join(cmd)}")
            try:
                proc = subprocess.Popen(
                    cmd,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT,
                    text=True,
                    bufsize=1,
                )
            except Exception as e:
                self._append_log("error", f"启动 mihomo 失败: {e}")
                self._wake_event.wait(min(backoff, 10.0))
                if self._restart_requested.is_set():
                    backoff = 1.0
                else:
                    backoff = min(backoff * 2, 10.0)
                continue

            spawn_time = time.time()
            with self._proc_lock:
                self._proc = proc
                self._started_at = spawn_time

            assert proc.stdout is not None
            try:
                for raw_line in proc.stdout:
                    lv = "info"
                    low = raw_line.lower()
                    if "level=fatal" in low or "level=error" in low or "fatal" in low[:24] or "error" in low[:24]:
                        lv = "error"
                    elif "level=warning" in low or "warn" in low[:24]:
                        lv = "warning"
                    elif "level=debug" in low:
                        lv = "debug"
                    self._append_log(lv, raw_line)
            except Exception:
                pass

            rc = proc.wait()
            alive_sec = time.time() - spawn_time
            with self._proc_lock:
                self._proc = None

            if self._stop_event.is_set():
                break
            if alive_sec >= 10.0:
                backoff = 1.0
            if self._restart_requested.is_set():
                backoff = 1.0
                self._append_log("info", "mihomo 内核正在按指令重启...")
                self._restart_count += 1
                self._stop_event.wait(0.3)
                continue

            self._restart_count += 1
            self._append_log("warning", f"mihomo 进程退出 (code={rc})，{backoff:.1f}s 后自动拉起")
            self._wake_event.wait(backoff)
            if self._restart_requested.is_set():
                backoff = 1.0
            elif not self._stop_event.is_set():
                backoff = min(backoff * 2, 10.0)

    def _traffic_loop(self) -> None:
        """Stream 1Hz traffic samples from mihomo /traffic without blocking HTTP handlers."""
        while not self._stop_event.is_set():
            try:
                base, secret = self.cfg_mgr.get_controller_endpoint()
                hdrs = {"Authorization": f"Bearer {secret}"} if secret else {}
                req = urllib.request.Request(f"{base}/traffic", headers=hdrs, method="GET")
                with self._opener.open(req, timeout=10) as resp:
                    for raw_line in resp:
                        if self._stop_event.is_set():
                            break
                        line = raw_line.decode("utf-8", errors="ignore").strip()
                        if not line:
                            continue
                        try:
                            data = json.loads(line)
                            with self._traffic_lock:
                                self._traffic["up"] = int(data.get("up", 0))
                                self._traffic["down"] = int(data.get("down", 0))
                        except Exception:
                            pass
            except Exception:
                with self._traffic_lock:
                    self._traffic["up"] = 0
                    self._traffic["down"] = 0
                self._stop_event.wait(2.5)

    def get_traffic_snapshot(self) -> dict[str, int]:
        with self._traffic_lock:
            return dict(self._traffic)

    def process_status(self) -> dict[str, Any]:
        with self._proc_lock:
            proc = self._proc
            running = bool(proc is not None and proc.poll() is None)
            pid = proc.pid if running and proc else None
            uptime = int(time.time() - self._started_at) if running and self._started_at else 0
        return {
            "managed": self.manage_process,
            "binary_available": self.binary_available(),
            "running": running,
            "pid": pid,
            "uptime_sec": uptime,
            "restarts": self._restart_count,
        }

    # ==================== Mihomo REST API Client ====================

    def api_request(
        self,
        method: str,
        path: str,
        body: Any = None,
        timeout: float = 8.0,
        endpoint_override: Optional[tuple[str, str]] = None,
    ) -> Any:
        base, secret = endpoint_override if endpoint_override is not None else self.cfg_mgr.get_controller_endpoint()
        url = f"{base}{path}"
        hdrs: dict[str, str] = {}
        if secret:
            hdrs["Authorization"] = f"Bearer {secret}"
        data: Optional[bytes] = None
        if body is not None:
            data = json.dumps(body, ensure_ascii=False).encode("utf-8")
            hdrs["Content-Type"] = "application/json"
        req = urllib.request.Request(url, data=data, headers=hdrs, method=method)
        try:
            with self._opener.open(req, timeout=timeout) as resp:
                raw = resp.read()
                if not raw:
                    return {}
                try:
                    return json.loads(raw.decode("utf-8"))
                except Exception:
                    return {"raw": raw.decode("utf-8", errors="replace")}
        except urllib.error.HTTPError as e:
            err_body = ""
            try:
                err_body = e.read().decode("utf-8", errors="replace")
                parsed = json.loads(err_body)
                msg = parsed.get("message") or err_body
            except Exception:
                msg = err_body or str(e)
            raise MihomoError(f"mihomo API ({e.code}): {msg}", status=e.code)
        except Exception as e:
            raise MihomoError(f"无法连接 mihomo 控制接口: {e}", status=503)

    def get_version(
        self,
        endpoint_override: Optional[tuple[str, str]] = None,
    ) -> Optional[dict[str, Any]]:
        try:
            return self.api_request("GET", "/version", timeout=2.5, endpoint_override=endpoint_override)
        except MihomoError:
            return None

    def get_proxies(self) -> dict[str, Any]:
        return self.api_request("GET", "/proxies", timeout=5.0)

    def select_proxy(self, group_name: str, node_name: str) -> Any:
        enc = urllib.parse.quote(group_name, safe="")
        return self.api_request("PUT", f"/proxies/{enc}", {"name": node_name}, timeout=5.0)

    def test_proxy_delay(self, proxy_name: str, url: str, timeout_ms: int) -> dict[str, Any]:
        enc = urllib.parse.quote(proxy_name, safe="")
        qs = urllib.parse.urlencode({"url": url, "timeout": str(timeout_ms)})
        return self.api_request("GET", f"/proxies/{enc}/delay?{qs}", timeout=max(6.0, timeout_ms / 1000.0 + 3.0))

    def test_group_delay(self, group_name: str, url: str, timeout_ms: int) -> dict[str, Any]:
        enc = urllib.parse.quote(group_name, safe="")
        qs = urllib.parse.urlencode({"url": url, "timeout": str(timeout_ms)})
        return self.api_request("GET", f"/group/{enc}/delay?{qs}", timeout=max(10.0, timeout_ms / 1000.0 + 5.0))

    def get_providers(self) -> dict[str, Any]:
        return self.api_request("GET", "/providers/proxies", timeout=5.0)

    def update_provider(self, name: str) -> Any:
        enc = urllib.parse.quote(name, safe="")
        return self.api_request("PUT", f"/providers/proxies/{enc}", timeout=30.0)

    def healthcheck_provider(self, name: str) -> Any:
        enc = urllib.parse.quote(name, safe="")
        return self.api_request("GET", f"/providers/proxies/{enc}/healthcheck", timeout=30.0)

    def get_connections(self) -> dict[str, Any]:
        return self.api_request("GET", "/connections", timeout=5.0)

    def close_all_connections(self) -> Any:
        return self.api_request("DELETE", "/connections", timeout=5.0)

    def close_connection(self, conn_id: str) -> Any:
        enc = urllib.parse.quote(conn_id, safe="")
        return self.api_request("DELETE", f"/connections/{enc}", timeout=5.0)

    def get_rules(self) -> dict[str, Any]:
        return self.api_request("GET", "/rules", timeout=5.0)

    def patch_runtime_config(self, patch: dict[str, Any]) -> Any:
        return self.api_request("PATCH", "/configs", patch, timeout=5.0)

    def reload_config(
        self,
        endpoint_override: Optional[tuple[str, str]] = None,
    ) -> dict[str, Any]:
        return self.api_request(
            "PUT",
            "/configs?force=true",
            {"path": self.cfg_mgr.config_path},
            timeout=30.0,
            endpoint_override=endpoint_override,
        )

    def read_single_provider_cache(self, prov: dict[str, Any]) -> set[str]:
        """Parse local cached YAML for a single configured provider."""
        pname = str(prov.get("name") or "")
        rel = str(prov.get("path") or f"./providers/{pname}.yaml").strip()
        return self.cfg_mgr.read_provider_cache_nodes(rel)

    def get_provider_node_map(self) -> dict[str, set[str]]:
        """Map provider_name -> set of node names from live mihomo API, with per-provider disk fallback."""
        result: dict[str, set[str]] = {}
        try:
            data = self.get_providers()
            provs = data.get("providers") if isinstance(data, dict) else {}
            if isinstance(provs, dict):
                for pname, info in provs.items():
                    if not isinstance(info, dict):
                        continue
                    if str(info.get("vehicleType") or "").lower() == "compatible":
                        continue
                    names = {
                        str(p.get("name"))
                        for p in (info.get("proxies") or [])
                        if isinstance(p, dict) and p.get("name")
                    }
                    result[str(pname)] = names
        except Exception:
            pass

        # Per-provider disk YAML fallback for any configured provider missing or empty in live API
        for prov in self.cfg_mgr.list_providers():
            pname = prov["name"]
            if pname not in result or not result[pname]:
                cached = self.read_single_provider_cache(prov)
                if cached or pname not in result:
                    result[pname] = cached
        return result
