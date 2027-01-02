# -*- coding: utf-8 -*-
"""Unified notification helper (NTFY + minimalist SMTP Email) for PROXY HUB alerts."""
from __future__ import annotations

import base64
import email.utils
from email.message import EmailMessage
import html
import os
import re
import smtplib
import ssl
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

_TOPIC_RE = re.compile(r"^[A-Za-z0-9_.\-/]{1,128}$")
_CTRL_RE = re.compile(r"[\x00-\x1f\x7f]")
_PWD_CTRL_RE = re.compile(r"[\x00\r\n]")
_ALLOWED_MAIL_SECURITIES = frozenset({"none", "starttls", "ssl", "tls"})
_ALLOWED_NOTIFY_CHANNELS = frozenset({"ntfy", "email"})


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


def _reject_header_ctrl(value: str, label: str) -> str:
    text = str(value or "")
    if _CTRL_RE.search(text):
        raise ValueError(f"{label}包含非法控制字符或换行符（已拦截 SMTP Header 注入）")
    return text.strip()


def _parse_email_address(raw: str, label: str) -> str:
    clean = _reject_header_ctrl(raw, label)
    if not clean:
        return ""
    display, addr = email.utils.parseaddr(clean)
    if not addr or "@" not in addr or any(ch.isspace() for ch in addr):
        raise ValueError(f"{label}邮箱格式无效：{clean}")
    local, _, domain = addr.rpartition("@")
    if not local or not domain or domain.startswith(".") or domain.endswith("."):
        raise ValueError(f"{label}邮箱格式无效：{clean}")
    if display:
        _reject_header_ctrl(display, label)
    return clean


def _parse_recipients(raw_to: str) -> list[str]:
    clean = _reject_header_ctrl(raw_to, "收件人邮箱 (mail_to)")
    if not clean:
        return []
    parts = [p.strip() for p in re.split(r"[,;]+", clean) if p.strip()]
    out: list[str] = []
    for item in parts:
        out.append(_parse_email_address(item, "收件人邮箱"))
    return out


def _parse_relay_host(raw_relay: str, security: str) -> tuple[str, int]:
    clean = _reject_header_ctrl(raw_relay, "邮件中继地址 (mail_relay_host)")
    if not clean:
        return "", 0
    if any(ch.isspace() for ch in clean):
        raise ValueError("邮件中继地址不可包含空格")
    default_port = 465 if security == "ssl" else (587 if security == "starttls" else 25)
    candidate = clean if "://" in clean else f"smtp://{clean}"
    try:
        parsed = urllib.parse.urlsplit(candidate)
        host = parsed.hostname or ""
        port = parsed.port
    except ValueError as e:
        raise ValueError(f"邮件中继地址格式无效：{e}")
    if not host:
        raise ValueError("邮件中继主机名不能为空")
    final_port = port if port is not None else default_port
    if not (1 <= final_port <= 65535):
        raise ValueError("邮件中继端口超出范围 (1-65535)")
    return host, final_port


def validate_mail_patch(cfg: dict[str, Any]) -> None:
    """Validate email/notify channel fields for API save/test calls."""
    if "notify_channel" in cfg and cfg["notify_channel"] is not None:
        ch = str(cfg["notify_channel"]).strip().lower()
        if ch and ch not in _ALLOWED_NOTIFY_CHANNELS:
            raise ValueError("通知渠道仅支持 ntfy 或 email")
    if "mail_security" in cfg and cfg["mail_security"] is not None:
        sec = str(cfg["mail_security"]).strip().lower()
        if sec and sec not in _ALLOWED_MAIL_SECURITIES:
            raise ValueError("邮件加密方式仅支持 none、starttls、ssl 或 tls")
    sec_for_parse = str(cfg.get("mail_security") or os.environ.get("MAIL_SECURITY") or "none").strip().lower()
    if sec_for_parse not in _ALLOWED_MAIL_SECURITIES:
        sec_for_parse = "none"
    if "mail_to" in cfg and cfg["mail_to"]:
        _parse_recipients(str(cfg["mail_to"]))
    if "mail_from" in cfg and cfg["mail_from"]:
        _parse_email_address(str(cfg["mail_from"]), "发件人邮箱")
    if "mail_relay_host" in cfg and cfg["mail_relay_host"]:
        _parse_relay_host(str(cfg["mail_relay_host"]), sec_for_parse)
    if "mail_username" in cfg and cfg["mail_username"]:
        _reject_header_ctrl(str(cfg["mail_username"]), "SMTP 用户名")
    if "mail_password" in cfg and cfg["mail_password"]:
        if _PWD_CTRL_RE.search(str(cfg["mail_password"])):
            raise ValueError("SMTP 密码包含非法换行或空字符")
    if "mail_subject_prefix" in cfg and cfg["mail_subject_prefix"]:
        _reject_header_ctrl(str(cfg["mail_subject_prefix"]), "邮件主题前缀")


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
        if _CTRL_RE.search(token):
            raise ValueError("NTFY Token 包含无效控制字符")
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(url, data=message.encode("utf-8"), headers=headers, method="POST")
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _SafeRedirectHandler())
    with opener.open(req, timeout=8.0) as resp:
        resp.read()


