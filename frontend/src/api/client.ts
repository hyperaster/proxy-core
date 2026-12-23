import type {
  AuthMeResponse,
  CoreSettings,
  CustomRuleItem,
  ListenerItem,
  LogLine,
  OverviewResponse,
  ProcessStatus,
  ProviderItem,
  ProxyGroupItem,
  ReloadResult,
  TrafficResponse,
  UiSettings,
  UserInfo,
} from './types';

let onAuthRequired: ((setupRequired: boolean) => void) | null = null;

const AUTH_EXEMPT_PATHS = new Set([
  '/api/auth/login',
  '/api/auth/setup',
  '/api/auth/status',
  '/api/auth/me',
]);

export function setOnAuthRequired(cb: ((setupRequired: boolean) => void) | null) {
  onAuthRequired = cb;
}

async function req<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers || {});
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const res = await fetch(path, { ...init, headers, credentials: 'same-origin' });
  let data: any = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  const reqPath = path.split('?')[0];
  if (res.status === 401 && !AUTH_EXEMPT_PATHS.has(reqPath)) {
    onAuthRequired?.(Boolean(data?.setup_required));
    throw new Error(data?.error || '请先登录');
  }
  if (!res.ok) {
    throw new Error(data?.error || `请求失败 (${res.status})`);
  }
  return data as T;
}

