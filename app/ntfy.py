# -*- coding: utf-8 -*-
"""NTFY push notification helper for PROXY HUB alerts."""
from __future__ import annotations

import base64
import re
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

_TOPIC_RE = re.compile(r"^[A-Za-z0-9_.\-/]{1,128}$")


def _redirect_target_allowed(old_url: str, new_url: str) -> bool:
    """Allow redirects only within the configured origin (or HTTP->HTTPS upgrade)."""
    try:
        old = urllib.parse.urlsplit(old_url)
        new = urllib.parse.urlsplit(new_url)
        old_port = old.port
        new_port = new.port
    except ValueError:
        return False
    old_scheme = old.scheme.lower()
    new_scheme = new.scheme.lower()
    if (
        old_scheme not in ("http", "https")
        or new_scheme not in ("http", "https")
        or not old.hostname
        or not new.hostname
        or new.username
        or new.password
    ):
        return False
    if old.hostname.lower().rstrip(".") != new.hostname.lower().rstrip("."):
        return False
    if old_scheme == "https" and new_scheme == "http":
        return False
    old_port = old_port or (443 if old_scheme == "https" else 80)
    new_port = new_port or (443 if new_scheme == "https" else 80)
    if old_port == new_port:
        return True
    return old_scheme == "http" and new_scheme == "https" and old_port == 80 and new_port == 443


class _SafeRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if not _redirect_target_allowed(req.full_url, newurl):
            raise urllib.error.HTTPError(
                newurl, code, "NTFY 重定向到不受信任的地址已被拒绝", headers, fp
            )
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def _encode_title(title: str) -> str:
    """Encode a title header without RFC-2047 line folding (Go net/http rejects folded newlines)."""
    # Strip CR/LF (and other header-breaking control chars) before any encoding path.
    text = re.sub(r"[\x00-\x1f\x7f]+", " ", str(title or "")).strip()
    if not text:
        return "PROXY HUB"
    try:
        text.encode("ascii")
        return text
    except UnicodeEncodeError:
        encoded = base64.b64encode(text.encode("utf-8")).decode("ascii")
        return f"=?UTF-8?B?{encoded}?="


def validate_topic(topic: str) -> str:
    t = str(topic or "").strip().strip("/")
    if not t:
        return ""
    if not _TOPIC_RE.match(t) or ".." in t:
        raise ValueError("NTFY Topic 格式无效（仅支持字母、数字、._-/，不超过 128 字符）")
    return t


def _normalize_base(url: str) -> str:
    u = str(url or "").strip().rstrip("/")
    if u and not u.startswith(("http://", "https://")):
        u = "https://" + u
    return u


def _post_once(url: str, title: str, message: str, token: str, tags: str, priority: int) -> None:
    headers = {
        "Title": _encode_title(title),
        "Priority": str(max(1, min(5, int(priority)))),
        "Content-Type": "text/plain; charset=utf-8",
        "User-Agent": "proxy-hub-ntfy/1.0",
    }
    clean_tags = re.sub(r"[\x00-\x1f\x7f]+", " ", str(tags or "")).strip()
    if clean_tags:
        headers["Tags"] = clean_tags
    if token:
        if re.search(r"[\x00-\x1f\x7f]", token):
            raise ValueError("NTFY Token 包含无效控制字符")
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(url, data=message.encode("utf-8"), headers=headers, method="POST")
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _SafeRedirectHandler())
    with opener.open(req, timeout=8.0) as resp:
        resp.read()


def push(
    cfg: dict[str, Any],
    title: str,
    message: str,
    tags: str = "satellite",
    priority: int = 3,
    force: bool = False,
) -> tuple[bool, str]:
    if not force and not cfg.get("ntfy_enabled"):
        return False, "NTFY 未启用"
    topic = validate_topic(str(cfg.get("ntfy_topic") or ""))
    if not topic:
        return False, "未配置 NTFY Topic"
    host = _normalize_base(str(cfg.get("ntfy_host") or ""))
    base = _normalize_base(str(cfg.get("ntfy_base") or ""))
    endpoints = [u for u in (host, base) if u]
    if not endpoints:
        return False, "未配置 NTFY 服务地址（Host 或 Base URL）"
    token = str(cfg.get("ntfy_token") or "").strip()

    last_err = ""
    for ep in endpoints:
        target = f"{ep}/{topic}"
        try:
            _post_once(target, title, message, token, tags, priority)
            return True, f"已推送至 {ep}/{topic}"
        except urllib.error.HTTPError as e:
            last_err = f"{ep} HTTP {e.code}"
            try:
                e.close()
            except Exception:
                pass
        except Exception as e:
            last_err = f"{ep} {e}"
    return False, f"推送失败: {last_err}"


def send_test(cfg: dict[str, Any]) -> tuple[bool, str]:
    return push(
        cfg,
        title="PROXY HUB // 测试通知",
        message="NTFY 告警通道连通正常。内核异常、订阅到期与流量阈值告警将通过此通道送达。",
        tags="white_check_mark,satellite",
        priority=3,
        force=True,
    )
