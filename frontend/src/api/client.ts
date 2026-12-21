import type {
  AuthMeResponse,
  BackupItem,
  CoreSettings,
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
  if (res.status === 401 && !path.startsWith('/api/auth/')) {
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

  listUsers: () => req<{ users: UserInfo[] }>('/api/users'),
  createUser: (username: string, password: string, is_admin: boolean) =>
    req<{ user: UserInfo }>('/api/users', {
      method: 'POST',
      body: JSON.stringify({ username, password, is_admin }),
    }),
  updateUser: (id: number, patch: { username?: string; password?: string; is_admin?: boolean }) =>
    req<{ user: UserInfo }>(`/api/users/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  deleteUser: (id: number) => req<{ deleted: boolean }>(`/api/users/${id}`, { method: 'DELETE' }),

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
    req<{ name: string; delay: number | null }>('/api/nodes/delay', {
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

  getSettings: () =>
    req<{ core: CoreSettings; ui: UiSettings; process: ProcessStatus; backups: BackupItem[] }>('/api/settings'),
  saveSettings: (payload: { core?: Partial<CoreSettings>; ui?: Partial<UiSettings> }) =>
    req<{ core: CoreSettings; ui: UiSettings; reload: ReloadResult }>('/api/settings', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
  getRawConfig: () => req<{ raw: string; backups: BackupItem[] }>('/api/config/raw'),
  saveRawConfig: (raw: string) =>
    req<{ saved: boolean; reload: ReloadResult; backups: BackupItem[] }>('/api/config/raw', {
      method: 'PUT',
      body: JSON.stringify({ raw }),
    }),
  restoreBackup: (name: string) =>
    req<{ restored: string; reload: ReloadResult }>('/api/config/restore', {
      method: 'POST',
      body: JSON.stringify({ name }),
    }),
  reloadCore: () => req<{ reloaded: boolean }>('/api/core/reload', { method: 'POST' }),
  restartCore: () => req<{ restarting: boolean }>('/api/core/restart', { method: 'POST' }),
};
