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

from app import ntfy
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
        store: Any = None,
        traffic_store: Any = None,
    ):
        self.cfg_mgr = cfg_mgr
        self.binary = binary
        self.manage_process = manage_process
        self.store = store
        self.traffic_store = traffic_store
        self._opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

        self._proc_lock = threading.RLock()
        self._proc: Optional[subprocess.Popen[str]] = None
        self._stop_event = threading.Event()
        self._restart_requested = threading.Event()
        self._wake_event = threading.Event()
        self._sup_thread: Optional[threading.Thread] = None
        self._traffic_thread: Optional[threading.Thread] = None
        self._patrol_thread: Optional[threading.Thread] = None
        self._watchdog_thread: Optional[threading.Thread] = None

        self._logs: collections.deque[dict[str, str]] = collections.deque(maxlen=500)
        self._logs_lock = threading.Lock()

        self._traffic: dict[str, int] = {"up": 0, "down": 0}
        self._memory: dict[str, int] = {"inuse": 0, "oslimit": 0}
        self._traffic_lock = threading.Lock()
        self._started_at: float = 0.0
        self._restart_count: int = 0
        self._alert_sent: dict[str, float] = {}
        self._alert_lock = threading.Lock()
        self._watchdog_lock = threading.Lock()
        self._watchdog_run_lock = threading.Lock()
        self._watchdog_state: dict[str, dict[str, Any]] = {}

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
        if not self.binary:
            return False
        if shutil.which(self.binary):
            return True
        return os.path.isfile(self.binary) and os.access(self.binary, os.X_OK)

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
        self._patrol_thread = threading.Thread(
            target=self._patrol_loop, name="mihomo-patrol", daemon=True
        )
        self._patrol_thread.start()
        self._watchdog_thread = threading.Thread(
            target=self._failover_watchdog_loop, name="mihomo-watchdog", daemon=True
        )
        self._watchdog_thread.start()

    def stop(self) -> None:
        self._stop_event.set()
        self._wake_event.set()
        self._terminate_proc()
        if self._sup_thread and self._sup_thread.is_alive():
            self._sup_thread.join(timeout=4)
        if self._watchdog_thread and self._watchdog_thread.is_alive():
            self._watchdog_thread.join(timeout=2)
        if self.traffic_store is not None:
            try:
                self.traffic_store.flush()
            except Exception:
                pass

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
            # Close the spawn/publication window: a stop/restart requested while Popen was running must still terminate this child.
            if self._stop_event.is_set() or self._restart_requested.is_set():
                self._terminate_proc()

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
            self._notify_alert(
                key="mihomo-crash",
                cooldown_sec=300.0,
                title="PROXY HUB // 内核异常退出",
                message=f"mihomo 进程意外退出 (exit={rc})，累计重启 {self._restart_count} 次，系统将在 {backoff:.1f}s 后自动拉起。",
                tags="warning,rotating_light",
                priority=4,
            )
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
                            up_v = int(data.get("up", 0))
                            down_v = int(data.get("down", 0))
                            with self._traffic_lock:
                                self._traffic["up"] = up_v
                                self._traffic["down"] = down_v
                            if self.traffic_store is not None:
                                self.traffic_store.record_sample(up_v, down_v)
                        except Exception:
                            pass
            except Exception:
                with self._traffic_lock:
                    self._traffic["up"] = 0
                    self._traffic["down"] = 0
                self._stop_event.wait(2.5)

    def _notify_alert(
        self,
        key: str,
        cooldown_sec: float,
        title: str,
        message: str,
        tags: str = "warning",
        priority: int = 3,
    ) -> None:
        if self.store is None:
            return
        now = time.time()
        with self._alert_lock:
            last = self._alert_sent.get(key, 0.0)
            if now - last < cooldown_sec:
                return
            self._alert_sent[key] = now
        sent = False
        try:
            cfg = self.store.get_settings()
            if cfg.get("ntfy_enabled"):
                ok, info = ntfy.push(cfg, title=title, message=message, tags=tags, priority=priority)
                if ok:
                    sent = True
                else:
                    ch = str(cfg.get("notify_channel") or "ntfy").strip().lower()
                    self._append_log("warning", f"告警推送 ({ch}) 未送达 ({key}): {info}")
        except Exception:
            pass
        if not sent:
            with self._alert_lock:
                if self._alert_sent.get(key) == now:
                    self._alert_sent.pop(key, None)

    def _read_proc_memory(self) -> tuple[int, int]:
        """Read resident set size (VmRSS) of the managed mihomo subprocess from /proc on Linux."""
        with self._proc_lock:
            proc = self._proc
            pid = proc.pid if (proc is not None and proc.poll() is None) else None
        if not pid:
            return 0, 0
        inuse = 0
        oslimit = 0
        try:
            with open(f"/proc/{pid}/status", "r", encoding="utf-8", errors="ignore") as f:
                for line in f:
                    if line.startswith("VmRSS:"):
                        parts = line.split()
                        if len(parts) >= 2 and parts[1].isdigit():
                            inuse = int(parts[1]) * 1024
                        break
        except OSError:
            return 0, 0
        for cg_path in ("/sys/fs/cgroup/memory.max", "/sys/fs/cgroup/memory/memory.limit_in_bytes"):
            try:
                with open(cg_path, "r", encoding="utf-8") as f:
                    raw = f.read().strip()
                if raw.isdigit():
                    val = int(raw)
                    # Ignore kernel "unlimited" sentinel values (>= 1 TiB)
                    if 0 < val < (1 << 40):
                        oslimit = val
                        break
            except OSError:
                continue
        return inuse, oslimit

    def _sample_memory_once(self) -> None:
        inuse = 0
        oslimit = 0
        try:
            base, secret = self.cfg_mgr.get_controller_endpoint()
            hdrs = {"Authorization": f"Bearer {secret}"} if secret else {}
            req = urllib.request.Request(f"{base}/memory", headers=hdrs, method="GET")
            with self._opener.open(req, timeout=3.0) as resp:
                for raw_line in resp:
                    line = raw_line.decode("utf-8", errors="ignore").strip()
                    if not line:
                        continue
                    data = json.loads(line)
                    inuse = int(data.get("inuse", 0))
                    oslimit = int(data.get("oslimit", 0))
                    break
        except Exception:
            pass
        if inuse <= 0:
            p_inuse, p_limit = self._read_proc_memory()
            if p_inuse > 0:
                inuse = p_inuse
                if oslimit <= 0:
                    oslimit = p_limit
        if inuse > 0:
            with self._traffic_lock:
                self._memory["inuse"] = inuse
                self._memory["oslimit"] = oslimit

    def _patrol_providers_once(self) -> None:
        if self.store is None:
            return
        cfg = self.store.get_settings()
        if not cfg.get("ntfy_enabled"):
            return
        expiry_days = int(cfg.get("expiry_alert_days", 7))
        traffic_pct = int(cfg.get("traffic_alert_pct", 85))
        today = datetime.datetime.now().strftime("%Y-%m-%d")
        now_ts = time.time()
        try:
            raw = self.get_providers()
        except Exception:
            return
        provs = raw.get("providers") if isinstance(raw, dict) else {}
        if not isinstance(provs, dict):
            return
        configured = {p["name"] for p in self.cfg_mgr.list_providers()}
        for pname, info in provs.items():
            if pname not in configured or not isinstance(info, dict):
                continue
            proxies = info.get("proxies") or []
            if len(proxies) == 0:
                self._notify_alert(
                    key=f"prov-empty-{pname}-{today}",
                    cooldown_sec=86400.0,
                    title=f"PROXY HUB // 订阅「{pname}」无可用节点",
                    message=f"订阅源 {pname} 当前节点数为 0，请检查订阅地址或手动刷新。",
                    tags="warning",
                    priority=4,
                )
            sub = info.get("subscriptionInfo") or {}
            if not isinstance(sub, dict):
                continue
            try:
                exp = int(sub.get("Expire") or 0)
            except (TypeError, ValueError):
                exp = 0
            if exp > 0:
                days_left = (exp - now_ts) / 86400.0
                if days_left <= 0:
                    self._notify_alert(
                        key=f"prov-expired-{pname}-{today}",
                        cooldown_sec=86400.0,
                        title=f"PROXY HUB // 订阅「{pname}」已过期",
                        message=f"订阅源 {pname} 已于 {datetime.datetime.fromtimestamp(exp).strftime('%Y-%m-%d')} 到期，请及时续费。",
                        tags="rotating_light",
                        priority=4,
                    )
                elif days_left <= expiry_days:
                    self._notify_alert(
                        key=f"prov-expiring-{pname}-{today}",
                        cooldown_sec=86400.0,
                        title=f"PROXY HUB // 订阅「{pname}」即将到期",
                        message=f"订阅源 {pname} 剩余 {max(1, int(days_left))} 天（到期日 {datetime.datetime.fromtimestamp(exp).strftime('%Y-%m-%d')}）。",
                        tags="hourglass",
                        priority=3,
                    )
            try:
                total = int(sub.get("Total") or 0)
                used = int(sub.get("Upload") or 0) + int(sub.get("Download") or 0)
            except (TypeError, ValueError):
                total = 0
                used = 0
            if total > 0:
                pct = used * 100.0 / total
                if pct >= 95.0:
                    self._notify_alert(
                        key=f"prov-traffic95-{pname}-{today}",
                        cooldown_sec=86400.0,
                        title=f"PROXY HUB // 订阅「{pname}」流量告警 ({pct:.1f}%)",
                        message=f"订阅源 {pname} 已用流量达 {pct:.1f}%（{used / (1024**3):.2f} / {total / (1024**3):.2f} GB），即将耗尽。",
                        tags="rotating_light",
                        priority=4,
                    )
                elif pct >= traffic_pct:
                    self._notify_alert(
                        key=f"prov-traffic-{pname}-{today}",
                        cooldown_sec=86400.0,
                        title=f"PROXY HUB // 订阅「{pname}」流量提醒 ({pct:.1f}%)",
                        message=f"订阅源 {pname} 已用流量达 {pct:.1f}%（阈值 {traffic_pct}%）。",
                        tags="chart_with_upwards_trend",
                        priority=3,
                    )

    def _patrol_loop(self) -> None:
        """Periodic lightweight loop: sample mihomo /memory (15s) & patrol subscriptions (15m)."""
        last_patrol = time.time() - 840.0  # first patrol ~60s after boot
        # Sample memory shortly after boot so UI shows real RSS immediately without waiting 15s
        if not self._stop_event.wait(2.0):
            self._sample_memory_once()
        while not self._stop_event.wait(15.0):
            self._sample_memory_once()
            now = time.time()
            if now - last_patrol >= 900.0:
                last_patrol = now
                try:
                    self._patrol_providers_once()
                except Exception as e:
                    self._append_log("warning", f"订阅巡检异常: {e}")

    def _watchdog_settings(self) -> tuple[bool, int, int, str, int]:
        cfg = self.store.get_settings() if self.store is not None else {}
        enabled = bool(cfg.get("failover_watchdog_enabled", True))
        try:
            interval = max(10, min(120, int(cfg.get("failover_probe_interval", 15))))
        except (TypeError, ValueError):
            interval = 15
        try:
            max_fails = max(1, min(5, int(cfg.get("failover_max_fails", 2))))
        except (TypeError, ValueError):
            max_fails = 2
        test_url = str(cfg.get("test_url") or "https://www.gstatic.com/generate_204").strip()
        if not test_url:
            test_url = "https://www.gstatic.com/generate_204"
        try:
            timeout_ms = max(500, min(15000, int(cfg.get("test_timeout_ms", 3000))))
        except (TypeError, ValueError):
            timeout_ms = 3000
        return enabled, interval, max_fails, test_url, timeout_ms

    @staticmethod
    def _default_watchdog_entry() -> dict[str, Any]:
        return {
            "fail_streak": 0,
            "switch_count": 0,
            "last_switch_at": "",
            "last_switch_from": "",
            "last_switch_to": "",
        }

    def get_watchdog_status(self) -> dict[str, Any]:
        enabled, interval, max_fails, _, _ = self._watchdog_settings()
        with self._watchdog_lock:
            groups_copy = {k: dict(v) for k, v in self._watchdog_state.items()}
        return {
            "enabled": enabled,
            "probe_interval": interval,
            "max_fails": max_fails,
            "groups": groups_copy,
        }

    def _run_watchdog_once(self) -> None:
        if not self._watchdog_run_lock.acquire(blocking=False):
            return
        try:
            enabled, _, max_fails, test_url, timeout_ms = self._watchdog_settings()
            if not enabled:
                return

            try:
                p_resp = self.get_proxies()
            except MihomoError:
                return
            runtime_proxies = p_resp.get("proxies") if isinstance(p_resp, dict) else None
            if not isinstance(runtime_proxies, dict):
                return

            cfg_groups = self.cfg_mgr.list_groups()
            eligible_names = {
                str(g["name"])
                for g in cfg_groups
                if g.get("type") in ("url-test", "fallback")
            }
            with self._watchdog_lock:
                for stale in [k for k in self._watchdog_state if k not in eligible_names]:
                    self._watchdog_state.pop(stale, None)

            builtin_skip = {"DIRECT", "REJECT", "REJECT-DROP", "PASS", "COMPATIBLE"}
            for g in cfg_groups:
                if self._stop_event.is_set():
                    break
                if g.get("type") not in ("url-test", "fallback"):
                    continue
                gname = str(g["name"])
                rt = runtime_proxies.get(gname)
                if not isinstance(rt, dict):
                    continue
                all_nodes = rt.get("all")
                if not isinstance(all_nodes, list) or len(all_nodes) < 2:
                    continue
                now_node = str(rt.get("now") or "").strip()
                if not now_node or now_node.upper() in builtin_skip:
                    continue

                probe_ok = False
                try:
                    d_resp = self.test_proxy_delay(now_node, test_url, timeout_ms)
                    delay_val = int(d_resp.get("delay") or 0) if isinstance(d_resp, dict) else 0
                    if delay_val > 0:
                        probe_ok = True
                except Exception:
                    probe_ok = False

                if probe_ok:
                    with self._watchdog_lock:
                        entry = self._watchdog_state.setdefault(gname, self._default_watchdog_entry())
                        entry["fail_streak"] = 0
                    continue

                with self._watchdog_lock:
                    entry = self._watchdog_state.setdefault(gname, self._default_watchdog_entry())
                    entry["fail_streak"] = int(entry.get("fail_streak", 0)) + 1
                    cur_streak = entry["fail_streak"]

                if cur_streak < max_fails:
                    continue

                self._append_log(
                    "warning",
                    f"Watchdog 探测策略组「{gname}」当前节点 {now_node} 连续 {cur_streak} 次失败，触发全组实时重测",
                )
                delays: dict[str, Any] = {}
                try:
                    raw_delays = self.test_group_delay(gname, test_url, timeout_ms)
                    if isinstance(raw_delays, dict):
                        delays = raw_delays
                except MihomoError as e:
                    if e.status not in (408, 504):
                        self._append_log("warning", f"Watchdog 触发策略组「{gname}」全组重测异常: {e}")
                        continue
                    delays = {}
                except Exception as e:
                    self._append_log("warning", f"Watchdog 触发策略组「{gname}」全组重测异常: {e}")
                    continue

                alive_delays: dict[str, int] = {}
                for nkey, nval in delays.items():
                    try:
                        dv = int(nval)
                    except (TypeError, ValueError):
                        continue
                    if dv > 0:
                        alive_delays[str(nkey)] = dv

                new_now = ""
                try:
                    after_resp = self.get_proxies()
                    after_proxies = after_resp.get("proxies") if isinstance(after_resp, dict) else {}
                    after_rt = after_proxies.get(gname) if isinstance(after_proxies, dict) else None
                    if isinstance(after_rt, dict):
                        new_now = str(after_rt.get("now") or "").strip()
                except Exception:
                    new_now = ""

                if new_now and new_now != now_node:
                    new_delay = alive_delays.get(new_now)
                    delay_note = f" ({new_delay}ms)" if new_delay else ""
                    self._append_log(
                        "info",
                        f"Watchdog 故障转移：策略组「{gname}」已切换 {now_node} → {new_now}{delay_note}",
                    )
                    now_ts = datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
                    with self._watchdog_lock:
                        entry = self._watchdog_state.setdefault(gname, self._default_watchdog_entry())
                        entry["fail_streak"] = 0
                        entry["switch_count"] = int(entry.get("switch_count", 0)) + 1
                        entry["last_switch_at"] = now_ts
                        entry["last_switch_from"] = now_node
                        entry["last_switch_to"] = new_now
                elif not alive_delays:
                    self._append_log(
                        "error",
                        f"Watchdog 告警：策略组「{gname}」全组节点均超时不可用（当前节点 {now_node}）",
                    )
                    with self._watchdog_lock:
                        entry = self._watchdog_state.setdefault(gname, self._default_watchdog_entry())
                        entry["fail_streak"] = 0
                    self._notify_alert(
                        key=f"watchdog-group-down-{gname}",
                        cooldown_sec=300.0,
                        title=f"PROXY HUB // 策略组「{gname}」全节点不可用",
                        message=(
                            f"策略组 {gname} 当前节点 {now_node} 连续 {cur_streak} 次探测超时，"
                            "全组重测后所有节点均无响应，请检查订阅节点或上游网络。"
                        ),
                        tags="warning,rotating_light",
                        priority=4,
                    )
                else:
                    with self._watchdog_lock:
                        entry = self._watchdog_state.setdefault(gname, self._default_watchdog_entry())
                        entry["fail_streak"] = 0
        finally:
            self._watchdog_run_lock.release()

    def _failover_watchdog_loop(self) -> None:
        """Active failover watchdog: probes active `now` node of smart groups and triggers group retest on blackhole."""
        if self._stop_event.wait(5.0):
            return
        while not self._stop_event.is_set():
            try:
                self._run_watchdog_once()
            except Exception as e:
                self._append_log("warning", f"Watchdog 巡检异常: {e}")
            _, interval, _, _, _ = self._watchdog_settings()
            if self._stop_event.wait(float(interval)):
                break

    def get_traffic_snapshot(self) -> dict[str, int]:
        with self._traffic_lock:
            return dict(self._traffic)

    def get_memory_snapshot(self) -> dict[str, int]:
        with self._traffic_lock:
            snap = dict(self._memory)
        if snap.get("inuse", 0) <= 0:
            p_inuse, p_limit = self._read_proc_memory()
            if p_inuse > 0:
                snap = {"inuse": p_inuse, "oslimit": p_limit}
                with self._traffic_lock:
                    self._memory["inuse"] = p_inuse
                    self._memory["oslimit"] = p_limit
        return snap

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

    def close_connection(self, conn_id: str) -> Any:
        enc = urllib.parse.quote(conn_id, safe="")
        return self.api_request("DELETE", f"/connections/{enc}", timeout=5.0)

    def get_rules(self) -> dict[str, Any]:
        return self.api_request("GET", "/rules", timeout=5.0)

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
