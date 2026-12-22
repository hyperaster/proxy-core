import { useEffect, useMemo, useState } from 'react';
import { proxyApi } from '../../api/client';
import type { ListenerItem, OverviewResponse, ProxyGroupItem } from '../../api/types';
import { Button, HeroBanner, KpiCard, Panel, useDialog, useToast } from '../../components/endfield';

interface GroupsPageProps {
  overview: OverviewResponse | null;
  loading: boolean;
  onRefresh: () => Promise<void>;
  onCreateGroup: () => void;
  onEditGroup: (g: ProxyGroupItem) => void;
}

const STRATEGY_LABELS: Record<string, string> = {
  select: '手动选择',
  'url-test': '自动测速',
  fallback: '故障转移',
  'load-balance': '负载均衡',
};

const NON_TESTABLE_NODES = new Set(['DIRECT', 'REJECT', 'REJECT-DROP', 'PASS', 'COMPATIBLE']);

function buildProxyUri(li: ListenerItem, host: string): string {
  const scheme = li.type === 'socks' ? 'socks5' : 'http';
  const u = li.users?.[0];
  const auth = u?.username ? `${encodeURIComponent(u.username)}:${encodeURIComponent(u.password || '')}@` : '';
  return `${scheme}://${auth}${host}:${li.port}`;
}

