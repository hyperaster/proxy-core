import { useCallback, useEffect, useState } from 'react';
import { proxyApi, setOnAuthRequired } from './api/client';
import type { AuthMeResponse, OverviewResponse, ProxyGroupItem, UserInfo } from './api/types';
import { AppShell, DialogProvider, ToastProvider, useDialog, useToast, type NavItem } from './components/endfield';
import { AuthGate } from './features/auth/AuthGate';
import { GroupComposerModal } from './features/groups/GroupComposerModal';
import { GroupsPage } from './features/groups/GroupsPage';
import { ProvidersPage } from './features/providers/ProvidersPage';
import { SettingsPage } from './features/settings/SettingsPage';
import { TrafficPage } from './features/traffic/TrafficPage';
import { useNavHistory } from './hooks/useNavHistory';
import { useScrollLock } from './hooks/useScrollLock';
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

const SYS_META = [
  { label: 'ENGINE', value: 'MIHOMO + PYTHON' },
  { label: 'UI', value: 'REACT 19' },
  { label: 'STREAM', value: 'NONE' },
];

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
  const [loading, setLoading] = useState(true);
  const [settingsHasUnsaved, setSettingsHasUnsaved] = useState(false);

  const [composerOpen, setComposerOpen] = useState(false);
  const [editingGroup, setEditingGroup] = useState<ProxyGroupItem | null>(null);
  const [seedNodes, setSeedNodes] = useState<string[]>([]);

  const loadOverview = useCallback(async () => {
    try {
      const data = await proxyApi.overview();
      setOverview(data);
    } catch (e) {
      if (!String(e).includes('登录')) toast(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  useEffect(() => {
    const id = window.setInterval(() => {
      if (document.visibilityState === 'visible' && activeTab !== 'settings' && !composerOpen) {
        void loadOverview();
      }
    }, 15000);
    return () => window.clearInterval(id);
  }, [loadOverview, activeTab, composerOpen]);

  useEffect(() => {
    const nav = NAV_ITEMS.find(n => n.id === activeTab);
    document.title = `${nav?.cn ?? ''} · PROXY HUB`;
  }, [activeTab]);

  useScrollLock(composerOpen);

  const routeHash = activeTab === 'groups' ? '' : `#/${activeTab}`;

  const handleExternalHashChange = useCallback((hash: string) => {
    setActiveTab(parseTabFromHash(hash));
    setComposerOpen(false);
  }, []);

  useNavHistory(
    [
      { id: 'tab', active: activeTab !== 'groups', onBack: () => setActiveTab('groups') },
      { id: 'composer', active: composerOpen, onBack: () => setComposerOpen(false) },
    ],
    routeHash,
    handleExternalHashChange,
  );

  const handleSelectTab = useCallback(
    async (nextTab: TabId) => {
      if (nextTab === activeTab) return;
      if (activeTab === 'settings' && settingsHasUnsaved) {
        const ok = await confirm({
          title: '存在未保存的系统设置',
          message: '当前页面仍有未保存的参数改动，离开后这些改动将丢失，确认离开？',
          confirmLabel: '放弃改动并离开',
          danger: true,
        });
        if (!ok) return;
        setSettingsHasUnsaved(false);
      }
      setActiveTab(nextTab);
      window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
    },
    [activeTab, settingsHasUnsaved, confirm],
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

  return (
    <AppShell
      brandTitle="PROXY HUB"
      brandVersion="V0.2.2"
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
        <span className="inline-flex items-center gap-1.5 h-[30px] px-2 sm:px-2.5 ef-mono text-[11px] font-bold border border-[var(--border)] bg-[var(--surface-2)] text-[var(--text)] max-w-[96px] sm:max-w-[130px] truncate">
          <span
            className={`w-[7px] h-[7px] shrink-0 ${
              overview?.mihomo_online ? 'bg-[var(--ok)]' : 'bg-[var(--warn)]'
            }`}
          />
          <span className="truncate">{user.username}</span>
        </span>
      }
      sysMeta={SYS_META}
    >
      {activeTab === 'groups' && (
        <GroupsPage
          overview={overview}
          loading={loading}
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
          onRefresh={loadOverview}
          onCreateGroupFromNodes={picked => {
            setActiveTab('groups');
            openCreateGroup(picked);
          }}
        />
      )}

      {activeTab === 'traffic' && (
        <TrafficPage active={activeTab === 'traffic'} mihomoOnline={Boolean(overview?.mihomo_online)} />
      )}

      {activeTab === 'settings' && (
        <SettingsPage
          user={user}
          groupNames={(overview?.groups || []).map(g => g.name)}
          onRefreshOverview={loadOverview}
          onUserUpdated={onUserUpdated}
          onLogout={onLogout}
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
        INITIALIZING PROXY HUB TERMINAL...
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
    <ToastProvider position="top-center">
      <DialogProvider>
        <ProxyHubInner />
      </DialogProvider>
    </ToastProvider>
  );
}
