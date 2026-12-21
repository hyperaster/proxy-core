# PROXY HUB (`proxy-core`)

内置官方 **mihomo** 内核的一体化自托管代理网关与可视化控制台，提供**订阅节点精确勾选成组**与**群组级独立 SOCKS5 / HTTP / MIXED 代理端口绑定**能力。

## 核心特性
- **单容器融合架构**：内置官方 `mihomo` 内核与 Python 3.12 控制面守护进程，启动自动托管并支持优雅停机。
- **可视化节点编排**：支持从 `proxy-providers` 订阅池中**精确勾选指定节点**或使用**正则筛选（含实时命中预览）**组建策略组（`select` / `url-test` / `fallback` / `load-balance`）。
- **群组专属多端口入口**：在策略组内直接绑定多个 `SOCKS5`、`HTTP`、`MIXED` 监听端口（支持端口冲突校验、可选账密鉴权与一键复制代理地址），保存即热重载生效。
- **全功能运维面板**：涵盖订阅管理、节点与群组延迟测试、实时上下行速率与活跃连接管理、内核日志、原始 `config.yaml` 编辑与自动快照回滚。
- **安全访问控制**：首次启动无默认密码建管向导、`scrypt` 密码哈希、`HttpOnly` 会话凭证与多账号权限管理。

## 快速部署

推荐使用 `host` 网络模式，以便在 Web 控制台内动态新增任意 `SOCKS5` / `HTTP` 监听端口后立即生效：

```bash
docker run -d \
  --name proxy-core \
  --restart unless-stopped \
  --network host \
  -e TZ=Asia/Shanghai \
  -e PX_PORT=11030 \
  -v ./data:/data \
  -v ./mihomo:/mihomo \
  hyperastra/proxy-core:latest
```

启动后访问 `http://<主机地址>:11030` 完成首个管理员账号初始化。

## 环境变量

| 变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `PX_HOST` | `0.0.0.0` | Web 控制台监听地址 |
| `PX_PORT` | `11030` | Web 控制台监听端口 |
| `PX_DATA_DIR` | `/data` | 控制台账号、偏好与配置备份目录 |
| `PX_MIHOMO_DIR` | `/mihomo` | mihomo 配置目录（含 `config.yaml` 与 `providers/`） |
| `PX_MANAGE_MIHOMO` | `1` | 是否由容器内置托管 mihomo 进程（`0` 为外部连接模式） |
