export interface UserInfo {
  id: number;
  username: string;
  is_admin: boolean;
  created_at: string;
}

export interface AuthMeResponse {
  user: UserInfo;
}

export interface ProcessStatus {
  managed: boolean;
  binary_available: boolean;
  running: boolean;
  pid: number | null;
  uptime_sec: number;
  restarts: number;
}

export interface CoreSettings {
  mixed_port: number;
  allow_lan: boolean;
  bind_address: string;
  mode: 'rule' | 'global' | 'direct';
  log_level?: 'debug' | 'info' | 'warning' | 'error' | 'silent';
  ipv6: boolean;
  unified_delay: boolean;
  tcp_concurrent: boolean;
  external_controller: string;
  cn_direct: boolean;
  default_target: string;
}

export interface UiSettings {
  display_host: string;
  test_url: string;
  test_interval: number;
  test_timeout_ms: number;
  auto_reload: boolean;
  ntfy_enabled: boolean;
  ntfy_host: string;
  ntfy_base: string;
  ntfy_token: string;
  ntfy_topic: string;
  expiry_alert_days: number;
  traffic_alert_pct: number;
  failover_watchdog_enabled?: boolean;
  failover_probe_interval?: number;
  failover_max_fails?: number;
  notify_channel?: 'ntfy' | 'email';
  mail_to?: string;
  mail_relay_host?: string;
  mail_from?: string;
  mail_security?: 'none' | 'starttls' | 'ssl';
  mail_username?: string;
  mail_password?: string;
  mail_subject_prefix?: string;
  mail_relay_env_configured?: boolean;
  mail_from_env_configured?: boolean;
  mail_has_password?: boolean;
}

export interface ListenerAuthUser {
  username: string;
  password: string;
}

export interface ListenerItem {
  name: string;
  type: 'socks' | 'http' | 'mixed';
  port: number;
  listen: string;
  proxy: string;
  rule?: string;
  udp: boolean;
  users: ListenerAuthUser[];
}

export interface RuntimeNode {
  name: string;
  type: string;
  delay: number | null;
}

export interface ProxyGroupWatchdog {
  fail_streak: number;
  switch_count: number;
  last_switch_at: string;
  last_switch_from: string;
  last_switch_to: string;
}

export interface ProxyGroupItem {
  name: string;
  type: 'select' | 'url-test' | 'fallback' | 'load-balance';
  selection_mode: 'manual' | 'filter';
  selected_nodes: string[];
  use: string[];
  proxies: string[];
  filter: string;
  exclude_filter: string;
  url: string;
  interval: number;
  tolerance: number;
  timeout?: number;
  max_failed_times?: number;
  lazy?: boolean;
  legacy_fallback?: boolean;
  watchdog?: ProxyGroupWatchdog;
  strategy: string;
  cn_direct: boolean;
  listeners: ListenerItem[];
  now: string;
  runtime_nodes: RuntimeNode[];
}

export interface ProviderHealthCheck {
  enable: boolean;
  url: string;
  interval: number;
}

export interface ProviderItem {
  name: string;
  type: string;
  url: string;
  path: string;
  interval: number;
  health_check: ProviderHealthCheck;
  node_count: number;
  updated_at: string;
  subscription_info: {
    Upload?: number;
    Download?: number;
    Total?: number;
    Expire?: number;
  };
}

export interface NodeItem {
  name: string;
  provider: string;
  type: string;
  delay: number | null;
  udp: boolean;
}

export interface OverviewResponse {
  version: string;
  mihomo_online: boolean;
  mihomo_version: string | null;
  process: ProcessStatus;
  core_settings: CoreSettings;
  ui_settings: UiSettings;
  groups: ProxyGroupItem[];
  listeners: ListenerItem[];
  providers: ProviderItem[];
  nodes: NodeItem[];
  builtin_proxies: string[];
}

export interface ConnectionMetadata {
  network?: string;
  type?: string;
  sourceIP?: string;
  sourcePort?: string;
  destinationIP?: string;
  destinationPort?: string;
  host?: string;
  process?: string;
}

export interface ConnectionItem {
  id: string;
  metadata: ConnectionMetadata;
  upload: number;
  download: number;
  start: string;
  chains: string[];
  rule: string;
  rulePayload: string;
}

export interface TrafficMemory {
  inuse: number;
  oslimit: number;
}

export interface TrafficDailyStats {
  today: string;
  today_up: number;
  today_down: number;
  month: string;
  month_up: number;
  month_down: number;
  recent_days: Array<{ day: string; up: number; down: number }>;
}

export interface TrafficResponse {
  up: number;
  down: number;
  upload_total: number;
  download_total: number;
  connections: ConnectionItem[];
  memory?: TrafficMemory;
  stats?: TrafficDailyStats | null;
}

export interface LogLine {
  time: string;
  level: string;
  payload: string;
}

export interface ReloadResult {
  reloaded: boolean;
  restarted?: boolean;
  reason?: string;
  error?: string;
}
