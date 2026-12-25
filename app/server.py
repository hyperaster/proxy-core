# -*- coding: utf-8 -*-
"""HTTP/1.1 API and SPA server for PROXY HUB (proxy-core)."""
from __future__ import annotations

import json
import mimetypes
import os
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Optional
from urllib.parse import parse_qs, unquote, urlsplit

from app import ntfy
from app.auth import AuthService, hash_password, verify_password
from app.mihomo_config import ALLOWED_LOG_LEVELS, BUILTIN_PROXIES, MihomoConfigManager
from app.mihomo_supervisor import MihomoError, MihomoSupervisor
from app.store import DataStore

APP_VERSION = "0.2.6"


class ProxyHubHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True
    block_on_close = False


def _merge_runtime_groups(
    cfg_groups: list[dict[str, Any]],
    runtime_proxies: dict[str, Any],
    provider_nodes_lookup: Optional[dict[str, dict[str, Any]]] = None,
) -> list[dict[str, Any]]:
    prov_lookup = provider_nodes_lookup or {}
    out: list[dict[str, Any]] = []
    for g in cfg_groups:
        rt = runtime_proxies.get(g["name"]) if isinstance(runtime_proxies, dict) else None
        now_node = ""
        rt_nodes: list[dict[str, Any]] = []
        if isinstance(rt, dict):
            now_node = str(rt.get("now") or "")
            for node_name in rt.get("all") or []:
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
                            delay = int(last["delay"])
                rt_nodes.append({
                    "name": str(node_name),
                    "type": ntype,
                    "delay": delay,
                })
        item = dict(g)
        item["now"] = now_node
        item["runtime_nodes"] = rt_nodes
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
                for p in info.get("proxies") or []:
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
            sub_info = rp.get("subscriptionInfo") or {}
            for item in rp.get("proxies") or []:
                if not isinstance(item, dict) or not item.get("name"):
                    continue
                nname = str(item["name"])
                ntype = str(item.get("type") or "")
                delay = None
                hist = item.get("history") or []
                if isinstance(hist, list) and hist:
                    last = hist[-1]
                    if isinstance(last, dict) and "delay" in last:
                        delay = int(last["delay"])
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
            if extra_headers:
                for k, v in extra_headers.items():
                    self.send_header(k, v)
            self.end_headers()
            self.wfile.write(raw)

        def _send_bytes(self, status: int, body: bytes, ctype: str, cache: str = "no-cache") -> None:
            self.send_response(status)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", cache)
            self.end_headers()
            self.wfile.write(body)

        def _read_json(self) -> dict[str, Any]:
            length = int(self.headers.get("Content-Length") or "0")
            if length <= 0:
                return {}
            if length > 10 * 1024 * 1024:
                raise ValueError("请求体过大")
            raw = self.rfile.read(length)
            data = json.loads(raw.decode("utf-8"))
            if not isinstance(data, dict):
                raise ValueError("JSON 请求体必须是对象")
            return data

        def _require_auth(self) -> Optional[dict[str, Any]]:
            if store.count_users() == 0:
                self._send_json(401, {"error": "请先初始化管理员账号", "setup_required": True})
                return None
            user = auth.authenticate_request(self.headers, self.path)
            if not user:
                self._send_json(401, {"error": "请先登录", "setup_required": False})
                return None
            return user

        def _require_admin(self) -> Optional[dict[str, Any]]:
            user = self._require_auth()
            if not user:
                return None
            if not user.get("is_admin"):
                self._send_json(403, {"error": "需要管理员权限"})
                return None
            return user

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
            full = os.path.realpath(os.path.join(web_root, rel))
            try:
                if os.path.commonpath([web_root, full]) != web_root:
                    self._send_json(403, {"error": "Forbidden"})
                    return
            except ValueError:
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
            cache = (
                "public, max-age=31536000, immutable"
                if "/assets/" in req_path
                else "no-cache, must-revalidate"
            )
            with open(full, "rb") as f:
                self._send_bytes(200, f.read(), ctype, cache=cache)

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

        def _dispatch(self, method: str) -> None:
            parsed = urlsplit(self.path)
            path = parsed.path
            qs = parse_qs(parsed.query)

            if not path.startswith("/api/"):
                if method == "GET":
                    self._serve_static(path)
                else:
                    self._send_json(405, {"error": "Method not allowed"})
                return

            try:
                # ==================== Public / Auth ====================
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
                        {"Set-Cookie": auth.build_set_cookie(tok)},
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
                    tok = auth.sign_token(user)
                    pub = store.get_user_by_id(user["id"])
                    self._send_json(
                        200,
                        {"user": pub, "token": tok},
                        {"Set-Cookie": auth.build_set_cookie(tok)},
                    )
                    return

                if path == "/api/auth/logout" and method == "POST":
                    self._send_json(200, {"ok": True}, {"Set-Cookie": auth.build_clear_cookie()})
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
                        {"Set-Cookie": auth.build_set_cookie(tok)},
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
                        {"Set-Cookie": auth.build_set_cookie(tok)},
                    )
                    return

                # ==================== Authenticated Proxy Hub APIs ====================
                user = self._require_auth()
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
                            rt_proxies = p_resp.get("proxies") or {}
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
                    groups = _merge_runtime_groups(cfg_groups, rt_proxies, prov_lookup)
                    providers, nodes = _collect_all_nodes(cfg_mgr, supervisor, raw_providers)
                    listeners = cfg_mgr.list_listeners()
                    self._send_json(200, {
                        "version": APP_VERSION,
                        "mihomo_online": ver is not None,
                        "mihomo_version": ver.get("version") if isinstance(ver, dict) else None,
                        "process": supervisor.process_status(),
                        "core_settings": cfg_mgr.get_core_settings(),
                        "ui_settings": store.get_settings(),
                        "groups": groups,
                        "listeners": listeners,
                        "providers": providers,
                        "nodes": nodes,
                        "builtin_proxies": list(BUILTIN_PROXIES),
                        "custom_rules": cfg_mgr.list_custom_rules(),
                    })
                    return

                # 2. Groups CRUD + Switch + Delay
                if path == "/api/groups" and method == "GET":
                    rt_proxies = {}
                    prov_lookup = {}
                    try:
                        rt_proxies = (supervisor.get_proxies() or {}).get("proxies") or {}
                        prov_lookup = _build_provider_nodes_lookup(supervisor)
                    except MihomoError:
                        pass
                    self._send_json(200, {"groups": _merge_runtime_groups(cfg_mgr.list_groups(), rt_proxies, prov_lookup)})
                    return

                if path == "/api/groups" and method == "POST":
                    body = self._read_json()
                    st_cfg = store.get_settings()
                    if not body.get("url"):
                        body["url"] = st_cfg.get("test_url", "https://www.gstatic.com/generate_204")
                    if not body.get("interval"):
                        body["interval"] = st_cfg.get("test_interval", 300)
                    p_map = supervisor.get_provider_node_map()
                    with reload_lock:
                        with cfg_mgr._lock:
                            prev_raw = cfg_mgr.read_raw()
                            saved = cfg_mgr.save_group_with_listeners(body, p_map, original_name=None)
                        reload_res = self._try_reload(prev_raw=prev_raw)
                    self._send_json(200, {"group": saved, "reload": reload_res})
                    return

                if path.startswith("/api/groups/"):
                    tail = path[len("/api/groups/") :]
                    parts = [unquote(p) for p in tail.split("/") if p]
                    if len(parts) == 1:
                        gname = parts[0]
                        if method == "PUT":
                            body = self._read_json()
                            st_cfg = store.get_settings()
                            if not body.get("url"):
                                body["url"] = st_cfg.get("test_url", "https://www.gstatic.com/generate_204")
                            if not body.get("interval"):
                                body["interval"] = st_cfg.get("test_interval", 300)
                            p_map = supervisor.get_provider_node_map()
                            with reload_lock:
                                with cfg_mgr._lock:
                                    prev_raw = cfg_mgr.read_raw()
                                    saved = cfg_mgr.save_group_with_listeners(body, p_map, original_name=gname)
                                reload_res = self._try_reload(prev_raw=prev_raw)
                            self._send_json(200, {"group": saved, "reload": reload_res})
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
                        body = self._read_json()
                        node = str(body.get("name") or "").strip()
                        if not node:
                            raise ValueError("缺少节点名称")
                        supervisor.select_proxy(gname, node)
                        self._send_json(200, {"ok": True, "group": gname, "now": node})
                        return
                    elif len(parts) == 2 and parts[1] == "delay" and method == "POST":
                        gname = parts[0]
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

                # 4. Listeners CRUD
                if path == "/api/listeners" and method == "GET":
                    self._send_json(200, {"listeners": cfg_mgr.list_listeners()})
                    return

                if path == "/api/listeners" and method == "POST":
                    body = self._read_json()
                    with reload_lock:
                        with cfg_mgr._lock:
                            prev_raw = cfg_mgr.read_raw()
                            saved = cfg_mgr.save_listener(body, original_port=None)
                        reload_res = self._try_reload(prev_raw=prev_raw)
                    self._send_json(200, {"listener": saved, "reload": reload_res})
                    return

                if path.startswith("/api/listeners/"):
                    port_str = path[len("/api/listeners/") :].strip("/")
                    orig_port = int(port_str)
                    if method == "PUT":
                        body = self._read_json()
                        with reload_lock:
                            with cfg_mgr._lock:
                                prev_raw = cfg_mgr.read_raw()
                                saved = cfg_mgr.save_listener(body, original_port=orig_port)
                            reload_res = self._try_reload(prev_raw=prev_raw)
                        self._send_json(200, {"listener": saved, "reload": reload_res})
                        return
                    if method == "DELETE":
                        with reload_lock:
                            with cfg_mgr._lock:
                                prev_raw = cfg_mgr.read_raw()
                                cfg_mgr.delete_listener(orig_port)
                            reload_res = self._try_reload(prev_raw=prev_raw)
                        self._send_json(200, {"deleted": True, "reload": reload_res})
                        return

                # 5. Providers CRUD + Update + Healthcheck
                if path == "/api/providers" and method == "GET":
                    providers, nodes = _collect_all_nodes(cfg_mgr, supervisor)
                    self._send_json(200, {"providers": providers, "nodes": nodes})
                    return

                if path == "/api/providers" and method == "POST":
                    body = self._read_json()
                    with reload_lock:
                        with cfg_mgr._lock:
                            prev_raw = cfg_mgr.read_raw()
                            saved = cfg_mgr.save_provider(body, original_name=None)
                        reload_res = self._try_reload(prev_raw=prev_raw)
                    self._send_json(200, {"provider": saved, "reload": reload_res})
                    return

                if path.startswith("/api/providers/"):
                    tail = path[len("/api/providers/") :]
                    parts = [unquote(p) for p in tail.split("/") if p]
                    if len(parts) == 1:
                        pname = parts[0]
                        if method == "PUT":
                            body = self._read_json()
                            with reload_lock:
                                with cfg_mgr._lock:
                                    prev_raw = cfg_mgr.read_raw()
                                    saved = cfg_mgr.save_provider(body, original_name=pname)
                                reload_res = self._try_reload(prev_raw=prev_raw)
                            self._send_json(200, {"provider": saved, "reload": reload_res})
                            return
                        if method == "DELETE":
                            p_map = supervisor.get_provider_node_map()
                            with reload_lock:
                                with cfg_mgr._lock:
                                    prev_raw = cfg_mgr.read_raw()
                                    cfg_mgr.delete_provider(pname, provider_node_map=p_map)
                                reload_res = self._try_reload(prev_raw=prev_raw)
                            self._send_json(200, {"deleted": True, "reload": reload_res})
                            return
                    elif len(parts) == 2 and parts[1] == "update" and method == "POST":
                        supervisor.update_provider(parts[0])
                        self._send_json(200, {"ok": True, "provider": parts[0]})
                        return
                    elif len(parts) == 2 and parts[1] == "healthcheck" and method == "POST":
                        supervisor.healthcheck_provider(parts[0])
                        self._send_json(200, {"ok": True, "provider": parts[0]})
                        return

                # 5b. Custom Routing Rules CRUD
                if path == "/api/rules":
                    if method == "GET":
                        targets = list(BUILTIN_PROXIES) + [g["name"] for g in cfg_mgr.list_groups()]
                        self._send_json(200, {"rules": cfg_mgr.list_custom_rules(), "targets": targets})
                        return
                    if method == "POST":
                        body = self._read_json()
                        prepend = bool(body.get("prepend", True))
                        with reload_lock:
                            with cfg_mgr._lock:
                                prev_raw = cfg_mgr.read_raw()
                                saved_rules = cfg_mgr.add_custom_rule(body, prepend=prepend)
                            reload_res = self._try_reload(prev_raw=prev_raw)
                        self._send_json(200, {"rules": saved_rules, "reload": reload_res})
                        return
                    if method == "PUT":
                        body = self._read_json()
                        rules_in = body.get("rules")
                        if not isinstance(rules_in, list):
                            raise ValueError("rules 必须是列表")
                        with reload_lock:
                            with cfg_mgr._lock:
                                prev_raw = cfg_mgr.read_raw()
                                saved_rules = cfg_mgr.save_custom_rules(rules_in)
                            reload_res = self._try_reload(prev_raw=prev_raw)
                        self._send_json(200, {"rules": saved_rules, "reload": reload_res})
                        return

                if path.startswith("/api/rules/") and method == "DELETE":
                    idx_str = path[len("/api/rules/") :].strip("/")
                    idx = int(idx_str)
                    with reload_lock:
                        with cfg_mgr._lock:
                            prev_raw = cfg_mgr.read_raw()
                            saved_rules = cfg_mgr.delete_custom_rule(idx)
                        reload_res = self._try_reload(prev_raw=prev_raw)
                    self._send_json(200, {"rules": saved_rules, "reload": reload_res})
                    return

                # 6. Traffic / Connections / Logs / Runtime Log-Level
                if path == "/api/traffic" and method == "GET":
                    snap = supervisor.get_traffic_snapshot()
                    mem = supervisor.get_memory_snapshot()
                    conns = {"connections": [], "uploadTotal": 0, "downloadTotal": 0}
                    try:
                        conns = supervisor.get_connections()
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
                        "history": traffic_store.get_history() if traffic_store is not None else [],
                        "log_level": cfg_mgr.get_core_settings().get("log_level", "info"),
                    })
                    return

                if path == "/api/runtime/log-level" and method == "POST":
                    body = self._read_json()
                    lv = str(body.get("log_level") or "").strip().lower()
                    if lv not in ALLOWED_LOG_LEVELS:
                        raise ValueError(f"无效的日志级别：{lv}")
                    patched_live = False
                    try:
                        supervisor.patch_runtime_config({"log-level": lv})
                        patched_live = True
                    except MihomoError:
                        pass
                    cfg_mgr.update_core_settings({"log_level": lv})
                    self._send_json(200, {"ok": True, "log_level": lv, "patched_live": patched_live})
                    return

                if path == "/api/connections" and method == "DELETE":
                    supervisor.close_all_connections()
                    self._send_json(200, {"ok": True})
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

                # 7. Settings / Raw Config / Reload / Restart
                if path == "/api/settings" and method == "GET":
                    ver = supervisor.get_version()
                    self._send_json(200, {
                        "core": cfg_mgr.get_core_settings(),
                        "ui": store.get_settings(),
                        "process": supervisor.process_status(),
                        "mihomo_online": ver is not None,
                        "mihomo_version": ver.get("version") if isinstance(ver, dict) else None,
                        "group_names": [g["name"] for g in cfg_mgr.list_groups()],
                    })
                    return

                if path == "/api/settings/test-ntfy" and method == "POST":
                    body = self._read_json()
                    cfg = {**store.get_settings(), **{k: v for k, v in body.items() if k.startswith("ntfy_")}}
                    ok, msg = ntfy.send_test(cfg)
                    if not ok:
                        self._send_json(400, {"ok": False, "error": msg})
                        return
                    self._send_json(200, {"ok": True, "message": msg})
                    return

                if path == "/api/settings" and method == "PUT":
                    body = self._read_json()
                    ui_patch = body.get("ui") if isinstance(body.get("ui"), dict) else None
                    core_patch = body.get("core") if isinstance(body.get("core"), dict) else None
                    if ui_patch is not None and "ntfy_topic" in ui_patch:
                        ntfy.validate_topic(str(ui_patch.get("ntfy_topic") or ""))
                    cur_ui = store.get_settings()
                    next_test_url = (
                        str(ui_patch["test_url"]).strip()
                        if ui_patch is not None and ui_patch.get("test_url")
                        else None
                    )
                    next_test_interval: Optional[int] = None
                    if ui_patch is not None and "test_interval" in ui_patch and ui_patch["test_interval"] is not None:
                        try:
                            next_test_interval = int(ui_patch["test_interval"])
                        except (TypeError, ValueError):
                            raise ValueError("测速间隔必须为整数（秒）")
                    next_auto_reload = (
                        bool(ui_patch["auto_reload"])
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
                            )
                        reload_res: dict[str, Any] = (
                            self._try_reload(prev_raw=prev_raw, auto_reload_override=next_auto_reload)
                            if need_reload
                            else {"reloaded": False}
                        )
                    ui_out = store.save_settings(ui_patch) if ui_patch is not None else cur_ui
                    self._send_json(200, {"core": core_out, "ui": ui_out, "reload": reload_res})
                    return

                if path == "/api/config/raw" and method == "GET":
                    self._send_json(200, {"raw": cfg_mgr.read_raw()})
                    return

                if path == "/api/config/raw" and method == "PUT":
                    if not self._require_admin():
                        return
                    body = self._read_json()
                    raw = str(body.get("raw") or "")
                    need_restart = False
                    with reload_lock:
                        with cfg_mgr._lock:
                            prev_raw = cfg_mgr.read_raw()
                            prev_endpoint = cfg_mgr.get_controller_endpoint()
                            cfg_mgr.save_raw(raw)
                            new_endpoint = cfg_mgr.get_controller_endpoint()
                            endpoint_changed = new_endpoint != prev_endpoint
                        reload_res = self._try_reload(
                            prev_raw=prev_raw,
                            endpoint_override=prev_endpoint if endpoint_changed else None,
                        )
                        if endpoint_changed and reload_res.get("reloaded"):
                            # Mihomo hot-reload does not always rebind external-controller/secret;
                            # restart managed process if the new endpoint is not reachable.
                            if supervisor.get_version(endpoint_override=new_endpoint) is None:
                                if supervisor.manage_process and supervisor.binary_available():
                                    need_restart = True
                    if need_restart:
                        supervisor.restart()
                        reload_res["restarted"] = True
                    self._send_json(200, {"saved": True, "reload": reload_res})
                    return

                if path == "/api/core/reload" and method == "POST":
                    supervisor.reload_config()
                    self._send_json(200, {"reloaded": True})
                    return

                if path == "/api/core/restart" and method == "POST":
                    if not self._require_admin():
                        return
                    supervisor.restart()
                    self._send_json(200, {"restarting": True})
                    return

                self._send_json(404, {"error": f"Unknown endpoint: {path}"})
            except MihomoError as e:
                self._send_json(e.status, {"error": str(e)})
            except ValueError as e:
                self._send_json(400, {"error": str(e)})
            except Exception as e:
                self._send_json(500, {"error": f"服务器内部错误: {e}"})

    return ProxyHubHTTPServer((host, port), Handler)
