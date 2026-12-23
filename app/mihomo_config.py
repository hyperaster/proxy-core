# -*- coding: utf-8 -*-
"""Mihomo config.yaml manager: groups, exact-node selection, listeners, providers."""
from __future__ import annotations

import copy
import os
import re
import secrets
import threading
from typing import Any, Optional
from urllib.parse import urlsplit

import yaml

ALLOWED_GROUP_TYPES = ("select", "url-test", "fallback", "load-balance")
ALLOWED_LISTENER_TYPES = ("socks", "http", "mixed")
ALLOWED_MODES = ("rule", "global", "direct")
ALLOWED_LOG_LEVELS = ("debug", "info", "warning", "error", "silent")
ALLOWED_RULE_TYPES = ("DOMAIN", "DOMAIN-SUFFIX", "DOMAIN-KEYWORD", "IP-CIDR", "SRC-IP-CIDR")
BUILTIN_PROXIES = ("DIRECT", "REJECT")
KNOWN_BUILTIN_PROXIES = frozenset({"DIRECT", "REJECT", "REJECT-DROP", "PASS", "COMPATIBLE"})
EXACT_FILTER_RE = re.compile(r"^\^\(\?:(.+)\)\$$")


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


def _cn_sub_rule_name(group_name: str) -> str:
    return f"cn-direct-{group_name}"


def _is_cn_direct_rule(rule: Any) -> bool:
    if not isinstance(rule, str):
        return False
    parts = [p.strip().upper() for p in rule.split(",")]
    return len(parts) >= 3 and parts[0] == "GEOIP" and parts[1] == "CN" and parts[2] == "DIRECT"


def _is_lan_direct_rule(rule: Any) -> bool:
    if not isinstance(rule, str):
        return False
    parts = [p.strip().upper() for p in rule.split(",")]
    return len(parts) >= 3 and parts[0] == "GEOIP" and parts[1] == "LAN" and parts[2] == "DIRECT"


def _is_match_rule(rule: Any) -> bool:
    if not isinstance(rule, str):
        return False
    parts = [p.strip().upper() for p in rule.split(",")]
    return len(parts) >= 2 and parts[0] == "MATCH"


def _extract_match_target(rules: Any) -> Optional[str]:
    if not isinstance(rules, list):
        return None
    for r in rules:
        if not isinstance(r, str):
            continue
        parts = [p.strip() for p in r.split(",")]
        if len(parts) >= 2 and parts[0].upper() == "MATCH" and parts[1]:
            return parts[1]
    return None


def _listener_group_name(listener: dict[str, Any], cfg: dict[str, Any]) -> str:
    """Resolve the proxy group owning a listener (via direct `proxy` or `sub-rules` `rule`)."""
    proxy = str(listener.get("proxy") or "").strip()
    if proxy:
        return proxy
    rule_name = str(listener.get("rule") or "").strip()
    if not rule_name:
        return ""
    sub_rules = cfg.get("sub-rules")
    if isinstance(sub_rules, dict):
        sr_list = sub_rules.get(rule_name)
        target = _extract_match_target(sr_list)
        if target:
            return target
    if rule_name.startswith("cn-direct-"):
        return rule_name[len("cn-direct-"):]
    return ""


def _rewrite_rule_target(rule: str, old_target: str, new_target: str) -> str:
    """Rewrite only the target slot of a Mihomo rule string."""
    parts = rule.split(",")
    if len(parts) < 2:
        return rule
    rtype = parts[0].strip().upper()
    if rtype == "MATCH":
        if parts[1].strip() == old_target:
            parts[1] = new_target
            return ",".join(parts)
        return rule
    if rtype in ("AND", "OR", "NOT"):
        if parts[-1].strip() == old_target:
            parts[-1] = new_target
            return ",".join(parts)
        return rule
    if len(parts) >= 3 and parts[2].strip() == old_target:
        parts[2] = new_target
        return ",".join(parts)
    return rule


def _dump_yaml(cfg: dict[str, Any]) -> str:
    return yaml.safe_dump(
        cfg,
        allow_unicode=True,
        sort_keys=False,
        default_flow_style=False,
        width=120,
    )


