import { useEffect, useMemo, useRef, useState } from 'react';
import { proxyApi } from '../../api/client';
import type { ListenerItem, OverviewResponse, ProxyGroupItem, ReloadResult } from '../../api/types';
import {
  Button,
  Dropdown,
  HeroBanner,
  KpiCard,
  Panel,
  useDialog,
  useToast,
  type DropdownOption,
} from '../../components/endfield';

interface GroupsPageProps {
  overview: OverviewResponse | null;
  loading: boolean;
  loadError?: string;
  onRefresh: () => Promise<void>;
  onCreateGroup: () => void;
  onEditGroup: (g: ProxyGroupItem) => void;
}

type NodeSortMode = 'default' | 'name_asc' | 'name_desc' | 'delay_asc' | 'delay_desc';

const STRATEGY_LABELS: Record<string, string> = {
  select: '手动选择',
  'url-test': '智能优选',
  fallback: '故障转移（可升级）',
  'load-balance': '负载均衡',
};

const SORT_OPTIONS: DropdownOption[] = [
  { value: 'default', label: '默认顺序' },
  { value: 'name_asc', label: '名称 A-Z' },
  { value: 'name_desc', label: '名称 Z-A' },
  { value: 'delay_asc', label: '延迟升序' },
  { value: 'delay_desc', label: '延迟降序' },
];

const NON_TESTABLE_NODES = new Set(['DIRECT', 'REJECT', 'REJECT-DROP', 'PASS', 'COMPATIBLE']);

function buildProxyUri(li: ListenerItem, host: string, schemeOverride?: 'http' | 'socks5'): string {
  const scheme = schemeOverride ?? (li.type === 'socks' ? 'socks5' : 'http');
  const u = li.users?.[0];
  const auth = u?.username ? `${encodeURIComponent(u.username)}:${encodeURIComponent(u.password || '')}@` : '';
  return `${scheme}://${auth}${host}:${li.port}`;
}

function buildHostPort(li: ListenerItem, host: string): string {
  const u = li.users?.[0];
  const auth = u?.username ? `${encodeURIComponent(u.username)}:${encodeURIComponent(u.password || '')}@` : '';
  return `${auth}${host}:${li.port}`;
}

function fmtUptime(sec: number): string {
  if (!sec || sec <= 0) return '0S';
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d > 0) return `${d}D ${h}H`;
  if (h > 0) return `${h}H ${m}M`;
  if (m > 0) return `${m}M`;
  return `${sec}S`;
}

function reloadNotice(reload: ReloadResult | undefined, fallback: string): string {
  if (!reload) return fallback;
  if (reload.reloaded) return fallback;
  if (reload.reason === 'auto_reload_disabled') return `${fallback}（自动热重载已关闭）`;
  if (reload.reason === 'mihomo_offline') return `${fallback}（内核离线，待内核恢复后生效）`;
  if (reload.error) return `${fallback}，但热重载失败：${reload.error}`;
  return fallback;
}

