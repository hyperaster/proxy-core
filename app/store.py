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
    "test_timeout_ms": 5000,
    "auto_reload": True,
    "ntfy_enabled": False,
    "ntfy_host": "",
    "ntfy_base": "",
    "ntfy_token": "",
    "ntfy_topic": "",
    "expiry_alert_days": 7,
    "traffic_alert_pct": 85,
}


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
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(obj, f, ensure_ascii=False, indent=2)
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp, path)

    def get_jwt_secret(self) -> str:
        with self._lock:
            data = self.read_json(self.secret_path, {})
            if isinstance(data, dict) and data.get("jwt_secret"):
                return str(data["jwt_secret"])
            sec = secrets.token_hex(32)
            self.write_json(self.secret_path, {"jwt_secret": sec})
            return sec

    def get_settings(self) -> dict[str, Any]:
        with self._lock:
            raw = self.read_json(self.settings_path, {})
            if not isinstance(raw, dict):
                raw = {}
            out = {**DEFAULT_SETTINGS, **raw}
            out["display_host"] = str(out.get("display_host", "") or "").strip()
            out["test_url"] = str(out.get("test_url") or DEFAULT_SETTINGS["test_url"]).strip()
            try:
                out["test_interval"] = max(30, min(86400, int(out.get("test_interval", 300))))
            except Exception:
                out["test_interval"] = 300
            try:
                out["test_timeout_ms"] = max(500, min(30000, int(out.get("test_timeout_ms", 5000))))
            except Exception:
                out["test_timeout_ms"] = 5000
            out["auto_reload"] = bool(out.get("auto_reload", True))
            out["ntfy_enabled"] = bool(out.get("ntfy_enabled", False))
            out["ntfy_host"] = str(out.get("ntfy_host", "") or "").strip()
            out["ntfy_base"] = str(out.get("ntfy_base", "") or "").strip()
            out["ntfy_token"] = str(out.get("ntfy_token", "") or "").strip()
            out["ntfy_topic"] = str(out.get("ntfy_topic", "") or "").strip()
            try:
                out["expiry_alert_days"] = max(1, min(90, int(out.get("expiry_alert_days", 7))))
            except Exception:
                out["expiry_alert_days"] = 7
            try:
                out["traffic_alert_pct"] = max(50, min(99, int(out.get("traffic_alert_pct", 85))))
            except Exception:
                out["traffic_alert_pct"] = 85
            return out

    def save_settings(self, patch: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            cur = self.get_settings()
            for k in DEFAULT_SETTINGS:
                if k in patch:
                    cur[k] = patch[k]
            self.write_json(self.settings_path, cur)
            return self.get_settings()

    # ==================== Multi-User Account Store ====================

    def _load_users_raw(self) -> list[dict[str, Any]]:
        raw = self.read_json(self.users_path, [])
        return raw if isinstance(raw, list) else []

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

    def list_users(self) -> list[dict[str, Any]]:
        with self._lock:
            return [self._pub_user(u) for u in self._load_users_raw()]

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

    def create_user(self, username: str, password_hash: str, is_admin: bool = False) -> dict[str, Any]:
        uname = username.strip()
        if not uname or len(uname) > 48 or any(ch.isspace() for ch in uname):
            raise ValueError("用户名不能为空、不可包含空格且不超过 48 个字符")
        with self._lock:
            users = self._load_users_raw()
            if any(str(u.get("username", "")).lower() == uname.lower() for u in users):
                raise ValueError("该用户名已存在")
            next_id = max((int(u.get("id", 0)) for u in users), default=0) + 1
            rec = {
                "id": next_id,
                "username": uname,
                "password_hash": password_hash,
                "is_admin": bool(is_admin),
                "token_version": 1,
                "created_at": now_iso(),
            }
            users.append(rec)
            self.write_json(self.users_path, users)
            return self._pub_user(rec)

    def update_user(
        self,
        user_id: int,
        username: Optional[str] = None,
        password_hash: Optional[str] = None,
        is_admin: Optional[bool] = None,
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

            if is_admin is not None:
                want_admin = bool(is_admin)
                if target.get("is_admin") and not want_admin:
                    admin_cnt = sum(1 for u in users if u.get("is_admin"))
                    if admin_cnt <= 1:
                        raise ValueError("系统至少需要保留一名管理员")
                target["is_admin"] = want_admin

            if password_hash is not None:
                target["password_hash"] = password_hash
                target["token_version"] = int(target.get("token_version", 1)) + 1

            self.write_json(self.users_path, users)
            return dict(target)

    def delete_user(self, user_id: int) -> None:
        with self._lock:
            users = self._load_users_raw()
            target = None
            for u in users:
                if int(u.get("id", -1)) == int(user_id):
                    target = u
                    break
            if target is None:
                raise ValueError("账号不存在")
            if target.get("is_admin"):
                admin_cnt = sum(1 for u in users if u.get("is_admin"))
                if admin_cnt <= 1:
                    raise ValueError("系统至少需要保留一名管理员")
            users = [u for u in users if int(u.get("id", -1)) != int(user_id)]
            self.write_json(self.users_path, users)