class MihomoConfigManager:
    def __init__(self, mihomo_dir: str):
        self.mihomo_dir = os.path.abspath(mihomo_dir)
        self.providers_dir = os.path.join(self.mihomo_dir, "providers")
        self.config_path = os.path.join(self.mihomo_dir, "config.yaml")
        self._lock = threading.RLock()
        self._cache_sig: Optional[tuple[int, int]] = None
        self._cache_raw: Optional[str] = None
        self._cache_dict: Optional[dict[str, Any]] = None
        os.makedirs(self.mihomo_dir, exist_ok=True)
        os.makedirs(self.providers_dir, exist_ok=True)
        self.ensure_config()

    def _invalidate_cache_locked(self) -> None:
        self._cache_sig = None
        self._cache_raw = None
        self._cache_dict = None

    def _file_sig(self) -> Optional[tuple[int, int]]:
        try:
            st = os.stat(self.config_path)
            return (int(st.st_mtime_ns), int(st.st_size))
        except OSError:
            return None

    def ensure_config(self) -> None:
        with self._lock:
            if not os.path.exists(self.config_path):
                self._write_raw_locked(_dump_yaml(_default_config()))

    def read_raw(self) -> str:
        with self._lock:
            self.ensure_config()
            sig = self._file_sig()
            if sig is not None and sig == self._cache_sig and self._cache_raw is not None:
                return self._cache_raw
            with open(self.config_path, encoding="utf-8") as f:
                raw = f.read()
            self._cache_sig = sig
            self._cache_raw = raw
            self._cache_dict = None
            return raw

    def load(self) -> dict[str, Any]:
        with self._lock:
            self.ensure_config()
            sig = self._file_sig()
            if sig is not None and sig == self._cache_sig and self._cache_dict is not None:
                return copy.deepcopy(self._cache_dict)
            raw = self.read_raw()
            data = yaml.safe_load(raw)
            if not isinstance(data, dict):
                raise ValueError("config.yaml 根节点必须是 YAML 映射对象")
            self._cache_dict = copy.deepcopy(data)
            return data

    def _write_raw_locked(self, content: str) -> None:
        tmp = self.config_path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            f.write(content)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, self.config_path)
        self._invalidate_cache_locked()

    def revert_raw(self, raw_yaml: str) -> None:
        """Restore an in-memory pre-mutation YAML snapshot back to config.yaml."""
        with self._lock:
            self._write_raw_locked(raw_yaml)

    def save_dict(self, cfg: dict[str, Any]) -> None:
        with self._lock:
            self._validate_ports(cfg)
            self._write_raw_locked(_dump_yaml(cfg))

    def save_raw(self, raw_yaml: str) -> dict[str, Any]:
        with self._lock:
            parsed = yaml.safe_load(raw_yaml)
            if not isinstance(parsed, dict):
                raise ValueError("YAML 根节点必须是键值对象")
            self._validate_ports(parsed)
            self._write_raw_locked(raw_yaml)
            return parsed

    def _resolve_provider_path(self, raw_path: str) -> tuple[str, str]:
        """Validate and resolve a provider cache file path strictly inside mihomo_dir/providers."""
        p = str(raw_path or "").strip()
        if not p or "\x00" in p:
            raise ValueError("订阅缓存路径无效")
        parts = p.replace("\\", "/").split("/")
        if ".." in parts:
            raise ValueError("订阅缓存路径不允许包含 ..")
        providers_root = os.path.realpath(self.providers_dir)
        joined = p if os.path.isabs(p) else os.path.join(self.mihomo_dir, p)
        resolved = os.path.realpath(joined)
        try:
            common = os.path.commonpath([providers_root, resolved])
        except ValueError:
            raise ValueError("订阅缓存路径必须位于 providers/ 目录内")
        if common != providers_root or resolved == providers_root:
            raise ValueError("订阅缓存路径必须位于 providers/ 目录内")
        return p, resolved

    def read_provider_cache_nodes(self, raw_path: str) -> set[str]:
        """Read node names from a single provider's local YAML cache file if safely inside providers/."""
        names_set: set[str] = set()
        try:
            _, fp = self._resolve_provider_path(raw_path)
        except ValueError:
            return names_set
        if not os.path.isfile(fp):
            return names_set
        try:
            with open(fp, encoding="utf-8") as f:
                doc = yaml.safe_load(f)
            if isinstance(doc, dict) and isinstance(doc.get("proxies"), list):
                for item in doc["proxies"]:
                    if isinstance(item, dict) and item.get("name"):
                        names_set.add(str(item["name"]))
        except Exception:
            pass
        return names_set

    # ==================== Controller Info ====================

    def get_controller_endpoint(self) -> tuple[str, str]:
        """Return (base_url, secret) for internal loopback access to mihomo."""
        cfg = self.load()
        ctrl = str(cfg.get("external-controller") or "127.0.0.1:9090").strip()
        secret = str(cfg.get("secret") or "")
        if "://" not in ctrl:
            if ctrl.startswith(":"):
                ctrl = f"http://127.0.0.1{ctrl}"
            else:
                ctrl = f"http://{ctrl}"
        parsed = urlsplit(ctrl)
        scheme = parsed.scheme or "http"
        host = parsed.hostname or "127.0.0.1"
        if host in ("0.0.0.0", "::", ""):
            host = "127.0.0.1"
        elif ":" in host and not host.startswith("["):
            host = f"[{host}]"
        port_part = f":{parsed.port}" if parsed.port else ""
        base_path = parsed.path.rstrip("/")
        return f"{scheme}://{host}{port_part}{base_path}", secret

    def _controller_port(self, cfg: dict[str, Any]) -> Optional[int]:
        ctrl = str(cfg.get("external-controller") or "").strip()
        if not ctrl:
            return None
        if "://" not in ctrl:
            if ctrl.startswith(":"):
                ctrl = f"http://127.0.0.1{ctrl}"
            else:
                ctrl = f"http://{ctrl}"
        try:
            return urlsplit(ctrl).port
        except ValueError:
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
            if cport in used:
                raise ValueError(f"端口 {cport} 冲突：external-controller 与 {used[cport]} 重复")
            used[cport] = "external-controller"
        listeners = cfg.get("listeners") or []
        if not isinstance(listeners, list):
            raise ValueError("listeners 必须是列表")
        seen_names: set[str] = set()
        for idx, item in enumerate(listeners):
            if not isinstance(item, dict):
                continue
            p = int(item.get("port", 0))
            if p < 1 or p > 65535:
                raise ValueError(f"入站规则 #{idx + 1} 端口无效：{p}")
            raw_name = str(item.get("name") or "").strip()
            label = raw_name or f"listener-{idx + 1}"
            if raw_name:
                if raw_name in seen_names:
                    raise ValueError(f"入站名称冲突：{raw_name} 重复")
                seen_names.add(raw_name)
            if p in used:
                raise ValueError(f"端口 {p} 冲突：{label} 与 {used[p]} 重复")
            used[p] = label

    # ==================== Structured Views ====================

    def get_core_settings(self) -> dict[str, Any]:
        cfg = self.load()
        rules = cfg.get("rules") or []
        cn_direct = any(_is_cn_direct_rule(r) for r in rules)
        default_target = _extract_match_target(rules)
        if not default_target:
            groups = cfg.get("proxy-groups") or []
            first_group = next(
                (str(g["name"]) for g in groups if isinstance(g, dict) and g.get("name")),
                None,
            )
            default_target = first_group or "DIRECT"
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
            "cn_direct": cn_direct,
            "default_target": default_target,
        }

    def update_core_and_test_url(
        self,
        core_patch: Optional[dict[str, Any]] = None,
        test_url: Optional[str] = None,
        test_interval: Optional[int] = None,
    ) -> tuple[dict[str, Any], bool]:
        """Atomically apply core settings and/or group test_url & interval sync in a single YAML write."""
        with self._lock:
            cfg = self.load()
            changed = False

            url = str(test_url or "").strip()
            iv: Optional[int] = None
            if test_interval is not None:
                iv = int(test_interval)
                if iv < 30 or iv > 86400:
                    raise ValueError("测速间隔必须在 30-86400 秒之间")

            if url or iv is not None:
                for g in cfg.get("proxy-groups") or []:
                    if isinstance(g, dict) and g.get("type") in ("url-test", "fallback", "load-balance"):
                        if url and g.get("url") != url:
                            g["url"] = url
                            changed = True
                        if iv is not None and int(g.get("interval") or 0) != iv:
                            g["interval"] = iv
                            changed = True

            if isinstance(core_patch, dict):
                if "mixed_port" in core_patch:
                    p = int(core_patch["mixed_port"])
                    if p < 1 or p > 65535:
                        raise ValueError("mixed-port 必须在 1-65535 之间")
                    if cfg.get("mixed-port") != p:
                        cfg["mixed-port"] = p
                        changed = True
                if "allow_lan" in core_patch:
                    val = bool(core_patch["allow_lan"])
                    if cfg.get("allow-lan") != val:
                        cfg["allow-lan"] = val
                        changed = True
                if "bind_address" in core_patch:
                    val_str = str(core_patch["bind_address"] or "*").strip()
                    if cfg.get("bind-address") != val_str:
                        cfg["bind-address"] = val_str
                        changed = True
                if "mode" in core_patch:
                    m = str(core_patch["mode"]).strip().lower()
                    if m not in ALLOWED_MODES:
                        raise ValueError("无效的运行模式")
                    if cfg.get("mode") != m:
                        cfg["mode"] = m
                        changed = True
                if "log_level" in core_patch and core_patch["log_level"] is not None:
                    lv = str(core_patch["log_level"]).strip().lower()
                    if lv not in ALLOWED_LOG_LEVELS:
                        raise ValueError("无效的日志级别")
                    if cfg.get("log-level") != lv:
                        cfg["log-level"] = lv
                        changed = True
                if "ipv6" in core_patch:
                    val = bool(core_patch["ipv6"])
                    if cfg.get("ipv6") != val:
                        cfg["ipv6"] = val
                        changed = True
                if "unified_delay" in core_patch:
                    val = bool(core_patch["unified_delay"])
                    if cfg.get("unified-delay") != val:
                        cfg["unified-delay"] = val
                        changed = True
                if "tcp_concurrent" in core_patch:
                    val = bool(core_patch["tcp_concurrent"])
                    if cfg.get("tcp-concurrent") != val:
                        cfg["tcp-concurrent"] = val
                        changed = True

                if "cn_direct" in core_patch or "default_target" in core_patch:
                    if "mode" not in core_patch and str(cfg.get("mode") or "").strip().lower() != "rule":
                        cfg["mode"] = "rule"
                        changed = True

                    existing_rules = [r for r in (cfg.get("rules") or []) if isinstance(r, str)]
                    cur_cn_direct = any(_is_cn_direct_rule(r) for r in existing_rules)
                    groups = cfg.get("proxy-groups") or []
                    group_names = [
                        str(g["name"]) for g in groups if isinstance(g, dict) and g.get("name")
                    ]
                    cur_target = _extract_match_target(existing_rules) or (
                        group_names[0] if group_names else "DIRECT"
                    )

                    want_cn_direct = (
                        bool(core_patch["cn_direct"])
                        if "cn_direct" in core_patch
                        else cur_cn_direct
                    )
                    if "default_target" in core_patch:
                        want_target = str(core_patch["default_target"] or "").strip()
                        valid_targets = {"DIRECT"} | set(group_names)
                        if want_target not in valid_targets:
                            raise ValueError(f"无效的全局默认出口目标：{want_target}")
                    else:
                        want_target = cur_target

                    lan_rules: list[str] = []
                    custom_rules: list[str] = []
                    for r in existing_rules:
                        if _is_match_rule(r) or _is_cn_direct_rule(r):
                            continue
                        if _is_lan_direct_rule(r):
                            if not lan_rules:
                                lan_rules.append(r)
                            continue
                        custom_rules.append(r)

                    if not lan_rules:
                        lan_rules = ["GEOIP,LAN,DIRECT,no-resolve"]

                    new_rules: list[str] = list(lan_rules) + custom_rules
                    if want_cn_direct:
                        new_rules.append("GEOIP,CN,DIRECT")
                    new_rules.append(f"MATCH,{want_target}")

                    if new_rules != existing_rules:
                        cfg["rules"] = new_rules
                        changed = True

            if changed:
                self.save_dict(cfg)
            return self.get_core_settings(), changed

    def update_core_settings(self, patch: dict[str, Any]) -> dict[str, Any]:
        core_out, _ = self.update_core_and_test_url(core_patch=patch, test_url=None)
        return core_out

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

            cfg = self.load()
            providers = cfg.get("proxy-providers")
            if not isinstance(providers, dict):
                providers = {}
                cfg["proxy-providers"] = providers

            old_item: Optional[dict[str, Any]] = None
            if original_name is not None:
                if original_name not in providers:
                    raise ValueError(f"订阅「{original_name}」不存在")
                raw_old = providers.get(original_name)
                if isinstance(raw_old, dict):
                    old_item = raw_old
                if original_name != name and name in providers:
                    raise ValueError(f"订阅「{name}」已存在")
            elif name in providers:
                raise ValueError(f"订阅「{name}」已存在")

            raw_path_in = payload.get("path")
            if raw_path_in is not None and str(raw_path_in).strip():
                path = str(raw_path_in).strip()
            elif old_item is not None and str(old_item.get("path") or "").strip():
                old_path_str = str(old_item["path"]).strip()
                if original_name and original_name != name and old_path_str == f"./providers/{original_name}.yaml":
                    path = f"./providers/{name}.yaml"
                else:
                    path = old_path_str
            else:
                path = f"./providers/{name}.yaml"

            path, new_fp = self._resolve_provider_path(path)

            if original_name is not None and original_name != name:
                providers.pop(original_name, None)
                # Preserve existing provider cache file when renaming, overwriting any stale file at new_fp
                if isinstance(old_item, dict):
                    old_rel = str(old_item.get("path") or f"./providers/{original_name}.yaml").strip()
                    try:
                        _, old_fp = self._resolve_provider_path(old_rel)
                    except ValueError:
                        old_fp = ""
                    if old_fp and old_fp != new_fp and os.path.isfile(old_fp):
                        os.makedirs(os.path.dirname(new_fp), exist_ok=True)
                        tmp_fp = new_fp + ".tmp"
                        with open(old_fp, "rb") as src, open(tmp_fp, "wb") as dst:
                            dst.write(src.read())
                            dst.flush()
                            os.fsync(dst.fileno())
                        os.replace(tmp_fp, new_fp)
                # Update group `use` references
                for g in cfg.get("proxy-groups") or []:
                    if isinstance(g, dict) and isinstance(g.get("use"), list):
                        g["use"] = [name if u == original_name else u for u in g["use"]]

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

    def delete_provider(
        self,
        name: str,
        provider_node_map: Optional[dict[str, set[str]]] = None,
    ) -> None:
        with self._lock:
            cfg = self.load()
            providers = cfg.get("proxy-providers")
            if not isinstance(providers, dict) or name not in providers:
                raise ValueError("订阅不存在")
            old_item = providers.pop(name)

            for g in cfg.get("proxy-groups") or []:
                if not isinstance(g, dict) or not isinstance(g.get("use"), list):
                    continue
                if name not in g["use"]:
                    continue
                g["use"] = [u for u in g["use"] if u != name]
                if not g["use"]:
                    g.pop("use", None)
                    # Clear provider filters so fallback DIRECT is never filtered out to 0 nodes
                    g.pop("filter", None)
                    g.pop("exclude-filter", None)
                    if not g.get("proxies"):
                        g["proxies"] = ["DIRECT"]
                else:
                    exact_nodes = parse_exact_filter(str(g.get("filter") or ""))
                    if exact_nodes is not None:
                        rem_nodes: set[str] = set()
                        for rem_p in g["use"]:
                            if provider_node_map is not None and rem_p in provider_node_map:
                                rem_nodes.update(provider_node_map[rem_p])
                            else:
                                rem_cfg = providers.get(rem_p)
                                rem_rel = (
                                    str(rem_cfg.get("path") or f"./providers/{rem_p}.yaml").strip()
                                    if isinstance(rem_cfg, dict)
                                    else f"./providers/{rem_p}.yaml"
                                )
                                rem_nodes.update(self.read_provider_cache_nodes(rem_rel))
                        kept_exact = [n for n in exact_nodes if n in rem_nodes]
                        if kept_exact:
                            g["filter"] = build_exact_filter(kept_exact)
                        else:
                            g.pop("use", None)
                            g.pop("filter", None)
                            g.pop("exclude-filter", None)
                            if not g.get("proxies"):
                                g["proxies"] = ["DIRECT"]

            self.save_dict(cfg)

            # Remove local cache file if safely inside providers/
            old_rel = (
                str(old_item.get("path") or f"./providers/{name}.yaml").strip()
                if isinstance(old_item, dict)
                else f"./providers/{name}.yaml"
            )
            try:
                _, old_fp = self._resolve_provider_path(old_rel)
                if os.path.isfile(old_fp):
                    os.remove(old_fp)
            except (ValueError, OSError):
                pass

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
            resolved_proxy = _listener_group_name(item, cfg)
            rec: dict[str, Any] = {
                "name": str(item.get("name") or ""),
                "type": str(item.get("type") or "socks"),
                "port": int(item.get("port") or 0),
                "listen": str(item.get("listen") or "0.0.0.0"),
                "proxy": resolved_proxy,
                "udp": bool(item.get("udp", True)),
                "users": users_out,
            }
            rule_name = str(item.get("rule") or "").strip()
            if rule_name:
                rec["rule"] = rule_name
            out.append(rec)
        return out

    def list_groups(self) -> list[dict[str, Any]]:
        cfg = self.load()
        raw_groups = cfg.get("proxy-groups") or []
        if not isinstance(raw_groups, list):
            return []
        listeners = self.list_listeners()
        sub_rules = cfg.get("sub-rules") if isinstance(cfg.get("sub-rules"), dict) else {}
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
            expected_sr = _cn_sub_rule_name(name)
            cn_direct = False
            if bound:
                for li in bound:
                    rname = str(li.get("rule") or "").strip()
                    if not rname:
                        continue
                    if rname == expected_sr:
                        cn_direct = True
                        break
                    sr_list = sub_rules.get(rname)
                    if isinstance(sr_list, list) and any(_is_cn_direct_rule(r) for r in sr_list):
                        cn_direct = True
                        break
            elif expected_sr in sub_rules:
                cn_direct = True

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
                "cn_direct": cn_direct,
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

            if original_name is not None:
                if existing_idx is None:
                    raise ValueError(f"策略组「{original_name}」不存在")
                if original_name != name and any(
                    isinstance(g, dict) and str(g.get("name") or "") == name for g in groups
                ):
                    raise ValueError(f"策略组「{name}」已存在")
            elif existing_idx is not None:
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

                valid_static: set[str] = set(KNOWN_BUILTIN_PROXIES)
                for sp in cfg.get("proxies") or []:
                    if isinstance(sp, dict) and sp.get("name"):
                        valid_static.add(str(sp["name"]))
                self_names = {name}
                if original_name:
                    self_names.add(original_name)
                for grp in groups:
                    if isinstance(grp, dict) and grp.get("name"):
                        gname_i = str(grp["name"])
                        if gname_i not in self_names:
                            valid_static.add(gname_i)

                # Partition selected nodes into provider-backed nodes vs validated static/builtin/group targets
                matched_providers: list[str] = []
                provider_nodes: list[str] = []
                static_proxies: list[str] = []
                dropped_nodes: list[str] = []
                for node in selected:
                    found_provs = [pname for pname, nset in provider_node_map.items() if node in nset]
                    if found_provs:
                        provider_nodes.append(node)
                        for p in found_provs:
                            if p not in matched_providers:
                                matched_providers.append(p)
                    elif node in valid_static:
                        static_proxies.append(node)
                    else:
                        dropped_nodes.append(node)

                if not static_proxies and not provider_nodes:
                    sample = ", ".join(dropped_nodes[:5])
                    raise ValueError(f"所选节点均不存在或已从订阅中下线：{sample}")

                if static_proxies:
                    new_group["proxies"] = static_proxies
                if provider_nodes:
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

            # Determine cn_direct setting (preserve existing on partial update if omitted)
            sub_rules = cfg.get("sub-rules")
            if not isinstance(sub_rules, dict):
                sub_rules = {}
            if "cn_direct" in payload:
                cn_direct = bool(payload.get("cn_direct"))
            elif original_name is not None:
                prev_sr = _cn_sub_rule_name(original_name)
                prev_lis = cfg.get("listeners") if isinstance(cfg.get("listeners"), list) else []
                cn_direct = prev_sr in sub_rules or any(
                    isinstance(li, dict) and str(li.get("rule") or "").strip() == prev_sr
                    for li in prev_lis
                )
            else:
                cn_direct = False

            # Update rename references in rules, sub-rules & other groups
            if original_name and original_name != name:
                for g in groups:
                    if isinstance(g, dict) and isinstance(g.get("proxies"), list):
                        g["proxies"] = [name if p == original_name else p for p in g["proxies"]]
                rules = cfg.get("rules")
                if isinstance(rules, list):
                    cfg["rules"] = [
                        _rewrite_rule_target(r, original_name, name) if isinstance(r, str) else r
                        for r in rules
                    ]
                old_sr = _cn_sub_rule_name(original_name)
                sub_rules.pop(old_sr, None)
                for sr_k, sr_v in list(sub_rules.items()):
                    if isinstance(sr_v, list):
                        sub_rules[sr_k] = [
                            _rewrite_rule_target(r, original_name, name) if isinstance(r, str) else r
                            for r in sr_v
                        ]

            target_sr = _cn_sub_rule_name(name)
            old_names = {name}
            if original_name:
                old_names.add(original_name)

            # Sync bound listeners if provided in payload
            has_bound_listeners = False
            if "listeners" in payload and isinstance(payload["listeners"], list):
                existing_listeners = cfg.get("listeners")
                if not isinstance(existing_listeners, list):
                    existing_listeners = []
                # Keep listeners belonging to other groups (checking both `proxy` and `rule`)
                kept = [
                    copy.deepcopy(li)
                    for li in existing_listeners
                    if isinstance(li, dict) and _listener_group_name(li, cfg) not in old_names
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
                    }
                    if cn_direct:
                        rec["rule"] = target_sr
                    else:
                        rec["proxy"] = name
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
                    has_bound_listeners = True
                cfg["listeners"] = kept
            else:
                for li in cfg.get("listeners") or []:
                    if isinstance(li, dict) and _listener_group_name(li, cfg) in old_names:
                        has_bound_listeners = True
                        if cn_direct:
                            li["rule"] = target_sr
                            li.pop("proxy", None)
                        else:
                            li["proxy"] = name
                            li.pop("rule", None)

            if cn_direct and has_bound_listeners:
                sub_rules[target_sr] = [
                    "GEOIP,LAN,DIRECT,no-resolve",
                    "GEOIP,CN,DIRECT",
                    f"MATCH,{name}",
                ]
            else:
                sub_rules.pop(target_sr, None)

            if sub_rules:
                cfg["sub-rules"] = sub_rules
            else:
                cfg.pop("sub-rules", None)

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
                cfg["rules"] = [
                    _rewrite_rule_target(r, name, fallback_target) if isinstance(r, str) else r
                    for r in rules
                ]

            cfg["proxy-groups"] = remaining_groups
            if isinstance(cfg.get("listeners"), list):
                if remove_listeners:
                    cfg["listeners"] = [
                        li for li in cfg["listeners"]
                        if not (isinstance(li, dict) and _listener_group_name(li, cfg) == name)
                    ]
                else:
                    for li in cfg["listeners"]:
                        if isinstance(li, dict) and _listener_group_name(li, cfg) == name:
                            li["proxy"] = fallback_target
                            li.pop("rule", None)

            sub_rules = cfg.get("sub-rules")
            if isinstance(sub_rules, dict):
                sub_rules.pop(_cn_sub_rule_name(name), None)
                for sr_k, sr_v in list(sub_rules.items()):
                    if isinstance(sr_v, list):
                        sub_rules[sr_k] = [
                            _rewrite_rule_target(r, name, fallback_target) if isinstance(r, str) else r
                            for r in sr_v
                        ]
                if sub_rules:
                    cfg["sub-rules"] = sub_rules
                else:
                    cfg.pop("sub-rules", None)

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
            valid_targets = set(KNOWN_BUILTIN_PROXIES) | {
                str(g["name"])
                for g in (cfg.get("proxy-groups") or [])
                if isinstance(g, dict) and g.get("name")
            }
            if proxy not in valid_targets:
                raise ValueError(f"目标策略组「{proxy}」不存在")

            listeners = cfg.get("listeners")
            if not isinstance(listeners, list):
                listeners = []
                cfg["listeners"] = listeners

            sub_rules = cfg.get("sub-rules")
            expected_sr = _cn_sub_rule_name(proxy)
            use_sub_rule = isinstance(sub_rules, dict) and expected_sr in sub_rules

            rec: dict[str, Any] = {
                "name": name,
                "type": ltype,
                "port": port,
                "listen": listen,
            }
            if use_sub_rule:
                rec["rule"] = expected_sr
            else:
                rec["proxy"] = proxy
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
                    raise ValueError(f"未找到端口 {original_port} 对应的入站规则")
            else:
                listeners.append(rec)

            self.save_dict(cfg)
            return {**rec, "proxy": proxy}

    def delete_listener(self, port: int) -> None:
        with self._lock:
            cfg = self.load()
            listeners = cfg.get("listeners") or []
            removed_rules: set[str] = set()
            new_list = []
            for li in listeners:
                if isinstance(li, dict) and int(li.get("port") or 0) == int(port):
                    rname = str(li.get("rule") or "").strip()
                    if rname.startswith("cn-direct-"):
                        removed_rules.add(rname)
                else:
                    new_list.append(li)
            if len(new_list) == len(listeners):
                raise ValueError("未找到指定端口的入站规则")
            cfg["listeners"] = new_list
            if removed_rules and isinstance(cfg.get("sub-rules"), dict):
                still_used = {
                    str(li.get("rule") or "").strip()
                    for li in new_list
                    if isinstance(li, dict) and li.get("rule")
                }
                for rname in removed_rules - still_used:
                    cfg["sub-rules"].pop(rname, None)
                if not cfg["sub-rules"]:
                    cfg.pop("sub-rules", None)
            self.save_dict(cfg)

    # ==================== Structured Custom Routing Rules ====================

    @staticmethod
    def _parse_custom_rule_str(raw: str) -> dict[str, Any]:
        parts = [p.strip() for p in raw.split(",")]
        rtype = parts[0].upper() if parts else ""
        if rtype in ALLOWED_RULE_TYPES and len(parts) >= 3:
            no_res = any(p.lower() == "no-resolve" for p in parts[3:])
            return {
                "type": rtype,
                "value": parts[1],
                "target": parts[2],
                "no_resolve": no_res,
                "raw": raw,
                "editable": True,
            }
        return {
            "type": rtype or "RAW",
            "value": parts[1] if len(parts) > 1 else raw,
            "target": parts[2] if len(parts) > 2 else "",
            "no_resolve": False,
            "raw": raw,
            "editable": False,
        }

    def list_custom_rules(self) -> list[dict[str, Any]]:
        cfg = self.load()
        existing = [r for r in (cfg.get("rules") or []) if isinstance(r, str)]
        out: list[dict[str, Any]] = []
        for r in existing:
            if _is_lan_direct_rule(r) or _is_cn_direct_rule(r) or _is_match_rule(r):
                continue
            item = self._parse_custom_rule_str(r)
            item["index"] = len(out)
            out.append(item)
        return out

    def _build_rule_string(self, item: dict[str, Any], valid_targets: set[str]) -> str:
        if item.get("editable") is False and item.get("raw"):
            raw = str(item["raw"]).strip()
            if not raw or "\n" in raw or "\r" in raw:
                raise ValueError("自定义规则格式无效")
            return raw
        rtype = str(item.get("type") or "").strip().upper()
        if rtype not in ALLOWED_RULE_TYPES:
            raise ValueError(f"不支持的规则类型：{rtype}（支持 {', '.join(ALLOWED_RULE_TYPES)}）")
        value = str(item.get("value") or "").strip()
        if not value or "," in value or "\n" in value or "\r" in value:
            raise ValueError("规则匹配值不能为空，且不可包含逗号或换行符")
        target = str(item.get("target") or "").strip()
        if target not in valid_targets:
            raise ValueError(f"规则目标策略「{target}」不存在")
        no_resolve = bool(item.get("no_resolve", False))
        if rtype in ("IP-CIDR", "SRC-IP-CIDR") and no_resolve:
            return f"{rtype},{value},{target},no-resolve"
        return f"{rtype},{value},{target}"

    def _valid_rule_targets(self, cfg: dict[str, Any]) -> set[str]:
        targets = set(BUILTIN_PROXIES)
        for g in cfg.get("proxy-groups") or []:
            if isinstance(g, dict) and g.get("name"):
                targets.add(str(g["name"]))
        return targets

    def save_custom_rules(self, rules_in: list[dict[str, Any]]) -> list[dict[str, Any]]:
        with self._lock:
            cfg = self.load()
            valid_targets = self._valid_rule_targets(cfg)
            compiled: list[str] = []
            for item in rules_in:
                if not isinstance(item, dict):
                    continue
                compiled.append(self._build_rule_string(item, valid_targets))

            existing = [r for r in (cfg.get("rules") or []) if isinstance(r, str)]
            lan_rules = [r for r in existing if _is_lan_direct_rule(r)][:1] or ["GEOIP,LAN,DIRECT,no-resolve"]
            has_cn = any(_is_cn_direct_rule(r) for r in existing)
            groups = cfg.get("proxy-groups") or []
            first_group = next(
                (str(g["name"]) for g in groups if isinstance(g, dict) and g.get("name")),
                "DIRECT",
            )
            match_target = _extract_match_target(existing) or first_group

            new_rules = list(lan_rules) + compiled
            if has_cn:
                new_rules.append("GEOIP,CN,DIRECT")
            new_rules.append(f"MATCH,{match_target}")

            cfg["rules"] = new_rules
            self.save_dict(cfg)
            return self.list_custom_rules()

    def add_custom_rule(self, rule_in: dict[str, Any], prepend: bool = True) -> list[dict[str, Any]]:
        with self._lock:
            cfg = self.load()
            valid_targets = self._valid_rule_targets(cfg)
            raw_new = self._build_rule_string(rule_in, valid_targets)
            cur = self.list_custom_rules()
            kept = [r for r in cur if r["raw"].lower() != raw_new.lower()]
            new_item = self._parse_custom_rule_str(raw_new)
            merged = ([new_item] + kept) if prepend else (kept + [new_item])
            return self.save_custom_rules(merged)

    def delete_custom_rule(self, index: int) -> list[dict[str, Any]]:
        with self._lock:
            cur = self.list_custom_rules()
            if index < 0 or index >= len(cur):
                raise ValueError("指定的自定义规则不存在")
            cur.pop(index)
            return self.save_custom_rules(cur)