export function GroupsPage({
  overview,
  loading,
  loadError = '',
  onRefresh,
  onCreateGroup,
  onEditGroup,
}: GroupsPageProps) {
  const { toast } = useToast();
  const { confirm } = useDialog();

  const [testingGroups, setTestingGroups] = useState<Set<string>>(new Set());
  const testingRef = useRef<Set<string>>(new Set());
  const batchRunningRef = useRef(false);
  const markGroupBusy = (name: string, busy: boolean) => {
    if (busy) {
      if (testingRef.current.has(name)) return;
      testingRef.current.add(name);
    } else {
      if (!testingRef.current.has(name)) return;
      testingRef.current.delete(name);
    }
    setTestingGroups(prev => {
      const next = new Set(prev);
      if (busy) next.add(name);
      else next.delete(name);
      return next;
    });
  };
  const [batchProgress, setBatchProgress] = useState<string | null>(null);
  const [migratingFallback, setMigratingFallback] = useState(false);
  const [localDelays, setLocalDelays] = useState<Record<string, number>>({});
  const [switchingGroups, setSwitchingGroups] = useState<Record<string, string>>({});
  const switchingRef = useRef<Record<string, string>>({});

  const [sortMode, setSortMode] = useState<NodeSortMode>('default');
  const [onlyUsable, setOnlyUsable] = useState(false);
  const [isXl, setIsXl] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.matchMedia('(min-width: 1280px)').matches : true,
  );

  useEffect(() => {
    const mq = window.matchMedia('(min-width: 1280px)');
    const onChange = (e: MediaQueryListEvent) => setIsXl(e.matches);
    setIsXl(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  const groups = overview?.groups || [];
  const listeners = overview?.listeners || [];
  const nodes = overview?.nodes || [];
  const proc = overview?.process;
  const displayHost =
    overview?.ui_settings?.display_host || (typeof window !== 'undefined' ? window.location.hostname : '127.0.0.1');

  const nodeDelayMap = useMemo(() => {
    const m = new Map<string, number | null>();
    for (const n of nodes) {
      if (n.delay != null) m.set(n.name, n.delay);
    }
    return m;
  }, [nodes]);

  useEffect(() => {
    if (!overview) return;
    setLocalDelays(prev => {
      if (Object.keys(prev).length === 0) return prev;
      const refreshed = new Set<string>();
      for (const g of overview.groups || []) {
        for (const n of g.runtime_nodes || []) {
          if (n.delay != null) refreshed.add(n.name);
        }
      }
      for (const n of overview.nodes || []) {
        if (n.delay != null) refreshed.add(n.name);
      }
      let changed = false;
      const next: Record<string, number> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (refreshed.has(k)) {
          changed = true;
        } else {
          next[k] = v;
        }
      }
      return changed ? next : prev;
    });
  }, [overview]);

  const resolveDelay = (name: string, rtDelay: number | null): number | null => {
    if (Object.prototype.hasOwnProperty.call(localDelays, name)) return localDelays[name];
    if (rtDelay != null) return rtDelay;
    return nodeDelayMap.get(name) ?? null;
  };

  const copyText = async (text: string, label: string) => {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        toast(`已复制 ${label}：${text}`);
        return;
      }
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      toast(ok ? `已复制 ${label}：${text}` : text);
    } catch {
      toast(text);
    }
  };

  const handleSelectNode = async (g: ProxyGroupItem, nodeName: string) => {
    if (
      switchingRef.current[g.name] ||
      testingRef.current.has(g.name) ||
      batchRunningRef.current ||
      g.now === nodeName
    ) {
      return;
    }
    switchingRef.current = { ...switchingRef.current, [g.name]: nodeName };
    setSwitchingGroups(prev => ({ ...prev, [g.name]: nodeName }));
    try {
      await proxyApi.selectGroupNode(g.name, nodeName);
      toast(`策略组「${g.name}」已切换至 ${nodeName}`);
      await onRefresh();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      if (switchingRef.current[g.name] === nodeName) {
        const next = { ...switchingRef.current };
        delete next[g.name];
        switchingRef.current = next;
        setSwitchingGroups(prev => {
          if (prev[g.name] !== nodeName) return prev;
          const n = { ...prev };
          delete n[g.name];
          return n;
        });
      }
    }
  };

  const runGroupDelayTest = async (g: ProxyGroupItem): Promise<Record<string, number>> => {
    const res = await proxyApi.testGroupDelay(g.name);
    const returned = res?.delays && typeof res.delays === 'object' ? res.delays : {};
    const patch: Record<string, number> = {};
    for (const n of g.runtime_nodes || []) {
      if (NON_TESTABLE_NODES.has(n.name)) continue;
      patch[n.name] = typeof returned[n.name] === 'number' ? returned[n.name] : 0;
    }
    for (const [k, v] of Object.entries(returned)) {
      if (typeof v === 'number' && !NON_TESTABLE_NODES.has(k)) patch[k] = v;
    }
    setLocalDelays(prev => ({ ...prev, ...patch }));
    return patch;
  };

  const handleTestDelay = async (g: ProxyGroupItem) => {
    if (
      batchRunningRef.current ||
      testingRef.current.has(g.name) ||
      !overview?.mihomo_online ||
      Boolean(switchingRef.current[g.name])
    ) {
      return;
    }
    markGroupBusy(g.name, true);
    try {
      await runGroupDelayTest(g);
      await onRefresh();
      toast(`策略组「${g.name}」延迟测试完成`);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      markGroupBusy(g.name, false);
    }
  };

  const handleTestAllGroups = async () => {
    if (groups.length === 0 || batchRunningRef.current) return;
    if (testingRef.current.size > 0) {
      toast('请等待当前测速任务完成后再开始全部测速');
      return;
    }
    batchRunningRef.current = true;
    const batchMarked = new Set<string>();
    let okCount = 0;
    let failCount = 0;
    try {
      for (let i = 0; i < groups.length; i += 1) {
        const g = groups[i];
        setBatchProgress(`测速 ${i + 1}/${groups.length}`);
        markGroupBusy(g.name, true);
        batchMarked.add(g.name);
        try {
          await runGroupDelayTest(g);
          okCount += 1;
        } catch {
          failCount += 1;
        } finally {
          markGroupBusy(g.name, false);
          batchMarked.delete(g.name);
        }
      }
      await onRefresh();
      toast(
        failCount > 0
          ? `全部策略组测速完成：成功 ${okCount}，失败 ${failCount}`
          : `全部 ${okCount} 个策略组测速完成`,
      );
    } finally {
      for (const name of batchMarked) markGroupBusy(name, false);
      batchRunningRef.current = false;
      setBatchProgress(null);
    }
  };

  const handleDeleteGroup = async (g: ProxyGroupItem) => {
    if (
      testingRef.current.has(g.name) ||
      batchRunningRef.current ||
      Boolean(switchingRef.current[g.name])
    ) {
      return;
    }
    const ok = await confirm({
      title: `删除策略组「${g.name}」`,
      message:
        g.listeners.length > 0
          ? `该策略组当前绑定了 ${g.listeners.length} 个代理端口，删除时将同步移除这些入站规则并热重载内核。`
          : '将从 CONFIG.YAML 中移除该策略组并触发热重载，确认继续？',
      confirmLabel: '确认删除',
      danger: true,
    });
    if (!ok) return;
    try {
      const res = await proxyApi.deleteGroup(g.name, true);
      toast(reloadNotice(res.reload, `已删除策略组「${g.name}」`));
      await onRefresh();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    }
  };

  const handleMigrateFallback = async () => {
    if (migratingFallback) return;
    setMigratingFallback(true);
    try {
      const res = await proxyApi.migrateFallbackGroups();
      const count = res.migrated?.length ?? 0;
      const baseMsg =
        count > 0
          ? `已将 ${count} 个故障转移组升级为智能优选`
          : '未发现需要升级的故障转移组';
      toast(reloadNotice(res.reload, baseMsg));
      await onRefresh();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setMigratingFallback(false);
    }
  };

  const hasLegacyFallback = groups.some(g => Boolean(g.legacy_fallback) || g.type === 'fallback');

  const restarts = proc?.restarts ?? 0;
  const initialLoading = loading && !overview;

  return (
    <section className="ef-anim-page w-full flex flex-col gap-4">
      <HeroBanner
        kicker="SECTOR 01 // MULTI-PORT ROUTING MATRIX"
        title="GROUPS // 策略与代理组"
        desc="从订阅节点中精确勾选或按规则编排策略组，并为每个群组绑定独立的混合代理入口（同时支持 HTTP / SOCKS5）。"
        actions={
          <>
            <Button variant="outline" onClick={() => void onRefresh()}>
              ↻ 刷新状态
            </Button>
            {groups.length > 0 && (
              <Button
                variant="outline"
                onClick={() => void handleTestAllGroups()}
                disabled={Boolean(batchProgress) || testingGroups.size > 0 || !overview?.mihomo_online}
                className={batchProgress ? 'ef-anim-pulse' : ''}
              >
                {batchProgress || '▶ 全部测速'}
              </Button>
            )}
            <Button variant="accent" onClick={onCreateGroup}>
              + 新建策略组
            </Button>
          </>
        }
      />

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <KpiCard
          label="GROUPS // 策略组"
          value={initialLoading ? '...' : String(groups.length).padStart(2, '0')}
          tone="default"
          sub="策略分组与出站调度编排"
        />
        <KpiCard
          label="LISTENERS // 代理端口"
          value={initialLoading ? '...' : String(listeners.length).padStart(2, '0')}
          tone="default"
          sub="HTTP / SOCKS5 混合代理入口"
        />
        <KpiCard
          label="NODES // 节点池"
          value={initialLoading ? '...' : String(nodes.length).padStart(2, '0')}
          tone="default"
          sub={`来自 ${overview?.providers?.length ?? 0} 个订阅源`}
        />
        <KpiCard
          label="CORE // 内核状态"
          value={initialLoading ? '...' : overview?.mihomo_online ? 'ONLINE' : 'OFFLINE'}
          tone={initialLoading ? 'default' : overview?.mihomo_online ? 'ok' : 'danger'}
          sub={
            initialLoading
              ? '正在加载内核状态'
              : overview?.mihomo_online
                ? `UP ${fmtUptime(proc?.uptime_sec ?? 0)}${restarts > 0 ? ` · 重启 ${restarts} 次` : ''} · ${(overview.mihomo_version || 'MIHOMO').toUpperCase()}`
                : '等待内核就绪'
          }
        />
      </div>

      <Panel
        idx="01"
        title="ROUTING GROUPS // 策略组与绑定入口"
        tag={`${groups.length} GROUPS`}
        tagTone={groups.length > 0 ? 'ok' : ''}
      >
        {groups.length > 0 && (
          <div className="flex items-center justify-between gap-2.5 flex-wrap mb-3.5 pb-3 border-b border-[var(--border)]">
            <div className="flex items-center gap-2 flex-wrap">
              <Dropdown
                size="sm"
                options={SORT_OPTIONS}
                value={sortMode}
                onChange={v => setSortMode(v as NodeSortMode)}
              />
              <button
                type="button"
                onClick={() => setOnlyUsable(v => !v)}
                className={`ef-pressable inline-flex items-center justify-center h-[32px] px-2.5 text-[12px] font-bold border whitespace-nowrap cursor-pointer ${
                  onlyUsable
                    ? 'ef-active-accent bg-[var(--accent-ui)] border-[var(--accent-ui)] text-[var(--accent-ui-ink)]'
                    : 'bg-[var(--surface)] border-[var(--border-strong)] text-[var(--text-2)] hover:bg-[var(--surface-3)] hover:text-[var(--text)]'
                }`}
              >
                可用节点
              </button>
            </div>
            <Button
              size="sm"
              variant="outline"
              className="ml-auto !px-2.5"
              disabled={sortMode === 'default' && !onlyUsable}
              onClick={() => {
                setSortMode('default');
                setOnlyUsable(false);
              }}
            >
              重置筛选
            </Button>
            {hasLegacyFallback && (
              <Button
                size="sm"
                variant="accent"
                disabled={migratingFallback}
                onClick={() => void handleMigrateFallback()}
              >
                {migratingFallback ? '升级中...' : '升级为智能优选'}
              </Button>
            )}
          </div>
        )}

        {loading && groups.length === 0 ? (
          <div className="py-12 text-center ef-mono text-[12px] text-[var(--text-3)]">正在加载策略组...</div>
        ) : groups.length === 0 ? loadError ? (
          <div className="py-12 flex flex-col items-center gap-3 text-center">
            <div className="text-[14px] font-bold text-[var(--danger)]">控制台状态加载失败</div>
            <div className="text-[12.5px] text-[var(--text-3)] max-w-[520px] break-words">{loadError}</div>
            <Button variant="accent" onClick={() => void onRefresh()}>
              ↻ 重试加载
            </Button>
          </div>
        ) : (
          <div className="py-12 flex flex-col items-center gap-3 text-center">
            <div className="text-[14px] font-bold text-[var(--text)]">尚未创建任何策略组</div>
            <div className="text-[12.5px] text-[var(--text-3)]">
              新建策略组后，可勾选订阅中的指定节点并直接分配混合代理端口。
            </div>
            <Button variant="accent" onClick={onCreateGroup}>
              + 创建第一个策略组
            </Button>
          </div>
        ) : (() => {
          const prepared = groups.map((g, idx) => {
            const rawNodes = g.runtime_nodes || [];
            const processedNodes = rawNodes
              .filter(n => {
                if (!onlyUsable) return true;
                if (n.name === g.now || NON_TESTABLE_NODES.has(n.name)) return true;
                const d = resolveDelay(n.name, n.delay);
                return d != null && d > 0;
              })
              .slice();

            if (sortMode === 'name_asc') {
              processedNodes.sort((a, b) =>
                a.name.localeCompare(b.name, 'zh-CN', { numeric: true, sensitivity: 'base' }),
              );
            } else if (sortMode === 'name_desc') {
              processedNodes.sort((a, b) =>
                b.name.localeCompare(a.name, 'zh-CN', { numeric: true, sensitivity: 'base' }),
              );
            } else if (sortMode === 'delay_asc' || sortMode === 'delay_desc') {
              processedNodes.sort((a, b) => {
                const da = resolveDelay(a.name, a.delay);
                const db = resolveDelay(b.name, b.delay);
                const hasA = da != null && da > 0;
                const hasB = db != null && db > 0;
                if (hasA && hasB && da !== db) {
                  return sortMode === 'delay_asc' ? da - db : db - da;
                }
                if (hasA !== hasB) return hasA ? -1 : 1;
                const rankA = da === 0 ? 1 : 0;
                const rankB = db === 0 ? 1 : 0;
                if (rankA !== rankB) return rankA - rankB;
                return a.name.localeCompare(b.name, 'zh-CN', { numeric: true, sensitivity: 'base' });
              });
            }

            const estHeight =
              148 +
              Math.max(1, g.listeners.length) * 44 +
              Math.max(1, Math.ceil(processedNodes.length / 2)) * 38;
            return { g, idx, rawNodes, processedNodes, estHeight };
          });

          const renderCard = ({ g, idx, rawNodes, processedNodes }: (typeof prepared)[number]) => {
            const activeNode = rawNodes.find(n => n.name === g.now);
            const activeDelay = g.now ? resolveDelay(g.now, activeNode?.delay ?? null) : null;

            return (
              <article
                key={g.name}
                className="ef-chamfer-card relative bg-[var(--surface)] border border-[var(--border)] shadow-[var(--card-shadow)] flex flex-col justify-between transition-[border-color,transform] duration-150 hover:border-[var(--accent-ui)] hover:-translate-y-0.5 min-w-0"
              >
                  {/* Group Header */}
                  <div className="ef-prts-mask relative px-4 py-3 bg-[var(--surface-2)] border-b border-[var(--border)] flex items-start justify-between gap-2 overflow-hidden">
                    <div className="relative z-[1] min-w-0 flex-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-[15.5px] font-extrabold text-[var(--text)] truncate">{g.name}</span>
                        <span className="ef-tag accent">
                          {STRATEGY_LABELS[g.type] || g.type.toUpperCase()}
                        </span>
                        <span className={`ef-tag ${g.cn_direct ? 'ok' : ''}`}>
                          {g.cn_direct ? 'CN 直连' : '全局代理'}
                        </span>
                        <span className="ef-tag">
                          {g.selection_mode === 'manual' ? '精确勾选' : '正则筛选'} ·{' '}
                          {rawNodes.length || g.selected_nodes.length} 节点
                        </span>
                        {(g.legacy_fallback || g.type === 'fallback') && (
                          <button
                            type="button"
                            disabled={migratingFallback}
                            onClick={() => void handleMigrateFallback()}
                            className="ef-pressable ef-tag warn cursor-pointer hover:border-[var(--accent-ui)]"
                            title="点击一键升级为智能优选（测速+秒级故障转移）"
                          >
                            {migratingFallback ? '升级中...' : '升级为智能优选'}
                          </button>
                        )}
                        {g.type === 'url-test' && g.watchdog && g.watchdog.switch_count > 0 && (
                          <span
                            className="ef-tag ok"
                            title={
                              g.watchdog.last_switch_from || g.watchdog.last_switch_to
                                ? `最近切换：${g.watchdog.last_switch_from || '—'} → ${g.watchdog.last_switch_to || '—'} @ ${g.watchdog.last_switch_at || '—'}`
                                : `自动切换 ${g.watchdog.switch_count} 次`
                            }
                          >
                            自动切换 {g.watchdog.switch_count} 次
                          </span>
                        )}
                        {g.type === 'url-test' && g.watchdog && g.watchdog.fail_streak > 0 && (
                          <span className="ef-tag warn">
                            探测异常 {g.watchdog.fail_streak}
                          </span>
                        )}
                      </div>
                      <div className="mt-1 ef-mono text-[11px] text-[var(--text-3)] flex items-center gap-2 flex-wrap">
                        <span>GRP-{String(idx + 1).padStart(2, '0')} // ACTIVE</span>
                        <span className="font-bold text-[var(--text)] truncate max-w-[240px]">
                          {g.now || '未激活'}
                        </span>
                        {activeDelay != null && activeDelay > 0 && (
                          <span
                            className={`font-bold transition-colors duration-200 ${
                              activeDelay < 150
                                ? 'text-[var(--ok)]'
                                : activeDelay < 400
                                  ? 'text-[var(--warn)]'
                                  : 'text-[var(--danger)]'
                            }`}
                          >
                            {activeDelay} MS
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="relative z-[1] flex items-center gap-1.5 shrink-0">
                      <Button size="sm" variant="accent" onClick={() => onEditGroup(g)}>
                        ⚙ 参数配置
                      </Button>
                      <Button
                        size="sm"
                        onClick={() => void handleTestDelay(g)}
                        disabled={
                          testingGroups.has(g.name) ||
                          Boolean(batchProgress) ||
                          Boolean(switchingGroups[g.name]) ||
                          !overview?.mihomo_online
                        }
                        className={testingGroups.has(g.name) ? 'ef-anim-pulse' : ''}
                      >
                        {testingGroups.has(g.name) ? '测速中...' : '▶ 测速'}
                      </Button>
                      <Button
                        size="sm"
                        variant="danger"
                        onClick={() => void handleDeleteGroup(g)}
                        disabled={
                          testingGroups.has(g.name) ||
                          Boolean(batchProgress) ||
                          Boolean(switchingGroups[g.name])
                        }
                      >
                        删除
                      </Button>
                    </div>
                  </div>

                  {/* Bound Listeners */}
                  <div className="px-4 py-3 border-b border-[var(--border)] bg-[var(--surface)]">
                    <div className="flex items-center justify-between gap-2 mb-2">
                      <span className="ef-mono text-[11px] font-bold text-[var(--text-3)]">
                        BOUND PROXIES // 专属代理地址 ({g.listeners.length})
                      </span>
                    </div>
                    {g.listeners.length === 0 ? (
                      <div className="text-[12px] text-[var(--text-3)]">
                        未绑定独立端口，可在右上角「参数配置」中为该群组分配代理端口。
                      </div>
                    ) : (
                      <div className="flex flex-col gap-1.5">
                        {g.listeners.map(li => {
                          const isMixed = li.type === 'mixed';
                          const httpUri = buildProxyUri(li, displayHost, 'http');
                          const socksUri = buildProxyUri(li, displayHost, 'socks5');
                          const singleUri = buildProxyUri(li, displayHost);
                          return (
                            <div
                              key={`${li.type}-${li.port}`}
                              className="px-2.5 py-1.5 border border-[var(--border)] bg-[var(--surface-2)] flex items-center justify-between gap-2 flex-wrap transition-colors hover:border-[var(--border-strong)]"
                            >
                              <div className="flex items-center gap-2 min-w-0">
                                <span
                                  className={`ef-mono text-[10.5px] font-extrabold px-1.5 py-0.5 shrink-0 ${
                                    isMixed
                                      ? 'bg-[var(--accent-ui)] text-[var(--accent-ui-ink)]'
                                      : li.type === 'socks'
                                        ? 'bg-[var(--accent-ui)] text-[var(--accent-ui-ink)]'
                                        : 'bg-[var(--ok)] text-[#111518]'
                                  }`}
                                >
                                  {isMixed ? 'HTTP / SOCKS5' : li.type === 'socks' ? 'SOCKS5' : li.type.toUpperCase()}
                                </span>
                                <span className="ef-mono text-[12px] font-bold text-[var(--text)] truncate">
                                  {isMixed ? buildHostPort(li, displayHost) : singleUri}
                                </span>
                              </div>
                              {isMixed ? (
                                <div className="flex items-center gap-1.5 shrink-0">
                                  <Button size="sm" onClick={() => void copyText(httpUri, 'HTTP')}>
                                    复制 HTTP
                                  </Button>
                                  <Button size="sm" onClick={() => void copyText(socksUri, 'SOCKS5')}>
                                    复制 SOCKS5
                                  </Button>
                                </div>
                              ) : (
                                <Button
                                  size="sm"
                                  onClick={() =>
                                    void copyText(singleUri, li.type === 'socks' ? 'SOCKS5' : li.type.toUpperCase())
                                  }
                                >
                                  复制地址
                                </Button>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  {/* Runtime Nodes Switcher */}
                  <div className="px-4 py-3 flex-1">
                    <div className="flex items-center justify-between gap-2 mb-2 flex-wrap">
                      <span className="ef-mono text-[11px] font-bold text-[var(--text-3)]">
                        NODES // 节点列表 ({processedNodes.length}
                        {processedNodes.length !== rawNodes.length ? ` / ${rawNodes.length}` : ''})
                      </span>
                      {switchingGroups[g.name] && (
                        <span className="ef-mono text-[11px] font-bold text-[var(--accent-ui)] ef-anim-pulse">
                          切换中...
                        </span>
                      )}
                    </div>
                    {processedNodes.length === 0 ? (
                      <div className="text-[12px] text-[var(--text-3)]">
                        {rawNodes.length === 0 ? '暂无可用运行态节点。' : '当前筛选条件下无匹配节点。'}
                      </div>
                    ) : (
                      <div
                        key={`nodes-${g.name}|${sortMode}|${onlyUsable ? 'usable' : 'all'}`}
                        className="ef-anim-fade transition-opacity duration-150 grid grid-cols-1 sm:grid-cols-2 gap-1.5"
                      >
                        {processedNodes.map(n => {
                          const isActive = n.name === g.now;
                          const switchingTo = switchingGroups[g.name] || '';
                          const isSwitching = Boolean(switchingTo);
                          const canSwitch =
                            g.type === 'select' &&
                            Boolean(overview?.mihomo_online) &&
                            !batchProgress &&
                            !testingGroups.has(g.name);
                          const delayVal = resolveDelay(n.name, n.delay);
                          return (
                            <button
                              key={n.name}
                              type="button"
                              disabled={!canSwitch || isSwitching}
                              onClick={() => canSwitch && !isSwitching && void handleSelectNode(g, n.name)}
                              className={`ef-pressable px-2.5 py-1.5 border text-left flex items-center justify-between gap-2 ${
                                isActive
                                  ? 'border-[var(--accent-ui)] bg-[var(--accent-dim)] text-[var(--text)]'
                                  : 'border-[var(--border)] bg-[var(--surface-2)] text-[var(--text-2)]'
                              } ${
                                canSwitch && !isSwitching
                                  ? 'cursor-pointer hover:border-[var(--accent-ui)]'
                                  : 'cursor-default'
                              }`}
                            >
                              <span className="truncate text-[12px] font-bold">
                                {isActive ? '▸ ' : ''}
                                {n.name}
                              </span>
                              <span
                                className={`ef-mono text-[10.5px] shrink-0 font-bold transition-colors duration-200 ${
                                  switchingTo === n.name
                                    ? 'text-[var(--accent-ui)] ef-anim-pulse'
                                    : delayVal == null
                                      ? 'text-[var(--text-3)]'
                                      : delayVal === 0
                                        ? 'text-[var(--danger)]'
                                        : delayVal < 150
                                          ? 'text-[var(--ok)]'
                                          : delayVal < 400
                                            ? 'text-[var(--warn)]'
                                            : 'text-[var(--danger)]'
                                }`}
                              >
                                {switchingTo === n.name
                                  ? '切换中'
                                  : delayVal == null
                                    ? '--'
                                    : delayVal === 0
                                      ? 'TIMEOUT'
                                      : `${delayVal} MS`}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </article>
            );
          };

          if (!isXl) {
            return <div className="flex flex-col gap-4">{prepared.map(renderCard)}</div>;
          }

          const leftCol: typeof prepared = [];
          const rightCol: typeof prepared = [];
          let leftH = 0;
          let rightH = 0;
          for (const item of prepared) {
            if (leftH <= rightH) {
              leftCol.push(item);
              leftH += item.estHeight;
            } else {
              rightCol.push(item);
              rightH += item.estHeight;
            }
          }

          return (
            <div className="grid grid-cols-2 gap-4 items-start">
              <div className="flex flex-col gap-4 min-w-0">{leftCol.map(renderCard)}</div>
              <div className="flex flex-col gap-4 min-w-0">{rightCol.map(renderCard)}</div>
            </div>
          );
        })()}
      </Panel>
    </section>
  );
}
