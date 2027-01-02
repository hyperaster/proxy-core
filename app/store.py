# -*- coding: utf-8 -*-
"""Atomic JSON persistence for PROXY HUB users, auth secret, and UI preferences."""
from __future__ import annotations

import datetime
import json
import os
import secrets
import threading
from typing import Any, Optional

DEFAULT_SETTINGS = {
    "display_host": "",
    "test_url": "https://www.gstatic.com/generate_204",
    "test_interval": 300,
    "test_timeout_ms": 3000,
    "auto_reload": True,
    "ntfy_enabled": False,
    "ntfy_host": "",
    "ntfy_base": "",
    "ntfy_token": "",
    "ntfy_topic": "",
    "expiry_alert_days": 7,
    "traffic_alert_pct": 85,
    "failover_watchdog_enabled": True,
    "failover_probe_interval": 15,
    "failover_max_fails": 2,
    "notify_channel": "ntfy",
    "mail_to": "",
    "mail_relay_host": "",
    "mail_from": "",
    "mail_security": "none",
    "mail_username": "",
    "mail_password": "",
    "mail_subject_prefix": "[PROXY HUB]",
}

ALLOWED_NOTIFY_CHANNELS = ("ntfy", "email")
ALLOWED_MAIL_SECURITIES = ("none", "starttls", "ssl", "tls")


def now_iso() -> str:
    return datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")


