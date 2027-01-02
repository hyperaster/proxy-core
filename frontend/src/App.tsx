import { Component, useCallback, useEffect, useMemo, useRef, useState, type ErrorInfo, type ReactNode } from 'react';
import { proxyApi, setOnAuthRequired } from './api/client';
import type { AuthMeResponse, OverviewResponse, ProxyGroupItem, UserInfo } from './api/types';
import { AccountMenu, AppShell, Button, DialogProvider, ToastProvider, useDialog, useToast, type NavItem } from './components/endfield';
import { AuthGate } from './features/auth/AuthGate';
import { GroupComposerModal } from './features/groups/GroupComposerModal';
import { GroupsPage } from './features/groups/GroupsPage';
import { ProvidersPage } from './features/providers/ProvidersPage';
import { SettingsPage } from './features/settings/SettingsPage';
import { TrafficPage } from './features/traffic/TrafficPage';
import { useNavHistory } from './hooks/useNavHistory';
import { useTheme, type ThemeMode, type ThemePref } from './hooks/useTheme';

type TabId = 'groups' | 'providers' | 'traffic' | 'settings';

const VALID_TABS: readonly TabId[] = ['groups', 'providers', 'traffic', 'settings'];

function parseTabFromHash(hash: string): TabId {
  try {
    const seg = hash.replace(/^#\/?/, '').split('/')[0] as TabId;
    if (VALID_TABS.includes(seg)) return seg;
  } catch {}
  return 'groups';
}

function readInitialTab(): TabId {
  return parseTabFromHash(window.location.hash);
}

const NAV_ITEMS: NavItem[] = [
  { id: 'groups', idx: '01', cn: '策略分流', mobileCn: '策略', en: 'GROUPS', crumb: '01 // 策略分流 GROUPS' },
  { id: 'providers', idx: '02', cn: '订阅节点', mobileCn: '订阅', en: 'PROVIDERS', crumb: '02 // 订阅节点 PROVIDERS' },
  { id: 'traffic', idx: '03', cn: '连接流量', mobileCn: '流量', en: 'TRAFFIC', crumb: '03 // 连接流量 TRAFFIC' },
  { id: 'settings', idx: '04', cn: '系统设置', mobileCn: '设置', en: 'SETTINGS', crumb: '04 // 系统设置 SETTINGS' },
];

class ProxyErrorBoundary extends Component<
  { children: ReactNode },
  { hasError: boolean; message: string }
> {
  state = { hasError: false, message: '' };

  static getDerivedStateFromError(error: Error) {
    return { hasError: true, message: error?.message || '未知界面渲染异常' };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[ProxyHub ErrorBoundary]', error, info);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="fixed inset-0 bg-[var(--bg)] grid place-items-center p-6">
          <div className="max-w-[460px] w-full bg-[var(--surface)] border border-[var(--border-strong)] p-6 flex flex-col gap-3">
            <div className="ef-mono text-[11px] font-bold text-[var(--danger)]">
              FATAL // TERMINAL RENDER FAULT
            </div>
            <div className="text-[16px] font-extrabold text-[var(--text)]">控制台界面发生意外异常</div>
            <div className="ef-mono text-[12px] text-[var(--text-3)] break-all bg-[var(--surface-2)] p-3 border border-[var(--border)]">
              {this.state.message}
            </div>
            <div className="flex items-center gap-2 pt-1">
              <Button variant="accent" onClick={() => window.location.reload()}>
                ↻ 重新加载
              </Button>
              <Button
                onClick={() => {
                  window.location.hash = '';
                  this.setState({ hasError: false, message: '' });
                }}
              >
                返回首页
              </Button>
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

function ProxyHubWorkspace({
  user,
  theme,
  themePref,
  onToggleTheme,
  onUserUpdated,
  onLogout,
}: {
  user: UserInfo;
  theme: ThemeMode;
  themePref: ThemePref;
  onToggleTheme: () => void;
  onUserUpdated: (u: UserInfo) => void;
  onLogout: () => void;
}) {
  const { toast } = useToast();
  const { confirm } = useDialog();

  const [activeTab, setActiveTab] = useState<TabId>(readInitialTab);
  const [overview, setOverview] = useState<OverviewResponse | null>(null);
  const [overviewError, setOverviewError] = useState('');
  const [loading, setLoading] = useState(true);
  const [settingsHasUnsaved, setSettingsHasUnsaved] = useState(false);
  const overviewReqSeq = useRef(0);

  const [composerOpen, setComposerOpen] = useState(false);
  const [editingGroup, setEditingGroup] = useState<ProxyGroupItem | null>(null);
  const [seedNodes, setSeedNodes] = useState<string[]>([]);

  const loadOverview = useCallback(async () => {
    const seq = ++overviewReqSeq.current;
    try {
      const data = await proxyApi.overview();
      if (seq !== overviewReqSeq.current) return;
      setOverview(data);
      setOverviewError('');
    } catch (e) {
      if (seq === overviewReqSeq.current) {
        const msg = e instanceof Error ? e.message : String(e);
        setOverviewError(msg);
        if (!msg.includes('登录')) toast(msg);
      }
    } finally {
      if (seq === overviewReqSeq.current) setLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  useEffect(() => {
    const id = window.setInterval(() => {
      if (document.visibilityState === 'visible' && !composerOpen) {
        void loadOverview();
      }
    }, 15000);
    return () => window.clearInterval(id);
  }, [loadOverview, activeTab, composerOpen]);

  useEffect(() => {
    const nav = NAV_ITEMS.find(n => n.id === activeTab);
    document.title = `${nav?.cn ?? ''} · PROXY HUB`;
  }, [activeTab]);

  const routeHash = activeTab === 'groups' ? '' : `#/${activeTab}`;

  const confirmLeaveSettings = useCallback(async () => {
    if (activeTab !== 'settings' || !settingsHasUnsaved) return true;
    const ok = await confirm({
      title: '存在未保存的系统设置',
      message: '当前页面仍有未保存的参数改动，离开后这些改动将丢失，确认离开？',
      confirmLabel: '放弃改动并离开',
      danger: true,
    });
    if (!ok) return false;
    setSettingsHasUnsaved(false);
    return true;
  }, [activeTab, settingsHasUnsaved, confirm]);

  const handleExternalHashChange = useCallback(
    (hash: string) => {
      const nextTab = parseTabFromHash(hash);
      if (nextTab === activeTab) {
        setComposerOpen(false);
        return;
      }
      if (activeTab === 'settings' && settingsHasUnsaved) {
        void (async () => {
          const canLeave = await confirmLeaveSettings();
          if (!canLeave) {
            try {
              window.history.replaceState(window.history.state, '', '#/settings');
            } catch {}
            return;
          }
          setActiveTab(nextTab);
          setComposerOpen(false);
        })();
        return;
      }
      setActiveTab(nextTab);
      setComposerOpen(false);
    },
    [activeTab, settingsHasUnsaved, confirmLeaveSettings],
  );

  useNavHistory(
    [
      {
        id: 'tab',
        active: activeTab !== 'groups',
        onBack: () => {
          if (activeTab === 'settings' && settingsHasUnsaved) {
            void (async () => {
              const canLeave = await confirmLeaveSettings();
              if (!canLeave) {
                // Restore the managed history entry so the browser back does not bypass the unsaved guard.
                try {
                  window.history.pushState({ efLayer: 'tab', efDepth: 1 }, '', '#/settings');
                } catch {}
                return;
              }
              setActiveTab('groups');
              window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
            })();
            return;
          }
          setActiveTab('groups');
        },
      },
      { id: 'composer', active: composerOpen, onBack: () => setComposerOpen(false) },
    ],
    routeHash,
    handleExternalHashChange,
  );

  const handleSelectTab = useCallback(
    async (nextTab: TabId) => {
      if (nextTab === activeTab) return;
      const canLeave = await confirmLeaveSettings();
      if (!canLeave) return;
      setActiveTab(nextTab);
      window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
    },
    [activeTab, confirmLeaveSettings],
  );

  const openCreateGroup = (initialNodes: string[] = []) => {
    setEditingGroup(null);
    setSeedNodes(initialNodes);
    setComposerOpen(true);
  };

  const openEditGroup = (g: ProxyGroupItem) => {
    setEditingGroup(g);
    setSeedNodes([]);
    setComposerOpen(true);
  };

  const sysMeta = useMemo(
    () => [
      { label: 'ENGINE', value: 'MIHOMO + PYTHON' },
      { label: 'UI', value: 'REACT 19' },
      {
        label: 'STREAM',
        value: overview?.ui_settings?.ntfy_enabled
          ? overview.ui_settings.notify_channel === 'email'
            ? 'EMAIL'
            : 'NTFY'
          : 'NONE',
      },
    ],
    [overview?.ui_settings?.ntfy_enabled, overview?.ui_settings?.notify_channel],
  );

  return (
    <AppShell
      brandTitle="PROXY HUB"
      brandVersion="V0.3.9"
      brandSub="ENDFIELD // MULTI-PORT MIHOMO GATEWAY"
      navItems={NAV_ITEMS}
      activeTab={activeTab}
      onSelectTab={id => {
        void handleSelectTab(id as TabId);
      }}
      theme={theme}
      themePref={themePref}
      onToggleTheme={onToggleTheme}
      topbarRight={
        <AccountMenu
          username={user.username}
          statusTone={overview?.mihomo_online ? 'ok' : 'warn'}
          onChangeUsername={async nextName => {
            const res = await proxyApi.changeUsername(nextName);
            onUserUpdated(res.user);
          }}
          onChangePassword={async (curPw, newPw) => {
            const res = await proxyApi.changePassword(curPw, newPw);
            onUserUpdated(res.user);
          }}
          onLogout={onLogout}
        />
      }
      sysMeta={sysMeta}
    >
      {activeTab === 'groups' && (
        <GroupsPage
          overview={overview}
          loading={loading}
          loadError={overviewError}
          onRefresh={loadOverview}
          onCreateGroup={() => openCreateGroup([])}
          onEditGroup={openEditGroup}
        />
      )}

      {activeTab === 'providers' && (
        <ProvidersPage
          providers={overview?.providers || []}
          nodes={overview?.nodes || []}
          mihomoOnline={Boolean(overview?.mihomo_online)}
          loading={loading}
          loadError={overviewError}
          expiryAlertDays={overview?.ui_settings?.expiry_alert_days ?? 7}
          trafficAlertPct={overview?.ui_settings?.traffic_alert_pct ?? 85}
          onRefresh={loadOverview}
          onCreateGroupFromNodes={picked => {
            setActiveTab('groups');
            openCreateGroup(picked);
          }}
        />
      )}

      {activeTab === 'traffic' && (
        <TrafficPage
          active={activeTab === 'traffic'}
          mihomoOnline={Boolean(overview?.mihomo_online)}
          loading={loading}
        />
      )}

      {activeTab === 'settings' && (
        <SettingsPage
          groupNames={(overview?.groups || []).map(g => g.name)}
          liveMihomoOnline={overview?.mihomo_online ?? null}
          liveProcess={overview?.process ?? null}
          onRefreshOverview={loadOverview}
          onDirtyChange={setSettingsHasUnsaved}
        />
      )}

      <GroupComposerModal
        open={composerOpen}
        editingGroup={editingGroup}
        initialSelectedNodes={seedNodes}
        allGroups={overview?.groups || []}
        allListeners={overview?.listeners || []}
        providers={overview?.providers || []}
        nodes={overview?.nodes || []}
        displayHost={overview?.ui_settings?.display_host || ''}
        globalTestUrl={overview?.ui_settings?.test_url || 'https://www.gstatic.com/generate_204'}
        globalTestInterval={overview?.ui_settings?.test_interval || 300}
        globalMixedPort={overview?.core_settings?.mixed_port}
        externalController={overview?.core_settings?.external_controller || ''}
        onClose={() => setComposerOpen(false)}
        onSaved={loadOverview}
      />
    </AppShell>
  );
}

function ProxyHubInner() {
  const { pref: themePref, theme, cycleTheme } = useTheme('pxhub_theme_v1');
  const [authMode, setAuthMode] = useState<'loading' | 'setup' | 'login' | 'authed'>('loading');
  const [user, setUser] = useState<UserInfo | null>(null);

  const onAuthed = useCallback((data: AuthMeResponse) => {
    setUser(data.user);
    setAuthMode('authed');
  }, []);

  useEffect(() => {
    setOnAuthRequired(setupReq => {
      setUser(null);
      setAuthMode(setupReq ? 'setup' : 'login');
    });

    (async () => {
      try {
        const st = await proxyApi.authStatus();
        if (st.setup_required) {
          setAuthMode('setup');
          return;
        }
      } catch {}
      try {
        const me = await proxyApi.authMe();
        onAuthed(me);
      } catch {
        setAuthMode(prev => (prev === 'setup' ? 'setup' : 'login'));
      }
    })();

    return () => setOnAuthRequired(null);
  }, [onAuthed]);

  const handleLogout = useCallback(async () => {
    await proxyApi.authLogout();
    setUser(null);
    setAuthMode('login');
  }, []);

  if (authMode === 'setup' || authMode === 'login') {
    return <AuthGate mode={authMode} theme={theme} onAuthed={onAuthed} />;
  }

  if (authMode === 'loading' || !user) {
    return (
      <div className="fixed inset-0 bg-[var(--bg)] grid place-items-center ef-mono text-[12px] text-[var(--text-3)]">
        正在初始化终端...
      </div>
    );
  }

  return (
    <ProxyHubWorkspace
      user={user}
      theme={theme}
      themePref={themePref}
      onToggleTheme={cycleTheme}
      onUserUpdated={setUser}
      onLogout={handleLogout}
    />
  );
}

export default function App() {
  return (
    <ProxyErrorBoundary>
      <ToastProvider position="top-center">
        <DialogProvider>
          <ProxyHubInner />
        </DialogProvider>
      </ToastProvider>
    </ProxyErrorBoundary>
  );
}
