import { useState } from 'react';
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
  const [reloading, setReloading] = useState(false);

  const groups = overview?.groups || [];
  const listeners = overview?.listeners || [];
  const nodes = overview?.nodes || [];
  const displayHost =
    overview?.ui_settings?.display_host || (typeof window !== 'undefined' ? window.location.hostname : '127.0.0.1');

  const copyText = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast(`已复制 ${label}：${text}`);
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
      await proxyApi.testGroupDelay(g.name);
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
          : '将从 config.yaml 中移除该策略组并触发热重载，确认继续？',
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
    <div className="flex flex-col gap-5">
      <HeroBanner
        kicker="PROXY HUB // MULTI-PORT ROUTING MATRIX"
        title="GROUPS // 策略组与代理端口"
        desc="从订阅节点中精确勾选或按规则编排策略组，并为每个群组绑定独立的 SOCKS5 与 HTTP 代理入口。"
        actions={
          <div className="flex items-center gap-2 flex-wrap">
            <Button variant="accent" onClick={onCreateGroup}>
              + 新建策略组
            </Button>
            <Button onClick={() => void handleReloadCore()} disabled={reloading}>
              {reloading ? '重载中...' : '热重载内核'}
            </Button>
            <Button onClick={() => void onRefresh()}>刷新状态</Button>
          </div>
        }
      />

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <KpiCard label="GROUPS // 策略组" value={groups.length} sub="已编排调度群组" accentGreen={false} />
        <KpiCard label="LISTENERS // 代理端口" value={listeners.length} sub="SOCKS5 / HTTP / MIXED" accentGreen={true} />
        <KpiCard label="NODES // 节点池" value={nodes.length} sub={`来自 ${overview?.providers?.length ?? 0} 个订阅`} accentGreen={false} />
        <KpiCard
          label="CORE // 内核状态"
          value={overview?.mihomo_online ? 'ONLINE' : 'OFFLINE'}
          sub={overview?.mihomo_version ? `MIHOMO ${overview.mihomo_version}` : '等待内核就绪'}
          accentGreen={true}
        />
      </div>

      <Panel
        idx="01"
        title="ROUTING GROUPS // 策略组与绑定入口"
        tag={`${groups.length} GROUPS`}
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
            {groups.map(g => {
              const isExpanded = expandedGroup === g.name;
              const nodeList = g.runtime_nodes || [];
              const activeDelay = nodeList.find(n => n.name === g.now)?.delay;
              return (
                <div
                  key={g.name}
                  className="border border-[var(--border-strong)] bg-[var(--surface-2)] flex flex-col justify-between"
                >
                  {/* Group Header */}
                  <div className="px-4 py-3 border-b border-[var(--border)] flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-[15px] font-extrabold text-[var(--text)] truncate">{g.name}</span>
                        <span className="ef-mono text-[10.5px] font-bold px-1.5 py-0.5 bg-[var(--surface)] border border-[var(--border-strong)] text-[var(--text-2)]">
                          {STRATEGY_LABELS[g.type] || g.type.toUpperCase()}
                        </span>
                        <span className="ef-mono text-[10.5px] font-bold px-1.5 py-0.5 bg-[var(--surface)] border border-[var(--border)] text-[var(--text-3)]">
                          {g.selection_mode === 'manual' ? '精确勾选' : '正则筛选'} · {nodeList.length || g.selected_nodes.length} 节点
                        </span>
                      </div>
                      <div className="mt-1.5 flex items-center gap-2 text-[12px] text-[var(--text-2)] flex-wrap">
                        <span className="ef-mono text-[11px] text-[var(--text-3)]">ACTIVE:</span>
                        <span className="font-bold text-[var(--text)] truncate max-w-[260px]">
                          {g.now || '未激活'}
                        </span>
                        {activeDelay != null && activeDelay > 0 && (
                          <span
                            className={`ef-mono text-[11px] font-bold ${
                              activeDelay < 150
                                ? 'text-[var(--ok)]'
                                : activeDelay < 400
                                  ? 'text-[var(--warn)]'
                                  : 'text-[var(--err)]'
                            }`}
                          >
                            {activeDelay}ms
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      <Button
                        size="sm"
                        onClick={() => void handleTestDelay(g)}
                        disabled={testingGroup === g.name || !overview?.mihomo_online}
                      >
                        {testingGroup === g.name ? '测速中' : '测速'}
                      </Button>
                      <Button size="sm" variant="accent" onClick={() => onEditGroup(g)}>
                        编排 / 端口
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
                      <button
                        type="button"
                        onClick={() => onEditGroup(g)}
                        className="ef-mono text-[11px] font-bold text-[var(--accent-text)] bg-transparent border-0 cursor-pointer hover:underline"
                      >
                        + 配置端口
                      </button>
                    </div>
                    {g.listeners.length === 0 ? (
                      <div className="text-[12px] text-[var(--text-3)]">
                        未绑定独立端口，点击右侧「编排 / 端口」可为该群组分配 SOCKS5 或 HTTP 端口。
                      </div>
                    ) : (
                      <div className="flex flex-col gap-1.5">
                        {g.listeners.map(li => {
                          const uri = buildProxyUri(li, displayHost);
                          return (
                            <div
                              key={`${li.type}-${li.port}`}
                              className="px-2.5 py-1.5 border border-[var(--border)] bg-[var(--surface-2)] flex items-center justify-between gap-2 flex-wrap"
                            >
                              <div className="flex items-center gap-2 min-w-0">
                                <span
                                  className={`ef-mono text-[10.5px] font-extrabold px-1.5 py-0.5 ${
                                    li.type === 'socks'
                                      ? 'bg-[var(--accent-ui)] text-[var(--accent-ui-fg)]'
                                      : 'bg-[var(--ok)] text-[#111518]'
                                  }`}
                                >
                                  {li.type === 'socks' ? 'SOCKS5' : li.type.toUpperCase()}
                                </span>
                                <span className="ef-mono text-[12px] font-bold text-[var(--text)] truncate">
                                  {uri}
                                </span>
                              </div>
                              <Button size="sm" onClick={() => void copyText(uri, li.type.toUpperCase())}>
                                复制地址
                              </Button>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  {/* Runtime Nodes Switcher */}
                  <div className="px-4 py-2.5">
                    <div className="flex items-center justify-between gap-2 mb-2">
                      <span className="ef-mono text-[11px] font-bold text-[var(--text-3)]">
                        NODES // 节点列表 ({nodeList.length})
                      </span>
                      {nodeList.length > 6 && (
                        <button
                          type="button"
                          onClick={() => setExpandedGroup(isExpanded ? null : g.name)}
                          className="ef-mono text-[11px] font-bold text-[var(--text-2)] bg-transparent border-0 cursor-pointer hover:text-[var(--text)]"
                        >
                          {isExpanded ? '收起节点 ▲' : `展开全部 ${nodeList.length} 个 ▼`}
                        </button>
                      )}
                    </div>
                    {nodeList.length === 0 ? (
                      <div className="text-[12px] text-[var(--text-3)]">暂无可用运行态节点。</div>
                    ) : (
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                        {(isExpanded ? nodeList : nodeList.slice(0, 6)).map(n => {
                          const isActive = n.name === g.now;
                          const canSwitch = g.type === 'select' && overview?.mihomo_online;
                          return (
                            <button
                              key={n.name}
                              type="button"
                              disabled={!canSwitch}
                              onClick={() => canSwitch && void handleSelectNode(g, n.name)}
                              className={`px-2.5 py-1.5 border text-left flex items-center justify-between gap-2 transition-colors ${
                                isActive
                                  ? 'border-[var(--accent-ui)] bg-[var(--accent-ui)]/15 text-[var(--text)]'
                                  : 'border-[var(--border)] bg-[var(--surface)] text-[var(--text-2)]'
                              } ${canSwitch ? 'cursor-pointer hover:border-[var(--border-strong)]' : 'cursor-default'}`}
                            >
                              <span className="truncate text-[12px] font-bold">
                                {isActive ? '▸ ' : ''}
                                {n.name}
                              </span>
                              <span
                                className={`ef-mono text-[10.5px] shrink-0 font-bold ${
                                  n.delay == null
                                    ? 'text-[var(--text-3)]'
                                    : n.delay === 0
                                      ? 'text-[var(--err)]'
                                      : n.delay < 150
                                        ? 'text-[var(--ok)]'
                                        : n.delay < 400
                                          ? 'text-[var(--warn)]'
                                          : 'text-[var(--err)]'
                                }`}
                              >
                                {n.delay == null ? '--' : n.delay === 0 ? 'TIMEOUT' : `${n.delay}ms`}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </Panel>
    </div>
  );
}
