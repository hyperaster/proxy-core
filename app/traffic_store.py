# -*- coding: utf-8 -*-
"""Incremental daily/monthly traffic counter persistence."""
from __future__ import annotations

import datetime
import json
import os
import threading
import time
from typing import Any


class TrafficStore:
    def __init__(self, data_dir: str, flush_interval_sec: float = 30.0):
        self.hub_dir = os.path.join(os.path.abspath(data_dir), "hub")
        os.makedirs(self.hub_dir, exist_ok=True)
        self.stats_path = os.path.join(self.hub_dir, "traffic_stats.json")
        self.flush_interval_sec = max(5.0, float(flush_interval_sec))
        self._lock = threading.Lock()
        self._flush_lock = threading.Lock()
        self._daily: dict[str, dict[str, int]] = {}
        self._version = 0
        self._dirty = False
        self._last_flush = time.time()
        self._load()

    def _load(self) -> None:
        try:
            with open(self.stats_path, encoding="utf-8") as f:
                raw = json.load(f)
            if not isinstance(raw, dict) or not isinstance(raw.get("daily"), dict):
                self._daily = {}
                return
            raw_daily = raw["daily"]
            cleaned: dict[str, dict[str, int]] = {}
            for day, vals in raw_daily.items():
                if not (isinstance(day, str) and len(day) == 10 and isinstance(vals, dict)):
                    continue
                try:
                    if datetime.datetime.strptime(day, "%Y-%m-%d").strftime("%Y-%m-%d") != day:
                        continue
                    up = max(0, int(vals.get("up", 0)))
                    down = max(0, int(vals.get("down", 0)))
                except (TypeError, ValueError, OverflowError):
                    continue
                cleaned[day] = {"up": up, "down": down}
            self._daily = cleaned
            self._prune_old_days_locked()
            if cleaned != raw_daily:
                self._dirty = True
        except (OSError, ValueError, TypeError):
            self._daily = {}

    def _prune_old_days_locked(self) -> None:
        if len(self._daily) <= 90:
            return
        keys = sorted(self._daily.keys())
        for k in keys[:-90]:
            self._daily.pop(k, None)

    def record_sample(self, up: int, down: int) -> None:
        up_v = max(0, int(up))
        down_v = max(0, int(down))
        now = time.time()
        today = datetime.datetime.now().strftime("%Y-%m-%d")
        should_flush = False
        with self._lock:
            if up_v > 0 or down_v > 0:
                rec = self._daily.get(today)
                if rec is None:
                    rec = {"up": 0, "down": 0}
                    self._daily[today] = rec
                    self._prune_old_days_locked()
                rec["up"] += up_v
                rec["down"] += down_v
                self._version += 1
                self._dirty = True
            if self._dirty and (now - self._last_flush) >= self.flush_interval_sec:
                should_flush = True
        if should_flush:
            self.flush()

    def flush(self) -> None:
        with self._flush_lock:
            with self._lock:
                if not self._dirty and os.path.exists(self.stats_path):
                    return
                snapshot = {"daily": {k: dict(v) for k, v in sorted(self._daily.items())}}
                version = self._version
            try:
                tmp = self.stats_path + ".tmp"
                with open(tmp, "w", encoding="utf-8") as f:
                    json.dump(snapshot, f, ensure_ascii=False, indent=2)
                    f.flush()
                    os.fsync(f.fileno())
                os.replace(tmp, self.stats_path)
                with self._lock:
                    if self._version == version:
                        self._dirty = False
                    self._last_flush = time.time()
            except Exception:
                with self._lock:
                    self._dirty = True

    def get_summary(self) -> dict[str, Any]:
        now_dt = datetime.datetime.now()
        today = now_dt.strftime("%Y-%m-%d")
        month_prefix = now_dt.strftime("%Y-%m-")
        with self._lock:
            t_rec = self._daily.get(today, {"up": 0, "down": 0})
            m_up = 0
            m_down = 0
            recent_days: list[dict[str, Any]] = []
            for day, vals in sorted(self._daily.items()):
                if day.startswith(month_prefix):
                    m_up += vals["up"]
                    m_down += vals["down"]
                recent_days.append({"day": day, "up": vals["up"], "down": vals["down"]})
        return {
            "today": today,
            "today_up": t_rec["up"],
            "today_down": t_rec["down"],
            "month": month_prefix[:-1],
            "month_up": m_up,
            "month_down": m_down,
            "recent_days": recent_days[-14:],
        }