export const proxyApi = {
  authStatus: () => req<{ setup_required: boolean }>('/api/auth/status'),
  authSetup: (username: string, password: string) =>
    req<{ user: UserInfo; token: string }>('/api/auth/setup', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    }),
  authLogin: (username: string, password: string) =>
    req<{ user: UserInfo; token: string }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    }),
  authLogout: () => req<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),
  authMe: () => req<AuthMeResponse>('/api/auth/me'),
  changePassword: (current_password: string, new_password: string) =>
    req<{ ok: boolean; user: UserInfo }>('/api/auth/password', {
      method: 'POST',
      body: JSON.stringify({ current_password, new_password }),
    }),
  changeUsername: (username: string) =>
    req<{ ok: boolean; user: UserInfo; token?: string }>('/api/auth/username', {
      method: 'POST',
      body: JSON.stringify({ username }),
    }),

  overview: () => req<OverviewResponse>('/api/overview'),

  createGroup: (payload: Partial<ProxyGroupItem>) =>
    req<{ group: ProxyGroupItem; reload: ReloadResult }>('/api/groups', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateGroup: (originalName: string, payload: Partial<ProxyGroupItem>) =>
    req<{ group: ProxyGroupItem; reload: ReloadResult }>(`/api/groups/${encodeURIComponent(originalName)}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
  deleteGroup: (name: string, removeListeners = true) =>
    req<{ deleted: boolean; reload: ReloadResult }>(
      `/api/groups/${encodeURIComponent(name)}?remove_listeners=${removeListeners ? '1' : '0'}`,
      { method: 'DELETE' },
    ),
  selectGroupNode: (groupName: string, nodeName: string) =>
    req<{ ok: boolean; group: string; now: string }>(`/api/groups/${encodeURIComponent(groupName)}/select`, {
      method: 'PUT',
      body: JSON.stringify({ name: nodeName }),
    }),
  testGroupDelay: (groupName: string) =>
    req<{ group: string; delays: Record<string, number> }>(`/api/groups/${encodeURIComponent(groupName)}/delay`, {
      method: 'POST',
    }),
  testNodeDelay: (nodeName: string) =>
    req<{ name: string; delay: number | null; timeout?: boolean }>('/api/nodes/delay', {
      method: 'POST',
      body: JSON.stringify({ name: nodeName }),
    }),

  createListener: (payload: Partial<ListenerItem>) =>
    req<{ listener: ListenerItem; reload: ReloadResult }>('/api/listeners', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateListener: (originalPort: number, payload: Partial<ListenerItem>) =>
    req<{ listener: ListenerItem; reload: ReloadResult }>(`/api/listeners/${originalPort}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
  deleteListener: (port: number) =>
    req<{ deleted: boolean; reload: ReloadResult }>(`/api/listeners/${port}`, { method: 'DELETE' }),

  createProvider: (payload: Partial<ProviderItem>) =>
    req<{ provider: ProviderItem; reload: ReloadResult }>('/api/providers', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateProvider: (originalName: string, payload: Partial<ProviderItem>) =>
    req<{ provider: ProviderItem; reload: ReloadResult }>(`/api/providers/${encodeURIComponent(originalName)}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
  deleteProvider: (name: string) =>
    req<{ deleted: boolean; reload: ReloadResult }>(`/api/providers/${encodeURIComponent(name)}`, {
      method: 'DELETE',
    }),
  refreshProvider: (name: string) =>
    req<{ ok: boolean }>(`/api/providers/${encodeURIComponent(name)}/update`, { method: 'POST' }),
  healthcheckProvider: (name: string) =>
    req<{ ok: boolean }>(`/api/providers/${encodeURIComponent(name)}/healthcheck`, { method: 'POST' }),

  traffic: () => req<TrafficResponse>('/api/traffic'),
  closeAllConnections: () => req<{ ok: boolean }>('/api/connections', { method: 'DELETE' }),
  closeConnection: (id: string) => req<{ ok: boolean }>(`/api/connections/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  logs: (limit = 200) => req<{ logs: LogLine[] }>(`/api/logs?limit=${limit}`),
  clearLogs: () => req<{ ok: boolean }>('/api/logs', { method: 'DELETE' }),
  setLogLevel: (log_level: string) =>
    req<{ ok: boolean; log_level: string; patched_live: boolean }>('/api/runtime/log-level', {
      method: 'POST',
      body: JSON.stringify({ log_level }),
    }),

  listRules: () => req<{ rules: CustomRuleItem[]; targets: string[] }>('/api/rules'),
  addRule: (rule: Partial<CustomRuleItem> & { prepend?: boolean }) =>
    req<{ rules: CustomRuleItem[]; reload: ReloadResult }>('/api/rules', {
      method: 'POST',
      body: JSON.stringify(rule),
    }),
  saveRules: (rules: CustomRuleItem[]) =>
    req<{ rules: CustomRuleItem[]; reload: ReloadResult }>('/api/rules', {
      method: 'PUT',
      body: JSON.stringify({ rules }),
    }),
  deleteRule: (index: number) =>
    req<{ rules: CustomRuleItem[]; reload: ReloadResult }>(`/api/rules/${index}`, {
      method: 'DELETE',
    }),

  getSettings: () =>
    req<{
      core: CoreSettings;
      ui: UiSettings;
      process: ProcessStatus;
      mihomo_online?: boolean;
      mihomo_version?: string | null;
      group_names?: string[];
    }>('/api/settings'),
  saveSettings: (payload: { core?: Partial<CoreSettings>; ui?: Partial<UiSettings> }) =>
    req<{ core: CoreSettings; ui: UiSettings; reload: ReloadResult }>('/api/settings', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
  testNtfy: (draft?: Partial<UiSettings>) =>
    req<{ ok: boolean; message?: string }>('/api/settings/test-ntfy', {
      method: 'POST',
      body: JSON.stringify(draft || {}),
    }),
  getRawConfig: () => req<{ raw: string }>('/api/config/raw'),
  saveRawConfig: (raw: string) =>
    req<{ saved: boolean; reload: ReloadResult }>('/api/config/raw', {
      method: 'PUT',
      body: JSON.stringify({ raw }),
    }),
  reloadCore: () => req<{ reloaded: boolean }>('/api/core/reload', { method: 'POST' }),
  restartCore: () => req<{ restarting: boolean }>('/api/core/restart', { method: 'POST' }),
};
