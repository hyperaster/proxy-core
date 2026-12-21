# -*- coding: utf-8 -*-
"""Mihomo config.yaml manager: groups, exact-node selection, listeners, providers, backups."""
from __future__ import annotations

import copy
import datetime
import os
import re
import secrets
import threading
from typing import Any, Optional

import yaml

ALLOWED_GROUP_TYPES = ("select", "url-test", "fallback", "load-balance")
ALLOWED_LISTENER_TYPES = ("socks", "http", "mixed")
ALLOWED_MODES = ("rule", "global", "direct")
ALLOWED_LOG_LEVELS = ("debug", "info", "warning", "error", "silent")
BUILTIN_PROXIES = ("DIRECT", "REJECT")
EXACT_FILTER_RE = re.compile(r"^\^\(\?:(.+)\)\$$")
MAX_BACKUPS = 20


def _unescape_regex_literal(part: str) -> Optional[str]:
    """Reverse re.escape() for an exact node name token; returns None if not a pure literal."""
    out: list[str] = []
    i = 0
    n = len(part)
    while i < n:
        ch = part[i]
        if ch == "\\":
            if i + 1 >= n:
                return None
            out.append(part[i + 1])
            i += 2
        elif ch in ".^$*+?{}[]|()":
            return None
        else:
            out.append(ch)
            i += 1
    return "".join(out)


def _split_unescaped_pipe(expr: str) -> list[str]:
    parts: list[str] = []
    buf: list[str] = []
    i = 0
    n = len(expr)
    while i < n:
        ch = expr[i]
        if ch == "\\" and i + 1 < n:
            buf.append(ch)
            buf.append(expr[i + 1])
            i += 2
        elif ch == "|":
            parts.append("".join(buf))
            buf = []
            i += 1
        else:
            buf.append(ch)
            i += 1
    parts.append("".join(buf))
    return parts


def parse_exact_filter(filter_str: str) -> Optional[list[str]]:
    """If filter_str was compiled from exact node names, return that list of names."""
    if not filter_str:
        return None
    m = EXACT_FILTER_RE.match(filter_str.strip())
    if not m:
        return None
    raw_parts = _split_unescaped_pipe(m.group(1))
    names: list[str] = []
    for p in raw_parts:
        val = _unescape_regex_literal(p)
        if val is None:
            return None
        names.append(val)
    return names


_REGEX_META_RE = re.compile(r"([.^$*+?{}\[\]|()\\])")


def _escape_re2_literal(name: str) -> str:
    return _REGEX_META_RE.sub(r"\\\1", name)


def build_exact_filter(node_names: list[str]) -> str:
    escaped = [_escape_re2_literal(name) for name in node_names if name]
    if not escaped:
        return ""
    return "^(?:" + "|".join(escaped) + ")$"


def _default_config() -> dict[str, Any]:
    return {
        "mixed-port": 7890,
        "allow-lan": True,
        "bind-address": "*",
        "mode": "rule",
        "log-level": "info",
        "ipv6": False,
        "unified-delay": True,
        "tcp-concurrent": True,
        "external-controller": "127.0.0.1:9090",
        "secret": secrets.token_hex(16),
        "profile": {
            "store-selected": True,
            "store-fake-ip": True,
        },
        "proxy-providers": {},
        "proxy-groups": [
            {
                "name": "PROXY",
                "type": "select",
                "proxies": ["DIRECT"],
            }
        ],
        "listeners": [],
        "rules": [
            "MATCH,PROXY",
        ],
    }


def _dump_yaml(cfg: dict[str, Any]) -> str:
    return yaml.safe_dump(
        cfg,
        allow_unicode=True,
        sort_keys=False,
        default_flow_style=False,
        width=120,
    )