class DataStore:
    def __init__(self, data_dir: str):
        self.data_dir = os.path.abspath(data_dir)
        self._lock = threading.RLock()
        os.makedirs(os.path.join(self.data_dir, "hub"), exist_ok=True)
        self.hub_dir = os.path.join(self.data_dir, "hub")
        self.settings_path = os.path.join(self.hub_dir, "settings.json")
        self.users_path = os.path.join(self.hub_dir, "users.json")
        self.secret_path = os.path.join(self.hub_dir, "auth_secret.json")

    def read_json(self, path: str, default=None):
        try:
            with open(path, encoding="utf-8") as f:
                return json.load(f)
        except Exception:
            return {} if default is None else default

    def write_json(self, path: str, obj: Any) -> None:
        with self._lock:
            d = os.path.dirname(path)
            if d:
                os.makedirs(d, exist_ok=True)
            tmp = path + ".tmp"
            try:
                with open(tmp, "w", encoding="utf-8") as f:
                    json.dump(obj, f, ensure_ascii=False, indent=2)
                    f.flush()
                    os.fsync(f.fileno())
                os.replace(tmp, path)
            except Exception:
                try:
                    os.unlink(tmp)
                except OSError:
                    pass
                raise

    def get_jwt_secret(self) -> str:
        with self._lock:
            data = self.read_json(self.secret_path, {})
            if isinstance(data, dict) and data.get("jwt_secret"):
                return str(data["jwt_secret"])
            sec = secrets.token_hex(32)
            self.write_json(self.secret_path, {"jwt_secret": sec})
            return sec

    @staticmethod
    def _to_bool(value: Any, default: bool) -> bool:
        if isinstance(value, bool):
            return value
        if isinstance(value, int) and value in (0, 1):
            return bool(value)
        if isinstance(value, str):
            sval = value.strip().lower()
            if sval in ("true", "1", "yes", "on"):
                return True
            if sval in ("false", "0", "no", "off", ""):
                return False
        return default

    def _normalize_settings(self, raw: Any) -> dict[str, Any]:
        if not isinstance(raw, dict):
            raw = {}
        out = {**DEFAULT_SETTINGS, **raw}
        for k in (
            "display_host",
            "test_url",
            "ntfy_host",
            "ntfy_base",
            "ntfy_token",
            "ntfy_topic",
            "mail_to",
            "mail_relay_host",
            "mail_from",
            "mail_username",
        ):
            val = out.get(k)
            out[k] = str(val).strip() if val is not None else ""
        if out.get("mail_password") is None:
            out["mail_password"] = ""
        else:
            out["mail_password"] = str(out["mail_password"])
        if raw.get("mail_subject_prefix") is None:
            out["mail_subject_prefix"] = DEFAULT_SETTINGS["mail_subject_prefix"]
        else:
            out["mail_subject_prefix"] = str(raw["mail_subject_prefix"]).strip()
        if not out["test_url"]:
            out["test_url"] = DEFAULT_SETTINGS["test_url"]
        try:
            out["test_interval"] = max(30, min(86400, int(out.get("test_interval", 300))))
        except Exception:
            out["test_interval"] = 300
        try:
            out["test_timeout_ms"] = max(500, min(30000, int(out.get("test_timeout_ms", 3000))))
        except Exception:
            out["test_timeout_ms"] = 3000
        out["auto_reload"] = self._to_bool(out.get("auto_reload"), True)
        out["ntfy_enabled"] = self._to_bool(out.get("ntfy_enabled"), False)
        out["failover_watchdog_enabled"] = self._to_bool(out.get("failover_watchdog_enabled"), True)
        try:
            out["failover_probe_interval"] = max(10, min(120, int(out.get("failover_probe_interval", 15))))
        except Exception:
            out["failover_probe_interval"] = 15
        try:
            out["failover_max_fails"] = max(1, min(5, int(out.get("failover_max_fails", 2))))
        except Exception:
            out["failover_max_fails"] = 2
        try:
            out["expiry_alert_days"] = max(1, min(90, int(out.get("expiry_alert_days", 7))))
        except Exception:
            out["expiry_alert_days"] = 7
        try:
            out["traffic_alert_pct"] = max(50, min(99, int(out.get("traffic_alert_pct", 85))))
        except Exception:
            out["traffic_alert_pct"] = 85
        ch = str(out.get("notify_channel") or "ntfy").strip().lower()
        out["notify_channel"] = ch if ch in ALLOWED_NOTIFY_CHANNELS else "ntfy"
        raw_sec = str(raw.get("mail_security") or "").strip().lower()
        if not raw_sec:
            raw_sec = os.environ.get("MAIL_SECURITY", "").strip().lower()
        out["mail_security"] = raw_sec if raw_sec in ALLOWED_MAIL_SECURITIES else "none"
        return out

    def get_settings(self) -> dict[str, Any]:
        with self._lock:
            return self._normalize_settings(self.read_json(self.settings_path, {}))

    def save_settings(self, patch: dict[str, Any]) -> dict[str, Any]:
        if not isinstance(patch, dict):
            raise ValueError("配置更新必须为 JSON 对象")
        bool_keys = ("auto_reload", "ntfy_enabled", "failover_watchdog_enabled")
        str_keys = (
            "display_host",
            "test_url",
            "ntfy_host",
            "ntfy_base",
            "ntfy_token",
            "ntfy_topic",
            "notify_channel",
            "mail_to",
            "mail_relay_host",
            "mail_from",
            "mail_security",
            "mail_username",
            "mail_password",
            "mail_subject_prefix",
        )
        int_keys = (
            "test_interval",
            "test_timeout_ms",
            "expiry_alert_days",
            "traffic_alert_pct",
            "failover_probe_interval",
            "failover_max_fails",
        )
        with self._lock:
            cur = self.get_settings()
            for k in DEFAULT_SETTINGS:
                if k not in patch:
                    continue
                val = patch[k]
                if k in bool_keys:
                    if not isinstance(val, bool):
                        raise ValueError(f"{k} 必须为布尔值")
                    cur[k] = val
                elif k in str_keys:
                    if val is None:
                        cur[k] = ""
                    elif not isinstance(val, str):
                        raise ValueError(f"{k} 必须为字符串")
                    elif k == "mail_password":
                        cur[k] = val
                    elif k == "notify_channel":
                        ch = val.strip().lower() or "ntfy"
                        if ch not in ALLOWED_NOTIFY_CHANNELS:
                            raise ValueError("通知渠道仅支持 ntfy 或 email")
                        cur[k] = ch
                    elif k == "mail_security":
                        sec = val.strip().lower() or "none"
                        if sec not in ALLOWED_MAIL_SECURITIES:
                            raise ValueError("邮件加密方式仅支持 none、starttls、ssl 或 tls")
                        cur[k] = sec
                    else:
                        cur[k] = val.strip()
                elif k in int_keys:
                    if isinstance(val, bool):
                        raise ValueError(f"{k} 必须为整数")
                    try:
                        cur[k] = int(val)
                    except (TypeError, ValueError):
                        raise ValueError(f"{k} 必须为整数")
                else:
                    cur[k] = val
            normalized = self._normalize_settings(cur)
            self.write_json(self.settings_path, normalized)
            return normalized

    # ==================== Single-Admin Account Store ====================

    def _load_users_raw(self) -> list[dict[str, Any]]:
        raw = self.read_json(self.users_path, [])
        if not isinstance(raw, list):
            return []
        valid: list[dict[str, Any]] = []
        for u in raw:
            if not isinstance(u, dict):
                continue
            uid = u.get("id")
            if isinstance(uid, bool):
                continue
            try:
                int(uid)
            except (TypeError, ValueError, OverflowError):
                continue
            if not isinstance(u.get("username"), str) or not u["username"].strip():
                continue
            valid.append(u)
        return valid

    @staticmethod
    def _pub_user(u: dict[str, Any]) -> dict[str, Any]:
        return {
            "id": int(u["id"]),
            "username": str(u["username"]),
            "is_admin": bool(u.get("is_admin", False)),
            "created_at": str(u.get("created_at", "")),
        }

    def count_users(self) -> int:
        with self._lock:
            return len(self._load_users_raw())

    def get_user_by_id(self, user_id: int, include_secrets: bool = False) -> Optional[dict[str, Any]]:
        with self._lock:
            for u in self._load_users_raw():
                if int(u.get("id", -1)) == int(user_id):
                    return dict(u) if include_secrets else self._pub_user(u)
            return None

    def get_user_by_username(self, username: str, include_secrets: bool = False) -> Optional[dict[str, Any]]:
        target = username.strip().lower()
        with self._lock:
            for u in self._load_users_raw():
                if str(u.get("username", "")).strip().lower() == target:
                    return dict(u) if include_secrets else self._pub_user(u)
            return None

    def setup_admin(self, username: str, password_hash: str) -> dict[str, Any]:
        """Atomically create the initial admin user only if no users exist yet."""
        uname = username.strip()
        if not uname or len(uname) > 48 or any(ch.isspace() for ch in uname):
            raise ValueError("用户名不能为空、不可包含空格且不超过 48 个字符")
        with self._lock:
            users = self._load_users_raw()
            if len(users) > 0:
                raise PermissionError("系统已完成初始化")
            rec = {
                "id": 1,
                "username": uname,
                "password_hash": password_hash,
                "is_admin": True,
                "token_version": 1,
                "created_at": now_iso(),
            }
            users.append(rec)
            self.write_json(self.users_path, users)
            return self._pub_user(rec)

    def bump_token_version(self, user_id: int) -> Optional[dict[str, Any]]:
        """Increment the account token_version to revoke all previously issued tokens."""
        with self._lock:
            users = self._load_users_raw()
            for u in users:
                if int(u.get("id", -1)) == int(user_id):
                    u["token_version"] = int(u.get("token_version", 1)) + 1
                    self.write_json(self.users_path, users)
                    return dict(u)
            return None

    def update_user(
        self,
        user_id: int,
        username: Optional[str] = None,
        password_hash: Optional[str] = None,
    ) -> dict[str, Any]:
        with self._lock:
            users = self._load_users_raw()
            target = None
            for u in users:
                if int(u.get("id", -1)) == int(user_id):
                    target = u
                    break
            if target is None:
                raise ValueError("账号不存在")

            if username is not None:
                uname = username.strip()
                if not uname or len(uname) > 48 or any(ch.isspace() for ch in uname):
                    raise ValueError("用户名不能为空、不可包含空格且不超过 48 个字符")
                if any(
                    int(u.get("id", -1)) != int(user_id)
                    and str(u.get("username", "")).lower() == uname.lower()
                    for u in users
                ):
                    raise ValueError("该用户名已被占用")
                target["username"] = uname

            if password_hash is not None:
                target["password_hash"] = password_hash
                target["token_version"] = int(target.get("token_version", 1)) + 1

            self.write_json(self.users_path, users)
            return dict(target)