def send_email(cfg: dict[str, Any], title: str, message: str) -> tuple[bool, str]:
    """Send a dual text/html email alert via stdlib smtplib + EmailMessage."""
    try:
        clean_title = _reject_header_ctrl(title, "邮件标题") or "PROXY HUB"
        prefix_raw = cfg.get("mail_subject_prefix")
        prefix = _reject_header_ctrl(
            "[PROXY HUB]" if prefix_raw is None else str(prefix_raw),
            "邮件主题前缀",
        )
        recipients = _parse_recipients(str(cfg.get("mail_to") or ""))
        if not recipients:
            return False, "未配置收件人邮箱 (mail_to)"

        raw_security = str(cfg.get("mail_security") or "").strip().lower()
        if not raw_security:
            raw_security = os.environ.get("MAIL_SECURITY", "").strip().lower()
        security = raw_security if raw_security in _ALLOWED_MAIL_SECURITIES else "none"

        relay_raw = str(cfg.get("mail_relay_host") or "").strip() or os.environ.get("MAIL_RELAY_HOST", "").strip()
        host, port = _parse_relay_host(relay_raw, security)
        if not host:
            return False, "未配置邮件中继地址（mail_relay_host 或 MAIL_RELAY_HOST）"

        raw_from = str(cfg.get("mail_from") or "").strip() or os.environ.get("MAIL_FROM", "").strip()
        if raw_from:
            sender = _parse_email_address(raw_from, "发件人邮箱")
        else:
            # Reuse first recipient email when both mail_from and MAIL_FROM are empty
            _, first_addr = email.utils.parseaddr(recipients[0])
            sender = first_addr or recipients[0]

        username = _reject_header_ctrl(str(cfg.get("mail_username") or ""), "SMTP 用户名")
        password = str(cfg.get("mail_password") or "")
        if password and _PWD_CTRL_RE.search(password):
            raise ValueError("SMTP 密码包含非法控制字符")

        subject = f"{prefix} {clean_title}".strip() if prefix else clean_title
        plain_body = f"{clean_title}\n\n{str(message or '').strip()}\n"
        escaped_title = html.escape(clean_title)
        escaped_msg = html.escape(str(message or "").strip()).replace("\n", "<br>")
        html_body = (
            "<!doctype html><html><body style=\"font-family:system-ui,-apple-system,sans-serif;"
            "color:#1f2937;line-height:1.6;padding:16px;\">"
            f"<h3 style=\"margin:0 0 12px;font-size:16px;color:#111827;\">{escaped_title}</h3>"
            f"<p style=\"margin:0;font-size:14px;white-space:normal;\">{escaped_msg}</p>"
            "</body></html>"
        )

        msg = EmailMessage()
        msg["Subject"] = subject
        msg["From"] = sender
        msg["To"] = ", ".join(recipients)
        msg.set_content(plain_body, subtype="plain", charset="utf-8")
        msg.add_alternative(html_body, subtype="html", charset="utf-8")

        if security == "ssl" or (security == "tls" and port == 465):
            ctx = ssl.create_default_context()
            with smtplib.SMTP_SSL(host, port, timeout=10.0, context=ctx) as client:
                if username:
                    client.login(username, password)
                client.send_message(msg)
        else:
            with smtplib.SMTP(host, port, timeout=10.0) as client:
                if security in ("starttls", "tls"):
                    client.ehlo()
                    client.starttls(context=ssl.create_default_context())
                    client.ehlo()
                if username:
                    client.login(username, password)
                client.send_message(msg)
        return True, f"已发送邮件至 {', '.join(recipients)} ({host}:{port})"
    except ValueError as e:
        return False, f"邮件配置拦截: {e}"
    except Exception as e:
        return False, f"邮件发送失败: {e}"


def push(
    cfg: dict[str, Any],
    title: str,
    message: str,
    tags: str = "satellite",
    priority: int = 3,
    force: bool = False,
) -> tuple[bool, str]:
    if not force and not cfg.get("ntfy_enabled"):
        return False, "告警通知未启用"
    channel = str(cfg.get("notify_channel") or "ntfy").strip().lower()
    if channel == "email":
        return send_email(cfg, title=title, message=message)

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
    channel = str(cfg.get("notify_channel") or "ntfy").strip().lower()
    if channel == "email":
        return push(
            cfg,
            title="PROXY HUB // 测试邮件通知",
            message="邮件告警通道连通正常。内核异常、策略组全节点不可用、订阅到期与流量阈值告警将通过此通道送达。",
            tags="white_check_mark,email",
            priority=3,
            force=True,
        )
    return push(
        cfg,
        title="PROXY HUB // 测试通知",
        message="NTFY 告警通道连通正常。内核异常、策略组全节点不可用、订阅到期与流量阈值告警将通过此通道送达。",
        tags="white_check_mark,satellite",
        priority=3,
        force=True,
    )
