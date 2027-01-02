# -*- coding: utf-8 -*-
"""HTTP/1.1 API and SPA server for PROXY HUB (proxy-core)."""
from __future__ import annotations

import json
import ipaddress
import mimetypes
import os
import socket
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Optional
from urllib.parse import parse_qs, unquote, urlsplit

from app import ntfy
from app.auth import AuthService, hash_password, verify_password
from app.mihomo_config import BUILTIN_PROXIES, MihomoConfigManager
from app.mihomo_supervisor import MihomoError, MihomoSupervisor
from app.store import DataStore

APP_VERSION = "0.3.8"
NTFY_TOKEN_MASK = "********"

_UI_STR_KEYS = (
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
_UI_BOOL_KEYS = ("auto_reload", "ntfy_enabled", "failover_watchdog_enabled")
_UI_INT_KEYS = (
    "test_interval",
    "test_timeout_ms",
    "expiry_alert_days",
    "traffic_alert_pct",
    "failover_probe_interval",
    "failover_max_fails",
)
_UI_READONLY_KEYS = ("mail_relay_env_configured", "mail_from_env_configured", "mail_has_password")
_CORE_BOOL_KEYS = ("allow_lan", "ipv6", "unified_delay", "tcp_concurrent", "cn_direct")
_CORE_STR_KEYS = ("bind_address", "mode", "log_level", "default_target")
_BLOCKED_HOSTS = {
    "metadata.google.internal",
    "metadata.goog",
    "instance-data",
}
_BLOCKED_IPS = {
    ipaddress.ip_address("100.100.100.200"),
    ipaddress.ip_address("192.0.0.192"),
    ipaddress.ip_address("fd00:ec2::254"),
}


def _validate_external_url(value: str, label: str, allow_bare_host: bool = False) -> None:
    """Reject non-HTTP schemes and obvious cloud-metadata/link-local SSRF targets."""
    raw = str(value or "").strip()
    if not raw:
        return
    candidate = raw
    if "://" not in candidate:
        if not allow_bare_host:
            raise ValueError(f"{label}必须以 http:// 或 https:// 开头")
        candidate = "https://" + candidate
    try:
        parsed = urlsplit(candidate)
        _ = parsed.port
    except ValueError:
        raise ValueError(f"{label}格式无效")
    if parsed.scheme not in ("http", "https"):
        raise ValueError(f"{label}必须以 http:// 或 https:// 开头")
    host = (parsed.hostname or "").strip().rstrip(".").lower()
    if not host:
        raise ValueError(f"{label}格式无效")
    if host in _BLOCKED_HOSTS:
        raise ValueError(f"{label}不允许指向云元数据地址")
    try:
        addr = ipaddress.ip_address(host)
    except ValueError:
        addr = None
        try:
            addr = ipaddress.IPv4Address(socket.inet_aton(host))
        except OSError:
            pass
    if addr is not None:
        probe = getattr(addr, "ipv4_mapped", None) or addr
        if (
            probe in _BLOCKED_IPS
            or probe.is_link_local
            or probe.is_unspecified
            or probe.is_multicast
        ):
            raise ValueError(f"{label}不允许指向云元数据、链路本地或通配地址")


def _mask_ui_settings(ui: dict[str, Any]) -> dict[str, Any]:
    out = dict(ui)
    has_mail_pwd = bool(out.get("mail_password"))
    if out.get("ntfy_token"):
        out["ntfy_token"] = NTFY_TOKEN_MASK
    if has_mail_pwd:
        out["mail_password"] = NTFY_TOKEN_MASK
    out["mail_has_password"] = has_mail_pwd
    out["mail_relay_env_configured"] = bool(os.environ.get("MAIL_RELAY_HOST", "").strip())
    out["mail_from_env_configured"] = bool(os.environ.get("MAIL_FROM", "").strip())
    return out


def _validate_ui_patch(ui_patch: dict[str, Any]) -> None:
    for ro_key in _UI_READONLY_KEYS:
        ui_patch.pop(ro_key, None)
    for key in _UI_BOOL_KEYS:
        if key in ui_patch and not isinstance(ui_patch[key], bool):
            raise ValueError(f"{key} 必须为布尔值")
    for key in _UI_INT_KEYS:
        if key in ui_patch:
            val = ui_patch[key]
            if isinstance(val, bool):
                raise ValueError(f"{key} 必须为整数")
            try:
                int(val)
            except (TypeError, ValueError):
                raise ValueError(f"{key} 必须为整数")
    for key in _UI_STR_KEYS:
        if key in ui_patch and ui_patch[key] is not None and not isinstance(ui_patch[key], str):
            raise ValueError(f"{key} 必须为字符串")
    if "ntfy_topic" in ui_patch:
        ntfy.validate_topic(str(ui_patch.get("ntfy_topic") or ""))
    for key in ("ntfy_host", "ntfy_base"):
        if key in ui_patch:
            _validate_external_url(str(ui_patch.get(key) or ""), "NTFY 地址", allow_bare_host=True)
    if ui_patch.get("test_url"):
        _validate_external_url(str(ui_patch["test_url"]), "测速地址")
    ntfy.validate_mail_patch(ui_patch)


def _validate_core_patch(core_patch: dict[str, Any]) -> None:
    for key in _CORE_BOOL_KEYS:
        if key in core_patch and not isinstance(core_patch[key], bool):
            raise ValueError(f"{key} 必须为布尔值")
    if "mixed_port" in core_patch and isinstance(core_patch["mixed_port"], bool):
        raise ValueError("mixed_port 必须为整数")
    for key in _CORE_STR_KEYS:
        if key in core_patch and core_patch[key] is not None and not isinstance(core_patch[key], str):
            raise ValueError(f"{key} 必须为字符串")


def _validate_provider_urls(payload: dict[str, Any]) -> None:
    _validate_external_url(str(payload.get("url") or ""), "订阅地址")
    health_check = payload.get("health_check")
    if isinstance(health_check, dict) and health_check.get("url"):
        _validate_external_url(str(health_check["url"]), "健康检查地址")


class ProxyHubHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True
    block_on_close = False


def _merge_runtime_groups(
    cfg_groups: list[dict[str, Any]],
    runtime_proxies: dict[str, Any],
    provider_nodes_lookup: Optional[dict[str, dict[str, Any]]] = None,
    watchdog_groups: Optional[dict[str, dict[str, Any]]] = None,
) -> list[dict[str, Any]]:
    prov_lookup = provider_nodes_lookup or {}
    out: list[dict[str, Any]] = []
    for g in cfg_groups:
        rt = runtime_proxies.get(g["name"]) if isinstance(runtime_proxies, dict) else None
        now_node = ""
        rt_nodes: list[dict[str, Any]] = []
        if isinstance(rt, dict):
            now_node = str(rt.get("now") or "")
            all_nodes = rt.get("all")
            if not isinstance(all_nodes, list):
                all_nodes = []
            for node_name in all_nodes:
                ninfo = runtime_proxies.get(node_name) if isinstance(runtime_proxies, dict) else None
                if not isinstance(ninfo, dict):
                    ninfo = prov_lookup.get(str(node_name))
                delay = None
                ntype = ""
                if isinstance(ninfo, dict):
                    ntype = str(ninfo.get("type") or "")
                    hist = ninfo.get("history") or []
                    if isinstance(hist, list) and hist:
                        last = hist[-1]
                        if isinstance(last, dict) and "delay" in last:
                            try:
                                delay = int(last["delay"])
                            except (TypeError, ValueError):
                                delay = None
                rt_nodes.append({
                    "name": str(node_name),
                    "type": ntype,
                    "delay": delay,
                })
        item = dict(g)
        item["now"] = now_node
        item["runtime_nodes"] = rt_nodes
        if watchdog_groups is not None:
            wd = watchdog_groups.get(g["name"])
            item["watchdog"] = dict(wd) if isinstance(wd, dict) else {
                "fail_streak": 0,
                "switch_count": 0,
                "last_switch_at": "",
                "last_switch_from": "",
                "last_switch_to": "",
            }
        out.append(item)
    return out


def _build_provider_nodes_lookup(
    supervisor: MihomoSupervisor,
    raw_providers: Optional[dict[str, Any]] = None,
) -> dict[str, dict[str, Any]]:
    lookup: dict[str, dict[str, Any]] = {}
    try:
        raw = raw_providers if raw_providers is not None else supervisor.get_providers()
        provs = raw.get("providers") if isinstance(raw, dict) else {}
        if isinstance(provs, dict):
            for info in provs.values():
                if not isinstance(info, dict):
                    continue
                proxies = info.get("proxies")
                if not isinstance(proxies, list):
                    continue
                for p in proxies:
                    if isinstance(p, dict) and p.get("name"):
                        lookup[str(p["name"])] = p
    except MihomoError:
        pass
    return lookup


def _collect_all_nodes(
    cfg_mgr: MihomoConfigManager,
    supervisor: MihomoSupervisor,
    raw_providers: Optional[dict[str, Any]] = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Return (providers_enriched, flat_nodes_list)."""
    cfg_providers = cfg_mgr.list_providers()
    rt_providers: dict[str, Any] = {}
    try:
        raw = raw_providers if raw_providers is not None else supervisor.get_providers()
        if isinstance(raw, dict) and isinstance(raw.get("providers"), dict):
            rt_providers = raw["providers"]
    except MihomoError:
        pass

    providers_out: list[dict[str, Any]] = []
    nodes_out: list[dict[str, Any]] = []
    seen_nodes: set[tuple[str, str]] = set()

    for cp in cfg_providers:
        pname = cp["name"]
        rp = rt_providers.get(pname) if isinstance(rt_providers, dict) else None
        p_nodes: list[dict[str, Any]] = []
        updated_at = ""
        sub_info: dict[str, Any] = {}
        if isinstance(rp, dict):
            updated_at = str(rp.get("updatedAt") or "")
            raw_sub = rp.get("subscriptionInfo") or {}
            sub_info = raw_sub if isinstance(raw_sub, dict) else {}
            rp_proxies = rp.get("proxies")
            if not isinstance(rp_proxies, list):
                rp_proxies = []
            for item in rp_proxies:
                if not isinstance(item, dict) or not item.get("name"):
                    continue
                nname = str(item["name"])
                ntype = str(item.get("type") or "")
                delay = None
                hist = item.get("history") or []
                if isinstance(hist, list) and hist:
                    last = hist[-1]
                    if isinstance(last, dict) and "delay" in last:
                        try:
                            delay = int(last["delay"])
                        except (TypeError, ValueError):
                            delay = None
                rec = {
                    "name": nname,
                    "provider": pname,
                    "type": ntype,
                    "delay": delay,
                    "udp": bool(item.get("udp", False)),
                }
                p_nodes.append(rec)
                if (pname, nname) not in seen_nodes:
                    seen_nodes.add((pname, nname))
                    nodes_out.append(rec)
        else:
            # Fallback to local cached yaml for this missing provider only (O(N), no extra HTTP call)
            for nname in sorted(supervisor.read_single_provider_cache(cp)):
                rec = {
                    "name": nname,
                    "provider": pname,
                    "type": "",
                    "delay": None,
                    "udp": False,
                }
                p_nodes.append(rec)
                if (pname, nname) not in seen_nodes:
                    seen_nodes.add((pname, nname))
                    nodes_out.append(rec)

        providers_out.append({
            **cp,
            "node_count": len(p_nodes),
            "updated_at": updated_at,
            "subscription_info": sub_info,
        })

    # Include static proxies from config.yaml if present
    cfg = cfg_mgr.load()
    for sp in cfg.get("proxies") or []:
        if isinstance(sp, dict) and sp.get("name"):
            nname = str(sp["name"])
            if ("static", nname) not in seen_nodes:
                seen_nodes.add(("static", nname))
                nodes_out.append({
                    "name": nname,
                    "provider": "static",
                    "type": str(sp.get("type") or ""),
                    "delay": None,
                    "udp": bool(sp.get("udp", False)),
                })

    return providers_out, nodes_out


def _enrich_group_for_response(
    group: dict[str, Any],
    supervisor: MihomoSupervisor,
) -> dict[str, Any]:
    rt_proxies: dict[str, Any] = {}
    prov_lookup: dict[str, dict[str, Any]] = {}
    try:
        p_resp = supervisor.get_proxies()
        if isinstance(p_resp, dict) and isinstance(p_resp.get("proxies"), dict):
            rt_proxies = p_resp["proxies"]
        prov_lookup = _build_provider_nodes_lookup(supervisor)
    except MihomoError:
        pass
    wd_groups = supervisor.get_watchdog_status().get("groups", {})
    return _merge_runtime_groups([group], rt_proxies, prov_lookup, watchdog_groups=wd_groups)[0]


def _enrich_provider_for_response(
    saved: dict[str, Any],
    cfg_mgr: MihomoConfigManager,
    supervisor: MihomoSupervisor,
) -> dict[str, Any]:
    fallback = {**saved, "node_count": 0, "updated_at": "", "subscription_info": {}}
    try:
        providers, _ = _collect_all_nodes(cfg_mgr, supervisor)
        for item in providers:
            if item.get("name") == saved.get("name"):
                return item
    except Exception:
        pass
    return fallback


def create_server(
    host: str,
    port: int,
    web_dir: str,
    store: DataStore,
    cfg_mgr: MihomoConfigManager,
    supervisor: MihomoSupervisor,
    traffic_store: Any = None,
) -> ProxyHubHTTPServer:
    auth = AuthService(store)
    web_root = os.path.realpath(web_dir)
    reload_lock = threading.Lock()
    server_started_at = time.time()

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        timeout = 60

        def log_message(self, fmt: str, *args: Any) -> None:
            pass

        def _unread_body(self) -> bool:
            if self.headers.get("Transfer-Encoding"):
                return True
            raw_cl = self.headers.get("Content-Length")
            try:
                clen = int(raw_cl or "0")
            except (TypeError, ValueError):
                return True
            return clen > 0 and not getattr(self, "_body_consumed", False)

        def _maybe_close_unread(self) -> None:
            if self._unread_body():
                self.send_header("Connection", "close")
                self.close_connection = True

        def _send_json(
            self,
            status: int,
            payload: Any,
            extra_headers: Optional[dict[str, str]] = None,
        ) -> None:
            raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Cache-Control", "no-store")
            self._maybe_close_unread()
            if extra_headers:
                for k, v in extra_headers.items():
                    self.send_header(k, v)
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(raw)

        def _send_bytes(self, status: int, body: bytes, ctype: str, cache: str = "no-cache") -> None:
            self.send_response(status)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", cache)
            self._maybe_close_unread()
            self.end_headers()
            self.wfile.write(body)

        def _send_method_not_allowed(self, allow: str) -> None:
            self._send_json(405, {"error": "Method not allowed"}, {"Allow": allow})

        @staticmethod
        def _public_allow(path: str) -> Optional[str]:
            return {
                "/api/health": "GET",
                "/api/auth/status": "GET",
                "/api/auth/setup": "POST",
                "/api/auth/login": "POST",
                "/api/auth/logout": "POST",
                "/api/auth/me": "GET",
                "/api/auth/password": "POST",
                "/api/auth/username": "POST",
            }.get(path)

        @staticmethod
        def _protected_allow(path: str) -> Optional[str]:
            exact = {
                "/api/overview": "GET",
                "/api/groups": "GET, POST",
                "/api/groups/migrate-fallback": "POST",
                "/api/nodes/delay": "POST",
                "/api/providers": "GET, POST",
                "/api/traffic": "GET",
                "/api/logs": "GET, DELETE",
                "/api/settings": "GET, PUT",
                "/api/settings/test-ntfy": "POST",
                "/api/settings/test-notify": "POST",
                "/api/core/restart": "POST",
            }
            if path in exact:
                return exact[path]
            if path.startswith("/api/connections/"):
                return "DELETE"
            if path.startswith("/api/groups/"):
                parts = [p for p in path[len("/api/groups/"):].split("/") if p]
                if len(parts) == 1:
                    return "PUT, DELETE"
                if len(parts) == 2 and parts[1] == "select":
                    return "PUT"
                if len(parts) == 2 and parts[1] == "delay":
                    return "POST"
            if path.startswith("/api/providers/"):
                parts = [p for p in path[len("/api/providers/"):].split("/") if p]
                if len(parts) == 1:
                    return "PUT, DELETE"
                if len(parts) == 2 and parts[1] == "update":
                    return "POST"
                if len(parts) == 2 and parts[1] == "healthcheck":
                    return "POST"
            return None

        def _read_json(self) -> dict[str, Any]:
            length = int(self.headers.get("Content-Length") or "0")
            if length <= 0:
                self._body_consumed = True
                return {}
            if length > 10 * 1024 * 1024:
                raise ValueError("请求体过大")
            raw = self.rfile.read(length)
            self._body_consumed = True
            data = json.loads(raw.decode("utf-8"))
            if not isinstance(data, dict):
                raise ValueError("JSON 请求体必须是对象")
            return data

        def _is_https_request(self) -> bool:
            return self.headers.get("X-Forwarded-Proto", "").strip().lower() == "https"

        def _cookie_header(self, token: str) -> str:
            return auth.build_set_cookie(token, secure=self._is_https_request())

        def _clear_cookie_header(self) -> str:
            return auth.build_clear_cookie(secure=self._is_https_request())

        def _require_auth(self) -> Optional[dict[str, Any]]:
            if store.count_users() == 0:
                self._send_json(401, {"error": "请先初始化管理员账号", "setup_required": True})
                return None
            user = auth.authenticate_request(self.headers, self.path)
            if not user:
                self._send_json(401, {"error": "请先登录", "setup_required": False})
                return None
            if not user.get("is_admin"):
                self._send_json(403, {"error": "需要管理员权限"})
                return None
            return user

        def _require_admin(self) -> Optional[dict[str, Any]]:
            return self._require_auth()

        def _try_reload(
            self,
            prev_raw: Optional[str] = None,
            auto_reload_override: Optional[bool] = None,
            endpoint_override: Optional[tuple[str, str]] = None,
        ) -> dict[str, Any]:
            auto_reload = (
                auto_reload_override
                if auto_reload_override is not None
                else bool(store.get_settings().get("auto_reload", True))
            )
            if not auto_reload:
                return {"reloaded": False, "reason": "auto_reload_disabled"}
            if supervisor.get_version(endpoint_override=endpoint_override) is None:
                return {"reloaded": False, "reason": "mihomo_offline"}
            try:
                supervisor.reload_config(endpoint_override=endpoint_override)
                return {"reloaded": True}
            except MihomoError as e:
                if prev_raw is not None:
                    try:
                        cfg_mgr.revert_raw(prev_raw)
                        supervisor.reload_config(endpoint_override=endpoint_override)
                    except Exception:
                        pass
                    raise ValueError(f"mihomo 校验拒绝该配置，已自动恢复原配置：{e}")
                return {"reloaded": False, "error": str(e)}

        def _serve_static(self, req_path: str) -> None:
            rel = unquote(req_path).lstrip("/")
            if not rel:
                rel = "index.html"
            if "\x00" in req_path or "\x00" in rel:
                self._send_json(400, {"error": "无效请求路径"})
                return
            try:
                full = os.path.realpath(os.path.join(web_root, rel))
                if os.path.commonpath([web_root, full]) != web_root:
                    self._send_json(403, {"error": "Forbidden"})
                    return
            except (OSError, ValueError):
                self._send_json(403, {"error": "Forbidden"})
                return
            if not os.path.isfile(full):
                ext = os.path.splitext(rel)[1].lower()
                if ext and ext not in (".html", ".htm"):
                    self._send_json(404, {"error": "Not found"})
                    return
                index_file = os.path.join(web_root, "index.html")
                if os.path.isfile(index_file):
                    full = index_file
                else:
                    self._send_json(404, {"error": "Frontend assets not built"})
                    return
            ctype, _ = mimetypes.guess_type(full)
            if not ctype:
                ctype = "application/octet-stream"
            resolved_rel = os.path.relpath(full, web_root).replace(os.sep, "/")
            cache = (
                "public, max-age=31536000, immutable"
                if resolved_rel.startswith("assets/")
                else "no-cache, must-revalidate"
            )
            try:
                with open(full, "rb") as f:
                    body = f.read()
            except OSError:
                self._send_json(404, {"error": "Not found"})
                return
            self._send_bytes(200, body, ctype, cache=cache)

        def do_GET(self) -> None:
            self._dispatch("GET")

        def do_POST(self) -> None:
            self._dispatch("POST")

        def do_PUT(self) -> None:
            self._dispatch("PUT")

        def do_PATCH(self) -> None:
            self._dispatch("PATCH")

        def do_DELETE(self) -> None:
            self._dispatch("DELETE")

        def do_HEAD(self) -> None:
            self._dispatch("HEAD")

        def do_OPTIONS(self) -> None:
            self._dispatch("OPTIONS")

        def do_TRACE(self) -> None:
            self._dispatch("TRACE")

        def do_CONNECT(self) -> None:
            self._dispatch("CONNECT")

        def _dispatch(self, method: str) -> None:
            parsed = urlsplit(self.path)
            path = parsed.path
            qs = parse_qs(parsed.query)

            if not path.startswith("/api/"):
                if method == "GET":
                    self._serve_static(path)
                else:
                    self._send_method_not_allowed("GET")
                return

            try:
                # ==================== Public / Auth ====================
                public_allow = self._public_allow(path)
                if public_allow is not None and method != public_allow:
                    self._send_method_not_allowed(public_allow)
                    return

                if path == "/api/health" and method == "GET":
                    ver = supervisor.get_version()
                    proc = supervisor.process_status()
                    mihomo_online = ver is not None
                    degraded = (
                        supervisor.manage_process
                        and proc["binary_available"]
                        and not mihomo_online
                        and (time.time() - server_started_at) > 15.0
                    )
                    self._send_json(503 if degraded else 200, {
                        "ok": not degraded,
                        "app": "proxy-core",
                        "version": APP_VERSION,
                        "mihomo_online": mihomo_online,
                        "mihomo_version": ver.get("version") if isinstance(ver, dict) else None,
                        "process": proc,
                    })
                    return

                if path == "/api/auth/status" and method == "GET":
                    self._send_json(200, {"setup_required": store.count_users() == 0})
                    return

                if path == "/api/auth/setup" and method == "POST":
                    if store.count_users() > 0:
                        self._send_json(403, {"error": "系统已完成初始化"})
                        return
                    body = self._read_json()
                    uname = str(body.get("username") or "").strip()
                    pwd = str(body.get("password") or "")
                    pw_hash = hash_password(pwd)
                    try:
                        user = store.setup_admin(uname, pw_hash)
                    except PermissionError as e:
                        self._send_json(403, {"error": str(e)})
                        return
                    full_user = store.get_user_by_id(user["id"], include_secrets=True)
                    assert full_user is not None
                    tok = auth.sign_token(full_user)
                    self._send_json(
                        200,
                        {"user": user, "token": tok},
                        {"Set-Cookie": self._cookie_header(tok)},
                    )
                    return

                if path == "/api/auth/login" and method == "POST":
                    if store.count_users() == 0:
                        self._send_json(401, {"error": "请先初始化管理员账号", "setup_required": True})
                        return
                    body = self._read_json()
                    uname = str(body.get("username") or "").strip()
                    pwd = str(body.get("password") or "")
                    user = store.get_user_by_username(uname, include_secrets=True)
                    if not user or not verify_password(str(user.get("password_hash") or ""), pwd):
                        self._send_json(401, {"error": "账号或密码错误"})
                        return
                    if not user.get("is_admin"):
                        self._send_json(403, {"error": "需要管理员权限"})
                        return
                    tok = auth.sign_token(user)
                    pub = store.get_user_by_id(user["id"])
                    self._send_json(
                        200,
                        {"user": pub, "token": tok},
                        {"Set-Cookie": self._cookie_header(tok)},
                    )
                    return

                if path == "/api/auth/logout" and method == "POST":
                    cur_user = auth.authenticate_request(self.headers, self.path)
                    if cur_user:
                        store.bump_token_version(cur_user["id"])
                    self._send_json(200, {"ok": True}, {"Set-Cookie": self._clear_cookie_header()})
                    return

                if path == "/api/auth/me" and method == "GET":
                    user = self._require_auth()
                    if not user:
                        return
                    self._send_json(200, {"user": store.get_user_by_id(user["id"])})
                    return

                if path == "/api/auth/password" and method == "POST":
                    user = self._require_auth()
                    if not user:
                        return
                    body = self._read_json()
                    old_pw = str(body.get("current_password") or "")
                    new_pw = str(body.get("new_password") or "")
                    if not verify_password(str(user.get("password_hash") or ""), old_pw):
                        self._send_json(400, {"error": "当前密码不正确"})
                        return
                    updated = store.update_user(user["id"], password_hash=hash_password(new_pw))
                    tok = auth.sign_token(updated)
                    self._send_json(
                        200,
                        {"ok": True, "user": store.get_user_by_id(user["id"]), "token": tok},
                        {"Set-Cookie": self._cookie_header(tok)},
                    )
                    return

                if path == "/api/auth/username" and method == "POST":
                    user = self._require_auth()
                    if not user:
                        return
                    body = self._read_json()
                    new_username = str(body.get("username") or "").strip()
                    try:
                        updated = store.update_user(user["id"], username=new_username)
                    except ValueError as e:
                        self._send_json(400, {"error": str(e)})
                        return
                    tok = auth.sign_token(updated)
                    self._send_json(
                        200,
                        {"ok": True, "user": store.get_user_by_id(user["id"]), "token": tok},
                        {"Set-Cookie": self._cookie_header(tok)},
                    )
                    return

                # ==================== Authenticated Proxy Hub APIs ====================
                user = self._require_admin()
                if not user:
                    return

                # 1. Overview
                if path == "/api/overview" and method == "GET":
                    ver = supervisor.get_version()
                    rt_proxies: dict[str, Any] = {}
                    raw_providers: Optional[dict[str, Any]] = None
                    if ver is not None:
                        try:
                            p_resp = supervisor.get_proxies()
                            if isinstance(p_resp, dict) and isinstance(p_resp.get("proxies"), dict):
                                rt_proxies = p_resp["proxies"]
                        except MihomoError:
                            pass
                        try:
                            raw_providers = supervisor.get_providers()
                        except MihomoError:
                            raw_providers = {}
                    cfg_groups = cfg_mgr.list_groups()
                    prov_lookup = (
                        _build_provider_nodes_lookup(supervisor, raw_providers)
                        if ver is not None
                        else {}
                    )
                    wd_status = supervisor.get_watchdog_status()
                    groups = _merge_runtime_groups(
                        cfg_groups,
                        rt_proxies,
                        prov_lookup,
                        watchdog_groups=wd_status.get("groups", {}),
                    )
                    providers, nodes = _collect_all_nodes(cfg_mgr, supervisor, raw_providers)
                    listeners = cfg_mgr.list_listeners()
                    self._send_json(200, {
                        "version": APP_VERSION,
                        "mihomo_online": ver is not None,
                        "mihomo_version": ver.get("version") if isinstance(ver, dict) else None,
                        "process": supervisor.process_status(),
                        "core_settings": cfg_mgr.get_core_settings(),
                        "ui_settings": _mask_ui_settings(store.get_settings()),
                        "groups": groups,
                        "listeners": listeners,
                        "providers": providers,
                        "nodes": nodes,
                        "builtin_proxies": list(BUILTIN_PROXIES),
                    })
                    return

                # 2. Groups CRUD + Switch + Delay
                if path == "/api/groups" and method == "GET":
                    rt_proxies = {}
                    prov_lookup = {}
                    try:
                        p_resp = supervisor.get_proxies()
                        if isinstance(p_resp, dict) and isinstance(p_resp.get("proxies"), dict):
                            rt_proxies = p_resp["proxies"]
                        prov_lookup = _build_provider_nodes_lookup(supervisor)
                    except MihomoError:
                        pass
                    wd_groups = supervisor.get_watchdog_status().get("groups", {})
                    self._send_json(200, {
                        "groups": _merge_runtime_groups(
                            cfg_mgr.list_groups(),
                            rt_proxies,
                            prov_lookup,
                            watchdog_groups=wd_groups,
                        )
                    })
                    return

                if path == "/api/groups/migrate-fallback" and method == "POST":
                    st_cfg = store.get_settings()
                    with reload_lock:
                        with cfg_mgr._lock:
                            prev_raw = cfg_mgr.read_raw()
                            res = cfg_mgr.migrate_fallback_groups(
                                default_timeout_ms=int(st_cfg.get("test_timeout_ms") or 3000)
                            )
                        reload_res = (
                            self._try_reload(prev_raw=prev_raw)
                            if res.get("changed")
                            else {"reloaded": False}
                        )
                    self._send_json(200, {**res, "reload": reload_res})
                    return

                if path == "/api/groups" and method == "POST":
                    body = self._read_json()
                    st_cfg = store.get_settings()
                    req_type = str(body.get("type") or "").strip()
                    if not body.get("url"):
                        body["url"] = st_cfg.get("test_url", "https://www.gstatic.com/generate_204")
                    if not body.get("interval") and req_type not in ("url-test", "fallback"):
                        body["interval"] = st_cfg.get("test_interval", 300)
                    if body.get("timeout") is None and req_type in ("url-test", "fallback"):
                        body["timeout"] = min(15000, max(500, int(st_cfg.get("test_timeout_ms") or 3000)))
                    _validate_external_url(str(body.get("url") or ""), "测速地址")
                    p_map = supervisor.get_provider_node_map()
                    with reload_lock:
                        with cfg_mgr._lock:
                            prev_raw = cfg_mgr.read_raw()
                            saved = cfg_mgr.save_group_with_listeners(body, p_map, original_name=None)
                        reload_res = self._try_reload(prev_raw=prev_raw)
                    self._send_json(200, {
                        "group": _enrich_group_for_response(saved, supervisor),
                        "reload": reload_res,
                    })
                    return

                if path.startswith("/api/groups/"):
                    tail = path[len("/api/groups/") :]
                    parts = [unquote(p) for p in tail.split("/") if p]
                    if len(parts) == 1:
                        gname = parts[0]
                        if method == "PUT":
                            body = self._read_json()
                            st_cfg = store.get_settings()
                            req_type = str(body.get("type") or "").strip()
                            if not body.get("url"):
                                body["url"] = st_cfg.get("test_url", "https://www.gstatic.com/generate_204")
                            if not body.get("interval") and req_type not in ("url-test", "fallback"):
                                body["interval"] = st_cfg.get("test_interval", 300)
                            if body.get("timeout") is None and req_type in ("url-test", "fallback"):
                                body["timeout"] = min(15000, max(500, int(st_cfg.get("test_timeout_ms") or 3000)))
                            _validate_external_url(str(body.get("url") or ""), "测速地址")
                            p_map = supervisor.get_provider_node_map()
                            with reload_lock:
                                with cfg_mgr._lock:
                                    prev_raw = cfg_mgr.read_raw()
                                    saved = cfg_mgr.save_group_with_listeners(body, p_map, original_name=gname)
                                reload_res = self._try_reload(prev_raw=prev_raw)
                            self._send_json(200, {
                                "group": _enrich_group_for_response(saved, supervisor),
                                "reload": reload_res,
                            })
                            return
                        if method == "DELETE":
                            rm_li = (qs.get("remove_listeners", ["1"])[0] != "0")
                            with reload_lock:
                                with cfg_mgr._lock:
                                    prev_raw = cfg_mgr.read_raw()
                                    cfg_mgr.delete_group(gname, remove_listeners=rm_li)
                                reload_res = self._try_reload(prev_raw=prev_raw)
                            self._send_json(200, {"deleted": True, "reload": reload_res})
                            return
                    elif len(parts) == 2 and parts[1] == "select" and method == "PUT":
                        gname = parts[0]
                        if not any(
                            g.get("name") == gname for g in cfg_mgr.list_groups()
                        ):
                            self._send_json(404, {"error": "策略组不存在"})
                            return
                        body = self._read_json()
                        node = str(body.get("name") or "").strip()
                        if not node:
                            raise ValueError("缺少节点名称")
                        supervisor.select_proxy(gname, node)
                        self._send_json(200, {"ok": True, "group": gname, "now": node})
                        return
                    elif len(parts) == 2 and parts[1] == "delay" and method == "POST":
                        gname = parts[0]
                        if not any(
                            g.get("name") == gname for g in cfg_mgr.list_groups()
                        ):
                            self._send_json(404, {"error": "策略组不存在"})
                            return
                        st = store.get_settings()
                        res = supervisor.test_group_delay(gname, st["test_url"], st["test_timeout_ms"])
                        self._send_json(200, {"group": gname, "delays": res})
                        return

                # 3. Single Node Delay
                if path == "/api/nodes/delay" and method == "POST":
                    body = self._read_json()
                    nname = str(body.get("name") or "").strip()
                    if not nname:
                        raise ValueError("缺少节点名称")
                    st = store.get_settings()
                    try:
                        res = supervisor.test_proxy_delay(nname, st["test_url"], st["test_timeout_ms"])
                        self._send_json(200, {"name": nname, "delay": res.get("delay"), "timeout": False})
                    except MihomoError as e:
                        if e.status in (408, 504):
                            self._send_json(200, {"name": nname, "delay": 0, "timeout": True})
                        else:
                            raise
                    return

                # 4. Providers CRUD + Update + Healthcheck
                if path == "/api/providers" and method == "GET":
                    providers, nodes = _collect_all_nodes(cfg_mgr, supervisor)
                    self._send_json(200, {"providers": providers, "nodes": nodes})
                    return

                if path == "/api/providers" and method == "POST":
                    body = self._read_json()
                    _validate_provider_urls(body)
                    st_cfg = store.get_settings()
                    hc_in = body.get("health_check")
                    if hc_in is None:
                        body["health_check"] = {
                            "timeout": min(15000, max(500, int(st_cfg.get("test_timeout_ms") or 3000))),
                        }
                    elif isinstance(hc_in, dict) and hc_in.get("timeout") is None:
                        hc_copy = dict(hc_in)
                        hc_copy["timeout"] = min(15000, max(500, int(st_cfg.get("test_timeout_ms") or 3000)))
                        body["health_check"] = hc_copy
                    with reload_lock:
                        with cfg_mgr._lock:
                            prev_raw = cfg_mgr.read_raw()
                            saved = cfg_mgr.save_provider(body, original_name=None)
                        reload_res = self._try_reload(prev_raw=prev_raw)
                    self._send_json(200, {
                        "provider": _enrich_provider_for_response(saved, cfg_mgr, supervisor),
                        "reload": reload_res,
                    })
                    return

                if path.startswith("/api/providers/"):
                    tail = path[len("/api/providers/") :]
                    parts = [unquote(p) for p in tail.split("/") if p]
                    if len(parts) == 1:
                        pname = parts[0]
                        if method == "PUT":
                            body = self._read_json()
                            _validate_provider_urls(body)
                            st_cfg = store.get_settings()
                            hc_in = body.get("health_check")
                            if hc_in is None:
                                body["health_check"] = {
                                    "timeout": min(15000, max(500, int(st_cfg.get("test_timeout_ms") or 3000))),
                                }
                            elif isinstance(hc_in, dict) and hc_in.get("timeout") is None:
                                hc_copy = dict(hc_in)
                                hc_copy["timeout"] = min(15000, max(500, int(st_cfg.get("test_timeout_ms") or 3000)))
                                body["health_check"] = hc_copy
                            with reload_lock:
                                with cfg_mgr._lock:
                                    prev_raw = cfg_mgr.read_raw()
                                    saved = cfg_mgr.save_provider(body, original_name=pname)
                                reload_res = self._try_reload(prev_raw=prev_raw)
                            self._send_json(200, {
                                "provider": _enrich_provider_for_response(saved, cfg_mgr, supervisor),
                                "reload": reload_res,
                            })
                            return
                        if method == "DELETE":
                            p_map = supervisor.get_provider_node_map()
                            with reload_lock:
                                with cfg_mgr._lock:
                                    prev_raw = cfg_mgr.read_raw()
                                    old_cache_rel = cfg_mgr.delete_provider(pname, provider_node_map=p_map)
                                reload_res = self._try_reload(prev_raw=prev_raw)
                                cfg_mgr.remove_provider_cache(old_cache_rel)
                            self._send_json(200, {"deleted": True, "reload": reload_res})
                            return
                    elif len(parts) == 2 and parts[1] == "update" and method == "POST":
                        if not any(
                            p.get("name") == parts[0] for p in cfg_mgr.list_providers()
                        ):
                            self._send_json(404, {"error": "订阅不存在"})
                            return
                        supervisor.update_provider(parts[0])
                        self._send_json(200, {"ok": True, "provider": parts[0]})
                        return
                    elif len(parts) == 2 and parts[1] == "healthcheck" and method == "POST":
                        if not any(
                            p.get("name") == parts[0] for p in cfg_mgr.list_providers()
                        ):
                            self._send_json(404, {"error": "订阅不存在"})
                            return
                        supervisor.healthcheck_provider(parts[0])
                        self._send_json(200, {"ok": True, "provider": parts[0]})
                        return

                # 5. Traffic / Connections / Logs
                if path == "/api/traffic" and method == "GET":
                    snap = supervisor.get_traffic_snapshot()
                    mem = supervisor.get_memory_snapshot()
                    conns = {"connections": [], "uploadTotal": 0, "downloadTotal": 0}
                    try:
                        raw_conns = supervisor.get_connections()
                        if isinstance(raw_conns, dict):
                            conns = raw_conns
                    except MihomoError:
                        pass
                    self._send_json(200, {
                        "up": snap["up"],
                        "down": snap["down"],
                        "upload_total": int(conns.get("uploadTotal") or 0),
                        "download_total": int(conns.get("downloadTotal") or 0),
                        "connections": conns.get("connections") or [],
                        "memory": mem,
                        "stats": traffic_store.get_summary() if traffic_store is not None else None,
                    })
                    return

                if path.startswith("/api/connections/") and method == "DELETE":
                    cid = unquote(path[len("/api/connections/") :].strip("/"))
                    supervisor.close_connection(cid)
                    self._send_json(200, {"ok": True})
                    return

                if path == "/api/logs" and method == "GET":
                    limit = int(qs.get("limit", ["200"])[0])
                    self._send_json(200, {"logs": supervisor.get_logs(limit)})
                    return

                if path == "/api/logs" and method == "DELETE":
                    supervisor.clear_logs()
                    self._send_json(200, {"ok": True})
                    return

                # 6. Settings / Restart
                if path == "/api/settings" and method == "GET":
                    ver = supervisor.get_version()
                    self._send_json(200, {
                        "core": cfg_mgr.get_core_settings(),
                        "ui": _mask_ui_settings(store.get_settings()),
                        "process": supervisor.process_status(),
                        "mihomo_online": ver is not None,
                        "mihomo_version": ver.get("version") if isinstance(ver, dict) else None,
                        "group_names": [g["name"] for g in cfg_mgr.list_groups()],
                    })
                    return

                if path in ("/api/settings/test-ntfy", "/api/settings/test-notify") and method == "POST":
                    body = self._read_json()
                    overrides: dict[str, Any] = {}
                    for key, val in body.items():
                        if key in _UI_READONLY_KEYS:
                            continue
                        if not (key == "notify_channel" or key.startswith("ntfy_") or key.startswith("mail_")):
                            continue
                        if key in ("ntfy_token", "mail_password") and val == NTFY_TOKEN_MASK:
                            continue
                        overrides[key] = val
                    cfg = {**store.get_settings(), **overrides}
                    _validate_ui_patch({k: v for k, v in cfg.items() if k in _UI_STR_KEYS or k in _UI_BOOL_KEYS or k in _UI_INT_KEYS})
                    ok, msg = ntfy.send_test(cfg)
                    if not ok:
                        self._send_json(400, {"ok": False, "error": msg})
                        return
                    self._send_json(200, {"ok": True, "message": msg})
                    return

                if path == "/api/settings" and method == "PUT":
                    body = self._read_json()
                    if "ui" in body and body["ui"] is not None and not isinstance(body["ui"], dict):
                        raise ValueError("ui 配置必须为 JSON 对象")
                    if "core" in body and body["core"] is not None and not isinstance(body["core"], dict):
                        raise ValueError("core 配置必须为 JSON 对象")
                    raw_ui = body.get("ui")
                    ui_patch: Optional[dict[str, Any]] = dict(raw_ui) if isinstance(raw_ui, dict) else None
                    if ui_patch is not None:
                        if ui_patch.get("ntfy_token") == NTFY_TOKEN_MASK:
                            ui_patch.pop("ntfy_token", None)
                        if ui_patch.get("mail_password") == NTFY_TOKEN_MASK:
                            ui_patch.pop("mail_password", None)
                        _validate_ui_patch(ui_patch)
                    core_patch = body.get("core") if isinstance(body.get("core"), dict) else None
                    if core_patch is not None:
                        _validate_core_patch(core_patch)
                    cur_ui = store.get_settings()
                    next_test_url = (
                        str(ui_patch["test_url"]).strip()
                        if ui_patch is not None and ui_patch.get("test_url")
                        else None
                    )
                    next_test_interval: Optional[int] = None
                    if ui_patch is not None and "test_interval" in ui_patch and ui_patch["test_interval"] is not None:
                        next_test_interval = int(ui_patch["test_interval"])
                    next_test_timeout_ms: Optional[int] = None
                    if ui_patch is not None and "test_timeout_ms" in ui_patch and ui_patch["test_timeout_ms"] is not None:
                        next_test_timeout_ms = int(ui_patch["test_timeout_ms"])
                    next_auto_reload = (
                        ui_patch["auto_reload"]
                        if ui_patch is not None and "auto_reload" in ui_patch
                        else bool(cur_ui.get("auto_reload", True))
                    )
                    with reload_lock:
                        with cfg_mgr._lock:
                            prev_raw = cfg_mgr.read_raw()
                            core_out, need_reload = cfg_mgr.update_core_and_test_url(
                                core_patch=core_patch,
                                test_url=next_test_url,
                                test_interval=next_test_interval,
                                test_timeout_ms=next_test_timeout_ms,
                            )
                        reload_res: dict[str, Any] = (
                            self._try_reload(prev_raw=prev_raw, auto_reload_override=next_auto_reload)
                            if need_reload
                            else {"reloaded": False}
                        )
                    ui_out = store.save_settings(ui_patch) if ui_patch is not None else cur_ui
                    self._send_json(200, {
                        "core": core_out,
                        "ui": _mask_ui_settings(ui_out),
                        "reload": reload_res,
                    })
                    return

                if path == "/api/core/restart" and method == "POST":
                    if not self._require_admin():
                        return
                    supervisor.restart()
                    self._send_json(200, {"restarting": True})
                    return

                allow = self._protected_allow(path)
                if allow is not None:
                    self._send_method_not_allowed(allow)
                    return
                self._send_json(404, {"error": f"Unknown endpoint: {path}"})
            except MihomoError as e:
                self._send_json(e.status, {"error": str(e)})
            except (ValueError, TypeError, OverflowError) as e:
                self._send_json(400, {"error": str(e)})
            except Exception as e:
                self._send_json(500, {"error": f"服务器内部错误: {e}"})

    return ProxyHubHTTPServer((host, port), Handler)