class MihomoConfigManager:
    def __init__(self, mihomo_dir: str, backups_dir: str):
        self.mihomo_dir = os.path.abspath(mihomo_dir)
        self.backups_dir = os.path.abspath(backups_dir)
        self.config_path = os.path.join(self.mihomo_dir, "config.yaml")
        self._lock = threading.RLock()
        os.makedirs(self.mihomo_dir, exist_ok=True)
        os.makedirs(os.path.join(self.mihomo_dir, "providers"), exist_ok=True)
        os.makedirs(self.backups_dir, exist_ok=True)
        self.ensure_config()

    def ensure_config(self) -> None:
        with self._lock:
            if not os.path.exists(self.config_path):
                self._write_raw_locked(_dump_yaml(_default_config()), backup=False)

    def read_raw(self) -> str:
        with self._lock:
            self.ensure_config()
            with open(self.config_path, encoding="utf-8") as f:
                return f.read()

    def load(self) -> dict[str, Any]:
        with self._lock:
            raw = self.read_raw()
            data = yaml.safe_load(raw)
            if not isinstance(data, dict):
                raise ValueError("config.yaml 根节点必须是 YAML 映射对象")
            return data

    def _create_backup_locked(self) -> Optional[str]:
        if not os.path.exists(self.config_path):
            return None
        ts = datetime.datetime.now().strftime("%Y%m%d-%H%M%S-%f")[:-3]
        bname = f"config-{ts}.yaml"
        bpath = os.path.join(self.backups_dir, bname)
        with open(self.config_path, "rb") as src, open(bpath, "wb") as dst:
            dst.write(src.read())
        self._prune_backups_locked()
        return bname

    def _prune_backups_locked(self) -> None:
        try:
            files = sorted(
                f for f in os.listdir(self.backups_dir) if f.startswith("config-") and f.endswith(".yaml")
            )
            while len(files) > MAX_BACKUPS:
                old = files.pop(0)
                try:
                    os.remove(os.path.join(self.backups_dir, old))
                except OSError:
                    pass
        except OSError:
            pass

    def _write_raw_locked(self, content: str, backup: bool = True) -> None:
        if backup:
            self._create_backup_locked()
        tmp = self.config_path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            f.write(content)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, self.config_path)

    def save_dict(self, cfg: dict[str, Any]) -> None:
        with self._lock:
            self._validate_ports(cfg)
            self._write_raw_locked(_dump_yaml(cfg), backup=True)

    def save_raw(self, raw_yaml: str) -> dict[str, Any]:
        with self._lock:
            parsed = yaml.safe_load(raw_yaml)
            if not isinstance(parsed, dict):
                raise ValueError("YAML 根节点必须是键值对象")
            self._validate_ports(parsed)
            self._write_raw_locked(raw_yaml, backup=True)
            return parsed

    def list_backups(self) -> list[dict[str, Any]]:
        with self._lock:
            out: list[dict[str, Any]] = []
            try:
                files = sorted(
                    (f for f in os.listdir(self.backups_dir) if f.startswith("config-") and f.endswith(".yaml")),
                    reverse=True,
                )
            except OSError:
                return []
            for f in files:
                fp = os.path.join(self.backups_dir, f)
                try:
                    st = os.stat(fp)
                    out.append({
                        "name": f,
                        "size": st.st_size,
                        "modified_at": datetime.datetime.fromtimestamp(st.st_mtime).strftime("%Y-%m-%d %H:%M:%S"),
                    })
                except OSError:
                    pass
            return out

    def restore_backup(self, name: str) -> None:
        with self._lock:
            if not name or "/" in name or "\\" in name or not name.startswith("config-") or not name.endswith(".yaml"):
                raise ValueError("无效的备份文件名")
            bp = os.path.join(self.backups_dir, name)
            if not os.path.isfile(bp):
                raise ValueError("备份文件不存在")
            with open(bp, encoding="utf-8") as f:
                raw = f.read()
            parsed = yaml.safe_load(raw)
            if not isinstance(parsed, dict):
                raise ValueError("备份文件格式无效")
            self._write_raw_locked(raw, backup=True)

    # ==================== Controller Info ====================

    def get_controller_endpoint(self) -> tuple[str, str]:
        """Return (base_url, secret) for internal loopback access to mihomo."""
        cfg = self.load()
        ctrl = str(cfg.get("external-controller") or "127.0.0.1:9090").strip()
        secret = str(cfg.get("secret") or "")
        if ctrl.startswith("http://") or ctrl.startswith("https://"):
            return ctrl.rstrip("/"), secret
        if ctrl.startswith(":"):
            ctrl = f"127.0.0.1{ctrl}"
        elif ctrl.startswith("0.0.0.0:"):
            ctrl = "127.0.0.1:" + ctrl.split(":", 1)[1]
        elif ctrl.startswith("[::]:"):
            ctrl = "127.0.0.1:" + ctrl.split("]:", 1)[1]
        return f"http://{ctrl}", secret

    def _controller_port(self, cfg: dict[str, Any]) -> Optional[int]:
        ctrl = str(cfg.get("external-controller") or "").strip()
        if ":" in ctrl:
            try:
                return int(ctrl.rsplit(":", 1)[1])
            except ValueError:
                return None
        return None

    def _validate_ports(self, cfg: dict[str, Any]) -> None:
        used: dict[int, str] = {}
        for key in ("mixed-port", "port", "socks-port", "redir-port", "tproxy-port"):
            val = cfg.get(key)
            if val is not None and str(val).strip() != "":
                p = int(val)
                if p < 1 or p > 65535:
                    raise ValueError(f"{key} 端口超出范围 (1-65535)")
                if p in used:
                    raise ValueError(f"端口 {p} 冲突：{key} 与 {used[p]} 重复")
                used[p] = key
        cport = self._controller_port(cfg)
        if cport:
            used[cport] = "external-controller"
        listeners = cfg.get("listeners") or []
        if not isinstance(listeners, list):
            raise ValueError("listeners 必须是列表")
        for idx, item in enumerate(listeners):
            if not isinstance(item, dict):
                continue
            p = int(item.get("port", 0))
            if p < 1 or p > 65535:
                raise ValueError(f"入站规则 #{idx + 1} 端口无效：{p}")
            label = str(item.get("name") or f"listener-{idx + 1}")
            if p in used:
                raise ValueError(f"端口 {p} 冲突：{label} 与 {used[p]} 重复")
            used[p] = label

    # ==================== Structured Views ====================

    def get_core_settings(self) -> dict[str, Any]:
        cfg = self.load()
        return {
            "mixed_port": int(cfg.get("mixed-port") or 7890),
            "allow_lan": bool(cfg.get("allow-lan", True)),
            "bind_address": str(cfg.get("bind-address") or "*"),
            "mode": str(cfg.get("mode") or "rule"),
            "log_level": str(cfg.get("log-level") or "info"),
            "ipv6": bool(cfg.get("ipv6", False)),
            "unified_delay": bool(cfg.get("unified-delay", True)),
            "tcp_concurrent": bool(cfg.get("tcp-concurrent", True)),
            "external_controller": str(cfg.get("external-controller") or "127.0.0.1:9090"),
        }

    def update_core_settings(self, patch: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            cfg = self.load()
            if "mixed_port" in patch:
                p = int(patch["mixed_port"])
                if p < 1 or p > 65535:
                    raise ValueError("mixed-port 必须在 1-65535 之间")
                cfg["mixed-port"] = p
            if "allow_lan" in patch:
                cfg["allow-lan"] = bool(patch["allow_lan"])
            if "bind_address" in patch:
                cfg["bind-address"] = str(patch["bind_address"] or "*").strip()
            if "mode" in patch:
                m = str(patch["mode"]).strip().lower()
                if m not in ALLOWED_MODES:
                    raise ValueError("无效的运行模式")
                cfg["mode"] = m
            if "log_level" in patch:
                lv = str(patch["log_level"]).strip().lower()
                if lv not in ALLOWED_LOG_LEVELS:
                    raise ValueError("无效的日志级别")
                cfg["log-level"] = lv
            if "ipv6" in patch:
                cfg["ipv6"] = bool(patch["ipv6"])
            if "unified_delay" in patch:
                cfg["unified-delay"] = bool(patch["unified_delay"])
            if "tcp_concurrent" in patch:
                cfg["tcp-concurrent"] = bool(patch["tcp_concurrent"])
            self.save_dict(cfg)
            return self.get_core_settings()

    def list_providers(self) -> list[dict[str, Any]]:
        cfg = self.load()
        raw = cfg.get("proxy-providers") or {}
        if not isinstance(raw, dict):
            return []
        out: list[dict[str, Any]] = []
        for name, item in raw.items():
            if not isinstance(item, dict):
                continue
            hc = item.get("health-check") or {}
            out.append({
                "name": str(name),
                "type": str(item.get("type") or "http"),
                "url": str(item.get("url") or ""),
                "path": str(item.get("path") or f"./providers/{name}.yaml"),
                "interval": int(item.get("interval") or 3600),
                "health_check": {
                    "enable": bool(hc.get("enable", True)),
                    "url": str(hc.get("url") or "https://www.gstatic.com/generate_204"),
                    "interval": int(hc.get("interval") or 600),
                },
            })
        return out

    def save_provider(self, payload: dict[str, Any], original_name: Optional[str] = None) -> dict[str, Any]:
        with self._lock:
            name = str(payload.get("name") or "").strip()
            if not name or "/" in name or "\\" in name or any(ch.isspace() for ch in name):
                raise ValueError("订阅名称不能为空且不可包含空格或斜杠")
            url = str(payload.get("url") or "").strip()
            if not url.startswith(("http://", "https://")):
                raise ValueError("订阅地址必须以 http:// 或 https:// 开头")
            interval = max(60, int(payload.get("interval") or 3600))
            hc_in = payload.get("health_check") or {}
            hc_enable = bool(hc_in.get("enable", True))
            hc_url = str(hc_in.get("url") or "https://www.gstatic.com/generate_204").strip()
            hc_interval = max(60, int(hc_in.get("interval") or 600))
            path = str(payload.get("path") or f"./providers/{name}.yaml").strip()

            cfg = self.load()
            providers = cfg.get("proxy-providers")
            if not isinstance(providers, dict):
                providers = {}
                cfg["proxy-providers"] = providers

            if original_name and original_name != name:
                if name in providers:
                    raise ValueError(f"订阅「{name}」已存在")
                old_item = providers.pop(original_name, None)
                # Preserve existing provider cache file when renaming so mihomo does not lose nodes
                if isinstance(old_item, dict):
                    old_rel = str(old_item.get("path") or f"./providers/{original_name}.yaml").strip()
                    old_fp = old_rel if os.path.isabs(old_rel) else os.path.normpath(os.path.join(self.mihomo_dir, old_rel))
                    new_fp = path if os.path.isabs(path) else os.path.normpath(os.path.join(self.mihomo_dir, path))
                    if os.path.isfile(old_fp) and not os.path.isfile(new_fp):
                        os.makedirs(os.path.dirname(new_fp), exist_ok=True)
                        with open(old_fp, "rb") as src, open(new_fp, "wb") as dst:
                            dst.write(src.read())
                # Update group `use` references
                for g in cfg.get("proxy-groups") or []:
                    if isinstance(g, dict) and isinstance(g.get("use"), list):
                        g["use"] = [name if u == original_name else u for u in g["use"]]
            elif not original_name and name in providers:
                raise ValueError(f"订阅「{name}」已存在")

            providers[name] = {
                "type": "http",
                "url": url,
                "path": path,
                "interval": interval,
                "health-check": {
                    "enable": hc_enable,
                    "url": hc_url,
                    "interval": hc_interval,
                },
            }
            self.save_dict(cfg)
            return {
                "name": name,
                "type": "http",
                "url": url,
                "path": path,
                "interval": interval,
                "health_check": {
                    "enable": hc_enable,
                    "url": hc_url,
                    "interval": hc_interval,
                },
            }

    def delete_provider(self, name: str) -> None:
        with self._lock:
            cfg = self.load()
            providers = cfg.get("proxy-providers")
            if not isinstance(providers, dict) or name not in providers:
                raise ValueError("订阅不存在")
            del providers[name]
            for g in cfg.get("proxy-groups") or []:
                if isinstance(g, dict) and isinstance(g.get("use"), list):
                    g["use"] = [u for u in g["use"] if u != name]
                    if not g["use"]:
                        g.pop("use", None)
                        # Clear provider filters so fallback DIRECT is never filtered out to 0 nodes
                        g.pop("filter", None)
                        g.pop("exclude-filter", None)
                        if not g.get("proxies"):
                            g["proxies"] = ["DIRECT"]
            self.save_dict(cfg)

    def list_listeners(self) -> list[dict[str, Any]]:
        cfg = self.load()
        raw = cfg.get("listeners") or []
        if not isinstance(raw, list):
            return []
        out: list[dict[str, Any]] = []
        for item in raw:
            if not isinstance(item, dict):
                continue
            users_out: list[dict[str, str]] = []
            for u in item.get("users") or []:
                if isinstance(u, dict) and u.get("username"):
                    users_out.append({
                        "username": str(u.get("username")),
                        "password": str(u.get("password") or ""),
                    })
            out.append({
                "name": str(item.get("name") or ""),
                "type": str(item.get("type") or "socks"),
                "port": int(item.get("port") or 0),
                "listen": str(item.get("listen") or "0.0.0.0"),
                "proxy": str(item.get("proxy") or ""),
                "udp": bool(item.get("udp", True)),
                "users": users_out,
            })
        return out

    def list_groups(self) -> list[dict[str, Any]]:
        cfg = self.load()
        raw_groups = cfg.get("proxy-groups") or []
        if not isinstance(raw_groups, list):
            return []
        listeners = self.list_listeners()
        out: list[dict[str, Any]] = []
        for g in raw_groups:
            if not isinstance(g, dict) or not g.get("name"):
                continue
            name = str(g["name"])
            use_list = [str(u) for u in (g.get("use") or []) if u]
            proxies_list = [str(p) for p in (g.get("proxies") or []) if p]
            filter_str = str(g.get("filter") or "")
            exclude_str = str(g.get("exclude-filter") or "")

            exact_nodes = parse_exact_filter(filter_str)
            if exact_nodes is not None and not exclude_str:
                selection_mode = "manual"
                selected_nodes = list(dict.fromkeys(exact_nodes + proxies_list))
            elif not use_list and proxies_list:
                selection_mode = "manual"
                selected_nodes = list(proxies_list)
            else:
                selection_mode = "filter"
                selected_nodes = list(proxies_list)

            bound = [li for li in listeners if li["proxy"] == name]
            out.append({
                "name": name,
                "type": str(g.get("type") or "select"),
                "selection_mode": selection_mode,
                "selected_nodes": selected_nodes,
                "use": use_list,
                "proxies": proxies_list,
                "filter": filter_str,
                "exclude_filter": exclude_str,
                "url": str(g.get("url") or "https://www.gstatic.com/generate_204"),
                "interval": int(g.get("interval") or 300),
                "tolerance": int(g.get("tolerance") or 50),
                "strategy": str(g.get("strategy") or "consistent-hashing"),
                "listeners": bound,
            })
        return out

    def save_group_with_listeners(
        self,
        payload: dict[str, Any],
        provider_node_map: dict[str, set[str]],
        original_name: Optional[str] = None,
    ) -> dict[str, Any]:
        """Create or update a proxy-group and atomically sync its bound listeners."""
        with self._lock:
            name = str(payload.get("name") or "").strip()
            if not name:
                raise ValueError("策略组名称不能为空")
            gtype = str(payload.get("type") or "select").strip()
            if gtype not in ALLOWED_GROUP_TYPES:
                raise ValueError(f"不支持的策略类型：{gtype}")

            selection_mode = str(payload.get("selection_mode") or "manual").strip()
            if selection_mode not in ("manual", "filter"):
                selection_mode = "manual"

            cfg = self.load()
            groups = cfg.get("proxy-groups")
            if not isinstance(groups, list):
                groups = []
                cfg["proxy-groups"] = groups

            existing_idx = None
            for i, g in enumerate(groups):
                if isinstance(g, dict) and str(g.get("name") or "") == (original_name or name):
                    existing_idx = i
                    break

            if original_name and original_name != name:
                if any(isinstance(g, dict) and str(g.get("name") or "") == name for g in groups):
                    raise ValueError(f"策略组「{name}」已存在")
            elif not original_name and existing_idx is not None:
                raise ValueError(f"策略组「{name}」已存在")

            new_group: dict[str, Any] = {
                "name": name,
                "type": gtype,
            }

            if selection_mode == "manual":
                raw_selected = [str(x).strip() for x in (payload.get("selected_nodes") or []) if str(x).strip()]
                selected = list(dict.fromkeys(raw_selected))
                if not selected:
                    raise ValueError("请至少勾选一个节点或内置策略")

                # Partition selected nodes into provider-backed nodes vs direct/static/group nodes
                matched_providers: list[str] = []
                provider_nodes: list[str] = []
                static_proxies: list[str] = []
                for node in selected:
                    found_provs = [pname for pname, nset in provider_node_map.items() if node in nset]
                    if found_provs:
                        provider_nodes.append(node)
                        for p in found_provs:
                            if p not in matched_providers:
                                matched_providers.append(p)
                    else:
                        static_proxies.append(node)

                if static_proxies:
                    new_group["proxies"] = static_proxies
                if provider_nodes:
                    # Fallback to all configured providers if provider_node_map missed one
                    if not matched_providers:
                        matched_providers = list((cfg.get("proxy-providers") or {}).keys())
                    new_group["use"] = matched_providers
                    new_group["filter"] = build_exact_filter(provider_nodes)
            else:
                use_list = [str(u).strip() for u in (payload.get("use") or []) if str(u).strip()]
                extra_proxies = [str(p).strip() for p in (payload.get("proxies") or []) if str(p).strip()]
                filter_str = str(payload.get("filter") or "").strip()
                exclude_str = str(payload.get("exclude_filter") or "").strip()
                if not use_list and not extra_proxies:
                    raise ValueError("规则筛选模式需至少选择一个订阅源或静态节点")
                if filter_str:
                    try:
                        re.compile(filter_str)
                    except re.error as e:
                        raise ValueError(f"包含正则语法错误：{e}")
                if exclude_str:
                    try:
                        re.compile(exclude_str)
                    except re.error as e:
                        raise ValueError(f"排除正则语法错误：{e}")
                if extra_proxies:
                    new_group["proxies"] = extra_proxies
                if use_list:
                    new_group["use"] = use_list
                if filter_str:
                    new_group["filter"] = filter_str
                if exclude_str:
                    new_group["exclude-filter"] = exclude_str

            if gtype in ("url-test", "fallback", "load-balance"):
                new_group["url"] = str(payload.get("url") or "https://www.gstatic.com/generate_204").strip()
                new_group["interval"] = max(30, int(payload.get("interval") or 300))
                if gtype == "url-test":
                    new_group["tolerance"] = max(0, int(payload.get("tolerance") or 50))
                if gtype == "load-balance":
                    new_group["strategy"] = str(payload.get("strategy") or "consistent-hashing").strip()

            if existing_idx is not None:
                groups[existing_idx] = new_group
            else:
                groups.append(new_group)

            # Update rename references in rules & other groups
            if original_name and original_name != name:
                for g in groups:
                    if isinstance(g, dict) and isinstance(g.get("proxies"), list):
                        g["proxies"] = [name if p == original_name else p for p in g["proxies"]]
                rules = cfg.get("rules")
                if isinstance(rules, list):
                    updated_rules = []
                    for r in rules:
                        if isinstance(r, str):
                            parts = r.split(",")
                            if len(parts) >= 2 and parts[-1].strip() == original_name:
                                parts[-1] = name
                                updated_rules.append(",".join(parts))
                                continue
                            if len(parts) >= 3 and parts[-2].strip() == original_name:
                                parts[-2] = name
                                updated_rules.append(",".join(parts))
                                continue
                        updated_rules.append(r)
                    cfg["rules"] = updated_rules

            # Sync bound listeners if provided in payload
            if "listeners" in payload and isinstance(payload["listeners"], list):
                existing_listeners = cfg.get("listeners")
                if not isinstance(existing_listeners, list):
                    existing_listeners = []
                # Keep listeners belonging to other groups
                old_names = {name}
                if original_name:
                    old_names.add(original_name)
                kept = [
                    copy.deepcopy(li)
                    for li in existing_listeners
                    if isinstance(li, dict) and str(li.get("proxy") or "") not in old_names
                ]
                for idx, li in enumerate(payload["listeners"]):
                    if not isinstance(li, dict):
                        continue
                    ltype = str(li.get("type") or "socks").strip().lower()
                    if ltype not in ALLOWED_LISTENER_TYPES:
                        raise ValueError(f"不支持的入站协议：{ltype}")
                    port = int(li.get("port") or 0)
                    if port < 1 or port > 65535:
                        raise ValueError(f"入站端口无效：{port}")
                    listen = str(li.get("listen") or "0.0.0.0").strip() or "0.0.0.0"
                    lname = str(li.get("name") or f"{ltype}-{name}-{port}").strip()
                    rec: dict[str, Any] = {
                        "name": lname,
                        "type": ltype,
                        "port": port,
                        "listen": listen,
                        "proxy": name,
                    }
                    if ltype in ("socks", "mixed"):
                        rec["udp"] = bool(li.get("udp", True))
                    users_clean = []
                    for u in li.get("users") or []:
                        if isinstance(u, dict) and str(u.get("username") or "").strip():
                            users_clean.append({
                                "username": str(u["username"]).strip(),
                                "password": str(u.get("password") or ""),
                            })
                    if users_clean:
                        rec["users"] = users_clean
                    kept.append(rec)
                cfg["listeners"] = kept
            elif original_name and original_name != name:
                for li in cfg.get("listeners") or []:
                    if isinstance(li, dict) and str(li.get("proxy") or "") == original_name:
                        li["proxy"] = name

            self.save_dict(cfg)
            for g in self.list_groups():
                if g["name"] == name:
                    return g
            return {"name": name}

    def sync_group_test_urls(self, test_url: str) -> int:
        """Update url on all url-test / fallback / load-balance groups to match global test_url."""
        url = str(test_url or "").strip()
        if not url:
            return 0
        with self._lock:
            cfg = self.load()
            changed = 0
            for g in cfg.get("proxy-groups") or []:
                if isinstance(g, dict) and g.get("type") in ("url-test", "fallback", "load-balance"):
                    if g.get("url") != url:
                        g["url"] = url
                        changed += 1
            if changed:
                self.save_dict(cfg)
            return changed

    def delete_group(self, name: str, remove_listeners: bool = True) -> None:
        with self._lock:
            cfg = self.load()
            groups = cfg.get("proxy-groups") or []
            if not any(isinstance(g, dict) and str(g.get("name") or "") == name for g in groups):
                raise ValueError("策略组不存在")
            remaining_groups = [
                g for g in groups if not (isinstance(g, dict) and str(g.get("name") or "") == name)
            ]
            # Pick a safe fallback target for any rule or parent group referencing the deleted group
            fallback_target = (
                str(remaining_groups[0]["name"])
                if remaining_groups and isinstance(remaining_groups[0], dict) and remaining_groups[0].get("name")
                else "DIRECT"
            )
            # Clean references in other proxy-groups
            for g in remaining_groups:
                if isinstance(g, dict) and isinstance(g.get("proxies"), list):
                    g["proxies"] = [p for p in g["proxies"] if p != name]
                    if not g["proxies"] and not g.get("use"):
                        g["proxies"] = ["DIRECT"]
            # Rewrite rules referencing the deleted group so mihomo never crashes with "Proxy not found"
            rules = cfg.get("rules")
            if isinstance(rules, list):
                new_rules = []
                for r in rules:
                    if isinstance(r, str):
                        parts = r.split(",")
                        if len(parts) >= 2 and parts[-1].strip() == name:
                            parts[-1] = fallback_target
                            new_rules.append(",".join(parts))
                            continue
                        if len(parts) >= 3 and parts[-2].strip() == name:
                            parts[-2] = fallback_target
                            new_rules.append(",".join(parts))
                            continue
                    new_rules.append(r)
                cfg["rules"] = new_rules

            cfg["proxy-groups"] = remaining_groups
            if remove_listeners and isinstance(cfg.get("listeners"), list):
                cfg["listeners"] = [
                    li for li in cfg["listeners"]
                    if not (isinstance(li, dict) and str(li.get("proxy") or "") == name)
                ]
            self.save_dict(cfg)

    def save_listener(self, payload: dict[str, Any], original_port: Optional[int] = None) -> dict[str, Any]:
        with self._lock:
            ltype = str(payload.get("type") or "socks").strip().lower()
            if ltype not in ALLOWED_LISTENER_TYPES:
                raise ValueError(f"不支持的入站协议：{ltype}")
            port = int(payload.get("port") or 0)
            if port < 1 or port > 65535:
                raise ValueError("端口号必须在 1-65535 之间")
            proxy = str(payload.get("proxy") or "").strip()
            if not proxy:
                raise ValueError("必须选择绑定的目标策略组")
            listen = str(payload.get("listen") or "0.0.0.0").strip() or "0.0.0.0"
            name = str(payload.get("name") or f"{ltype}-{proxy}-{port}").strip()

            cfg = self.load()
            listeners = cfg.get("listeners")
            if not isinstance(listeners, list):
                listeners = []
                cfg["listeners"] = listeners

            rec: dict[str, Any] = {
                "name": name,
                "type": ltype,
                "port": port,
                "listen": listen,
                "proxy": proxy,
            }
            if ltype in ("socks", "mixed"):
                rec["udp"] = bool(payload.get("udp", True))
            users_clean = []
            for u in payload.get("users") or []:
                if isinstance(u, dict) and str(u.get("username") or "").strip():
                    users_clean.append({
                        "username": str(u["username"]).strip(),
                        "password": str(u.get("password") or ""),
                    })
            if users_clean:
                rec["users"] = users_clean

            if original_port is not None:
                replaced = False
                for i, li in enumerate(listeners):
                    if isinstance(li, dict) and int(li.get("port") or 0) == int(original_port):
                        listeners[i] = rec
                        replaced = True
                        break
                if not replaced:
                    listeners.append(rec)
            else:
                listeners.append(rec)

            self.save_dict(cfg)
            return rec

    def delete_listener(self, port: int) -> None:
        with self._lock:
            cfg = self.load()
            listeners = cfg.get("listeners") or []
            new_list = [
                li for li in listeners
                if not (isinstance(li, dict) and int(li.get("port") or 0) == int(port))
            ]
            if len(new_list) == len(listeners):
                raise ValueError("未找到指定端口的入站规则")
            cfg["listeners"] = new_list
            self.save_dict(cfg)
