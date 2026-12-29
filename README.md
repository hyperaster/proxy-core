```text
SYS.MODULE // PROXY-CORE
CLASS      :: SELF-HOSTED MIHOMO PROXY GATEWAY & MULTI-PORT CONTROL PLANE
RUNTIME    :: MIHOMO + PYTHON 3.12 + REACT 19
```

# PROXY-CORE

[![IMAGE](https://img.shields.io/badge/DOCKER_HUB-proxy--core-F3C704?style=flat-square&labelColor=191919)](https://hub.docker.com/r/hyperastra/proxy-core)
[![ARCH](https://img.shields.io/badge/PLATFORM-amd64_%7C_arm64-191919?style=flat-square&labelColor=35373C)](https://github.com/hyperaster/proxy-core/actions)
[![UI](https://img.shields.io/badge/WEBUI-Endfield_x_PRTS-00FFA2?style=flat-square&labelColor=191919)](#01--overview)

> 自托管 Mihomo 代理网关与多端口可视化控制台（**PROXY HUB**）。单容器内置官方 `mihomo` 内核与 Python 3.12 控制面，支持订阅池节点精确勾选成组、策略组专属 `SOCKS5` / `HTTP` / `MIXED` 多端口入口、自定义分流规则与 NTFY 主备回退告警。

---

## 01 // OVERVIEW

- **Endfield × PRTS WebUI**：PC 与移动端自适应布局，默认跟随系统深浅主题与动态图标（炭灰深色 / 混凝土浅灰），统一工业黄 `#F3C704`，策略分流页支持短列优先双列排布与渲染异常兜底。
- **单容器融合架构**：内置官方 `mihomo` 内核与 Python 3.12 控制面守护进程，容器启动自动托管内核并支持优雅停机，也可通过环境变量切换为外部内核连接模式。
- **订阅池编排与节点筛选**：支持从 `proxy-providers` 订阅池精确勾选指定节点或使用正则筛选组建策略组（`select` / `url-test` / `fallback` / `load-balance`），提供策略组排序与可用节点筛选能力。
- **自定义分流规则**：可视化管理 `DOMAIN` / `DOMAIN-SUFFIX` / `DOMAIN-KEYWORD` / `IP-CIDR` 等自定义分流规则，保存即校验并触发热重载生效。
- **群组专属多端口与全局入口**：策略组支持直接绑定多个 `SOCKS5`、`HTTP`、`MIXED` 专属监听端口（支持端口冲突校验、可选账密鉴权与一键复制代理地址），并提供全局 `7890` 混合端口配置。
- **运维监控与告警推送**：涵盖订阅到期/流量巡检、批量订阅刷新与测速、实时速率曲线、按日/月流量持久化统计、内核内存监控、活跃连接规则诊断、运行时日志级别热切换及 NTFY 主备回退告警推送。
- **安全访问控制**：首次启动无默认密码建管向导，内置 `scrypt` 密码哈希与 `HttpOnly` 会话凭证。

---

## 02 // DEPLOYMENT

推荐使用 `host` 网络模式，以便在 Web 控制台内动态新增任意 `SOCKS5` / `HTTP` / `MIXED` 监听端口后立即生效：

```yaml
services:
  proxy-hub:
    image: hyperastra/proxy-core:latest
    container_name: proxy-hub
    network_mode: host
    restart: unless-stopped
    environment:
      - TZ=Asia/Shanghai
      - PX_PORT=11030
      - PX_DATA_DIR=/data
      - PX_MIHOMO_DIR=/mihomo
    volumes:
      - ./data:/data
      - ./mihomo:/mihomo
```

### 环境变量

| 变量 | 默认 | 说明 |
| :--- | :--- | :--- |
| `PX_HOST` | `0.0.0.0` | Web 控制台监听地址 |
| `PX_PORT` | `11030` | Web 控制台监听端口 |
| `PX_DATA_DIR` | `/data` | 控制台账号、流量记录与偏好配置目录 |
| `PX_MIHOMO_DIR` | `/mihomo` | mihomo 配置目录（含 `config.yaml` 与 `providers/`） |
| `PX_MANAGE_MIHOMO` | `1` | 是否由容器内置托管 mihomo 进程（`0` 为外部连接模式） |

启动后访问 `http://<host>:11030`，首次打开按初始化向导创建首个管理员账号即可开始配置订阅与策略组。