export function GroupsPage({
  overview,
  loading,
  onRefresh,
  onCreateGroup,
  onEditGroup,
}: GroupsPageProps) {
  const { toast } = useToast();
  const { confirm } = useDialog();

  const [expandedGroup, setExpandedGroup] = useState<string | null>(null);
  const [testingGroup, setTestingGroup] = useState<string | null>(null);
  const [localDelays, setLocalDelays] = useState<Record<string, number>>({});
  const [reloading, setReloading] = useState(false);

  const groups = overview?.groups || [];
  const listeners = overview?.listeners || [];
  const nodes = overview?.nodes || [];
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
    try {
      await proxyApi.selectGroupNode(g.name, nodeName);
      toast(`策略组「${g.name}」已切换至 ${nodeName}`);
      await onRefresh();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    }
  };

  const handleTestDelay = async (g: ProxyGroupItem) => {
    setTestingGroup(g.name);
    try {
      const res = await proxyApi.testGroupDelay(g.name);
      const returned = res?.delays && typeof res.delays === 'object' ? res.delays : {};
      // Mark tested group nodes: returned nodes get their ms delay, missing ones timed out (0)
      // Skip built-in targets (DIRECT/REJECT/etc.) which do not return delay values
      const patch: Record<string, number> = {};
      for (const n of g.runtime_nodes || []) {
        if (NON_TESTABLE_NODES.has(n.name)) continue;
        patch[n.name] = typeof returned[n.name] === 'number' ? returned[n.name] : 0;
      }
      for (const [k, v] of Object.entries(returned)) {
        if (typeof v === 'number' && !NON_TESTABLE_NODES.has(k)) patch[k] = v;
      }
      setLocalDelays(prev => ({ ...prev, ...patch }));
      await onRefresh();
      toast(`策略组「${g.name}」延迟测试完成`);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setTestingGroup(null);
    }
  };

  const handleDeleteGroup = async (g: ProxyGroupItem) => {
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
      await proxyApi.deleteGroup(g.name, true);
      toast(`已删除策略组「${g.name}」`);
      await onRefresh();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    }
  };

  const handleReloadCore = async () => {
    setReloading(true);
    try {
      await proxyApi.reloadCore();
      await onRefresh();
      toast('CORE RELOADED // 配置热重载完成');
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setReloading(false);
    }
  };

  return (
    <section className="ef-anim-page w-full">
      <HeroBanner
        kicker="SECTOR 01 // MULTI-PORT ROUTING MATRIX"
        title="GROUPS // 策略组与代理端口"
        desc="从订阅节点中精确勾选或按规则编排策略组，并为每个群组绑定独立的 SOCKS5 与 HTTP 代理入口。"
        actions={
          <>
            <Button variant="accent" onClick={onCreateGroup}>
              + 新建策略组
            </Button>
            <Button variant="outline" onClick={() => void handleReloadCore()} disabled={reloading}>
              {reloading ? '重载中...' : '↻ 热重载内核'}
            </Button>
            <Button variant="outline" onClick={() => void onRefresh()}>
              ↻ 刷新状态
            </Button>
          </>
        }
      />

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 md:gap-3.5 mb-5">
        <KpiCard
          label="GROUPS // 策略组"
          value={String(groups.length).padStart(2, '0')}
          sub="已编排调度群组。"
        />
        <KpiCard
          label="LISTENERS // 代理端口"
          value={String(listeners.length).padStart(2, '0')}
          accentGreen
          sub="SOCKS5 / HTTP / MIXED 入口。"
        />
        <KpiCard
          label="NODES // 节点池"
          value={String(nodes.length).padStart(2, '0')}
          sub={`来自 ${overview?.providers?.length ?? 0} 个订阅源。`}
        />
        <KpiCard
          label="CORE // 内核状态"
          value={overview?.mihomo_online ? 'ONLINE' : 'OFFLINE'}
          accentGreen={Boolean(overview?.mihomo_online)}
          valueStyle={
            overview?.mihomo_online
              ? { fontSize: '20px' }
              : { fontSize: '20px', color: 'var(--warn)' }
          }
          sub={overview?.mihomo_version ? `MIHOMO ${overview.mihomo_version.toUpperCase()}` : '等待内核就绪。'}
        />
      </div>

      <Panel
        idx="01"
        title="ROUTING GROUPS // 策略组与绑定入口"
        tag={`${groups.length} GROUPS`}
        tagTone={groups.length > 0 ? 'ok' : ''}
      >
        {loading && groups.length === 0 ? (
          <div className="py-12 text-center ef-mono text-[12px] text-[var(--text-3)]">LOADING GROUPS...</div>
        ) : groups.length === 0 ? (
          <div className="py-12 flex flex-col items-center gap-3 text-center">
            <div className="text-[14px] font-bold text-[var(--text)]">尚未创建任何策略组</div>
            <div className="text-[12.5px] text-[var(--text-3)]">
              新建策略组后，可勾选订阅中的指定节点并直接分配 SOCKS5 与 HTTP 监听端口。
            </div>
            <Button variant="accent" onClick={onCreateGroup}>
              + 创建第一个策略组
            </Button>
          </div>
        ) : (
          <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
            {groups.map((g, idx) => {
              const isExpanded = expandedGroup === g.name;
              const nodeList = g.runtime_nodes || [];
              const activeNode = nodeList.find(n => n.name === g.now);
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
                          {nodeList.length || g.selected_nodes.length} 节点
                        </span>
                      </div>
                      <div className="mt-1 ef-mono text-[11px] text-[var(--text-3)] flex items-center gap-2 flex-wrap">
                        <span>GRP-{String(idx + 1).padStart(2, '0')} // ACTIVE</span>
                        <span className="font-bold text-[var(--text)] truncate max-w-[240px]">
                          {g.now || '未激活'}
                        </span>
                        {activeDelay != null && activeDelay > 0 && (
                          <span
                            className={`font-bold ${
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
                        disabled={testingGroup === g.name || !overview?.mihomo_online}
                      >
                        {testingGroup === g.name ? '测速中...' : '▶ 测速'}
                      </Button>
                      <Button size="sm" variant="danger" onClick={() => void handleDeleteGroup(g)}>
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
                        未绑定独立端口，可在右上角「参数配置」中为该群组分配 SOCKS5 或 HTTP 端口。
                      </div>
                    ) : (
                      <div className="flex flex-col gap-1.5">
                        {g.listeners.map(li => {
                          const uri = buildProxyUri(li, displayHost);
                          return (
                            <div
                              key={`${li.type}-${li.port}`}
                              className="px-2.5 py-1.5 border border-[var(--border)] bg-[var(--surface-2)] flex items-center justify-between gap-2 flex-wrap transition-colors hover:border-[var(--border-strong)]"
                            >
                              <div className="flex items-center gap-2 min-w-0">
                                <span
                                  className={`ef-mono text-[10.5px] font-extrabold px-1.5 py-0.5 ${
                                    li.type === 'socks'
                                      ? 'bg-[var(--accent-ui)] text-[var(--accent-ui-ink)]'
                                      : 'bg-[var(--ok)] text-[#111518]'
                                  }`}
                                >
                                  {li.type === 'socks' ? 'SOCKS5' : li.type.toUpperCase()}
                                </span>
                                <span className="ef-mono text-[12px] font-bold text-[var(--text)] truncate">
                                  {uri}
                                </span>
                              </div>
                              <Button
                                size="sm"
                                onClick={() =>
                                  void copyText(uri, li.type === 'socks' ? 'SOCKS5' : li.type.toUpperCase())
                                }
                              >
                                复制地址
                              </Button>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  {/* Runtime Nodes Switcher */}
                  <div className="px-4 py-3 flex-1">
                    <div className="flex items-center justify-between gap-2 mb-2">
                      <span className="ef-mono text-[11px] font-bold text-[var(--text-3)]">
                        NODES // 节点列表 ({nodeList.length})
                      </span>
                      {nodeList.length > 6 && (
                        <button
                          type="button"
                          onClick={() => setExpandedGroup(isExpanded ? null : g.name)}
                          className="ef-pressable ef-mono text-[11px] font-bold text-[var(--text-2)] bg-transparent border-0 cursor-pointer hover:text-[var(--text)]"
                        >
                          {isExpanded ? '收起节点 ▲' : `展开全部 ${nodeList.length} 个 ▼`}
                        </button>
                      )}
                    </div>
                    {nodeList.length === 0 ? (
                      <div className="text-[12px] text-[var(--text-3)]">暂无可用运行态节点。</div>
                    ) : (
                      <div className="ef-anim-fade grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                        {(isExpanded ? nodeList : nodeList.slice(0, 6)).map(n => {
                          const isActive = n.name === g.now;
                          const canSwitch = g.type === 'select' && overview?.mihomo_online;
                          const delayVal = resolveDelay(n.name, n.delay);
                          return (
                            <button
                              key={n.name}
                              type="button"
                              disabled={!canSwitch}
                              onClick={() => canSwitch && void handleSelectNode(g, n.name)}
                              className={`ef-pressable px-2.5 py-1.5 border text-left flex items-center justify-between gap-2 ${
                                isActive
                                  ? 'border-[var(--accent-ui)] bg-[var(--accent-dim)] text-[var(--text)]'
                                  : 'border-[var(--border)] bg-[var(--surface-2)] text-[var(--text-2)]'
                              } ${canSwitch ? 'cursor-pointer hover:border-[var(--accent-ui)]' : 'cursor-default'}`}
                            >
                              <span className="truncate text-[12px] font-bold">
                                {isActive ? '▸ ' : ''}
                                {n.name}
                              </span>
                              <span
                                className={`ef-mono text-[10.5px] shrink-0 font-bold ${
                                  delayVal == null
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
                                {delayVal == null ? '--' : delayVal === 0 ? 'TIMEOUT' : `${delayVal} MS`}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </Panel>
    </section>
  );
}
