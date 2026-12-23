import { useEffect, useMemo, useState } from 'react';
import { proxyApi } from '../../api/client';
import type { CustomRuleItem, CustomRuleType, ListenerItem, OverviewResponse, ProxyGroupItem, ReloadResult } from '../../api/types';
import { Button, Dropdown, HeroBanner, KpiCard, OptionGroup, Panel, useDialog, useToast, type DropdownOption } from '../../components/endfield';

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

const RULE_TYPE_OPTIONS: DropdownOption[] = [
  { value: 'DOMAIN-SUFFIX', label: 'DOMAIN-SUFFIX', sub: '域名后缀匹配' },
  { value: 'DOMAIN', label: 'DOMAIN', sub: '完整域名精确匹配' },
  { value: 'DOMAIN-KEYWORD', label: 'DOMAIN-KEYWORD', sub: '域名关键词匹配' },
  { value: 'IP-CIDR', label: 'IP-CIDR', sub: '目标 IP 网段' },
  { value: 'SRC-IP-CIDR', label: 'SRC-IP-CIDR', sub: '来源设备 IP 网段' },
];

const NON_TESTABLE_NODES = new Set(['DIRECT', 'REJECT', 'REJECT-DROP', 'PASS', 'COMPATIBLE']);

function buildProxyUri(li: ListenerItem, host: string): string {
  const scheme = li.type === 'socks' ? 'socks5' : 'http';
  const u = li.users?.[0];
  const auth = u?.username ? `${encodeURIComponent(u.username)}:${encodeURIComponent(u.password || '')}@` : '';
  return `${scheme}://${auth}${host}:${li.port}`;
}

function fmtUptime(sec: number): string {
  if (!sec || sec <= 0) return '0s';
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m`;
  return `${sec}s`;
}

function reloadNotice(reload: ReloadResult | undefined, fallback: string): string {
  if (!reload) return fallback;
  if (reload.reloaded) return fallback;
  if (reload.reason === 'auto_reload_disabled') return `${fallback}（自动热重载已关闭，请手动重载）`;
  if (reload.reason === 'mihomo_offline') return `${fallback}（内核离线，待内核恢复后生效）`;
  if (reload.error) return `${fallback}，但热重载失败：${reload.error}`;
  return fallback;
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
  const [batchProgress, setBatchProgress] = useState<string | null>(null);
  const [localDelays, setLocalDelays] = useState<Record<string, number>>({});
  const [reloading, setReloading] = useState(false);

  // X3: node sorting, usable-only filter, per-group search
  const [sortByDelay, setSortByDelay] = useState(false);
  const [onlyUsable, setOnlyUsable] = useState(false);
  const [groupSearches, setGroupSearches] = useState<Record<string, string>>({});

  // X2: custom rules composer
  const [ruleType, setRuleType] = useState<CustomRuleType>('DOMAIN-SUFFIX');
  const [ruleValue, setRuleValue] = useState('');
  const [ruleTarget, setRuleTarget] = useState('DIRECT');
  const [ruleNoResolve, setRuleNoResolve] = useState(true);
  const [savingRules, setSavingRules] = useState(false);

  const groups = overview?.groups || [];
  const listeners = overview?.listeners || [];
  const nodes = overview?.nodes || [];
  const customRules = overview?.custom_rules || [];
  const proc = overview?.process;
  const displayHost =
    overview?.ui_settings?.display_host || (typeof window !== 'undefined' ? window.location.hostname : '127.0.0.1');

  const ruleTargetOptions = useMemo<DropdownOption[]>(() => {
    const opts: DropdownOption[] = [
      { value: 'DIRECT', label: 'DIRECT', sub: '直连' },
      { value: 'REJECT', label: 'REJECT', sub: '拦截拒绝' },
      ...groups.map(g => ({ value: g.name, label: g.name, sub: `策略组 · ${STRATEGY_LABELS[g.type] || g.type}` })),
    ];
    return opts;
  }, [groups]);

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
    setTestingGroup(g.name);
    try {
      await runGroupDelayTest(g);
      await onRefresh();
      toast(`策略组「${g.name}」延迟测试完成`);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setTestingGroup(null);
    }
  };

  const handleTestAllGroups = async () => {
    if (groups.length === 0 || batchProgress) return;
    let okCount = 0;
    let failCount = 0;
    try {
      for (let i = 0; i < groups.length; i += 1) {
        const g = groups[i];
        setBatchProgress(`测速 ${i + 1}/${groups.length}`);
        setTestingGroup(g.name);
        try {
          await runGroupDelayTest(g);
          okCount += 1;
        } catch {
          failCount += 1;
        }
      }
      await onRefresh();
      toast(
        failCount > 0
          ? `全部策略组测速完成：成功 ${okCount}，失败 ${failCount}`
          : `全部 ${okCount} 个策略组测速完成`,
      );
    } finally {
      setTestingGroup(null);
      setBatchProgress(null);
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
      const res = await proxyApi.deleteGroup(g.name, true);
      toast(reloadNotice(res.reload, `已删除策略组「${g.name}」`));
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

  const handleAddRule = async () => {
    const val = ruleValue.trim();
    if (!val) {
      toast('请输入域名、关键词或 IP 网段');
      return;
    }
    setSavingRules(true);
    try {
      const res = await proxyApi.addRule({
        type: ruleType,
        value: val,
        target: ruleTarget,
        no_resolve: (ruleType === 'IP-CIDR' || ruleType === 'SRC-IP-CIDR') && ruleNoResolve,
        prepend: true,
      });
      setRuleValue('');
      toast(reloadNotice(res.reload, `已添加规则 ${ruleType},${val},${ruleTarget}`));
      await onRefresh();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setSavingRules(false);
    }
  };

  const handleMoveRule = async (idx: number, delta: -1 | 1) => {
    const targetIdx = idx + delta;
    if (targetIdx < 0 || targetIdx >= customRules.length) return;
    const next = [...customRules];
    const [moved] = next.splice(idx, 1);
    next.splice(targetIdx, 0, moved);
    setSavingRules(true);
    try {
      const res = await proxyApi.saveRules(next);
      toast(reloadNotice(res.reload, '规则优先级已更新'));
      await onRefresh();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setSavingRules(false);
    }
  };

  const handleDeleteRule = async (idx: number, item: CustomRuleItem) => {
    setSavingRules(true);
    try {
      const res = await proxyApi.deleteRule(idx);
      toast(reloadNotice(res.reload, `已删除规则 ${item.raw}`));
      await onRefresh();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setSavingRules(false);
    }
  };

  const restarts = proc?.restarts ?? 0;

  return (
    <section className="ef-anim-page w-full flex flex-col gap-5">
      <HeroBanner
        kicker="SECTOR 01 // MULTI-PORT ROUTING MATRIX"
        title="GROUPS // 策略组与代理端口"
        desc="从订阅节点中精确勾选或按规则编排策略组，管理自定义分流规则，并为每个群组绑定独立的 SOCKS5 与 HTTP 代理入口。"
        actions={
          <>
            <Button variant="accent" onClick={onCreateGroup}>
              + 新建策略组
            </Button>
            {groups.length > 0 && (
              <Button
                variant="outline"
                onClick={() => void handleTestAllGroups()}
                disabled={Boolean(batchProgress) || !overview?.mihomo_online}
              >
                {batchProgress || '▶ 全部测速'}
              </Button>
            )}
            <Button variant="outline" onClick={() => void handleReloadCore()} disabled={reloading}>
              {reloading ? '重载中...' : '↻ 热重载内核'}
            </Button>
            <Button variant="outline" onClick={() => void onRefresh()}>
              ↻ 刷新状态
            </Button>
          </>
        }
      />

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 md:gap-3.5">
        <KpiCard
          label="GROUPS // 策略组"
          value={String(groups.length).padStart(2, '0')}
          sub={`已编排 ${customRules.length} 条自定义分流规则。`}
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
          accentGreen={Boolean(overview?.mihomo_online) && restarts === 0}
          valueStyle={
            !overview?.mihomo_online
              ? { fontSize: '20px', color: 'var(--danger)' }
              : restarts > 0
                ? { fontSize: '20px', color: 'var(--warn)' }
                : { fontSize: '20px' }
          }
          sub={
            overview?.mihomo_online
              ? `UP ${fmtUptime(proc?.uptime_sec ?? 0)}${restarts > 0 ? ` · 重启 ${restarts} 次` : ''} · ${(overview.mihomo_version || 'MIHOMO').toUpperCase()}`
              : '等待内核就绪。'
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
              <OptionGroup
                value={sortByDelay ? 'delay' : 'default'}
                onChange={v => setSortByDelay(v === 'delay')}
                options={[
                  { value: 'default', label: '默认顺序' },
                  { value: 'delay', label: '延迟升序' },
                ]}
              />
              <Button
                size="sm"
                variant={onlyUsable ? 'accent' : 'outline'}
                onClick={() => setOnlyUsable(v => !v)}
              >
                {onlyUsable ? '✓ 仅看可用节点' : '仅看可用节点'}
              </Button>
            </div>
            <span className="ef-mono text-[11px] text-[var(--text-3)]">
              {onlyUsable ? '已隐藏超时与未测速节点（始终保留当前选中节点）' : '点击节点即可在手动策略组内实时切换'}
            </span>
          </div>
        )}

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
              const rawNodes = g.runtime_nodes || [];
              const q = (groupSearches[g.name] || '').trim().toLowerCase();

              const processedNodes = rawNodes
                .filter(n => {
                  if (q && !n.name.toLowerCase().includes(q)) return false;
                  if (!onlyUsable) return true;
                  if (n.name === g.now || NON_TESTABLE_NODES.has(n.name)) return true;
                  const d = resolveDelay(n.name, n.delay);
                  return d != null && d > 0;
                })
                .slice();

              if (sortByDelay) {
                processedNodes.sort((a, b) => {
                  const da = resolveDelay(a.name, a.delay);
                  const db = resolveDelay(b.name, b.delay);
                  const va = da != null && da > 0 ? da : da === 0 ? 999999 : 888888;
                  const vb = db != null && db > 0 ? db : db === 0 ? 999999 : 888888;
                  return va - vb;
                });
              }

              const activeNode = rawNodes.find(n => n.name === g.now);
              const activeDelay = g.now ? resolveDelay(g.now, activeNode?.delay ?? null) : null;
              const visibleNodes = isExpanded || q ? processedNodes : processedNodes.slice(0, 6);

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
                        disabled={testingGroup === g.name || Boolean(batchProgress) || !overview?.mihomo_online}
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
                    <div className="flex items-center justify-between gap-2 mb-2 flex-wrap">
                      <span className="ef-mono text-[11px] font-bold text-[var(--text-3)]">
                        NODES // 节点列表 ({processedNodes.length}
                        {processedNodes.length !== rawNodes.length ? ` / ${rawNodes.length}` : ''})
                      </span>
                      <div className="flex items-center gap-2">
                        {rawNodes.length > 4 && (
                          <div className="flex items-center bg-[var(--surface-2)] border border-[var(--border)] focus-within:border-[var(--accent-ui)]">
                            <input
                              type="text"
                              value={groupSearches[g.name] || ''}
                              onChange={e =>
                                setGroupSearches(prev => ({ ...prev, [g.name]: e.target.value }))
                              }
                              placeholder="组内搜索..."
                              className="w-[110px] sm:w-[140px] px-2 py-0.5 text-[11.5px] bg-transparent border-0 outline-none text-[var(--text)]"
                            />
                            {groupSearches[g.name] && (
                              <button
                                type="button"
                                onClick={() => setGroupSearches(prev => ({ ...prev, [g.name]: '' }))}
                                className="px-1.5 text-[10.5px] text-[var(--text-3)] bg-transparent border-0 cursor-pointer"
                              >
                                ✕
                              </button>
                            )}
                          </div>
                        )}
                        {!q && processedNodes.length > 6 && (
                          <button
                            type="button"
                            onClick={() => setExpandedGroup(isExpanded ? null : g.name)}
                            className="ef-pressable ef-mono text-[11px] font-bold text-[var(--text-2)] bg-transparent border-0 cursor-pointer hover:text-[var(--text)]"
                          >
                            {isExpanded ? '收起 ▲' : `展开全部 ${processedNodes.length} ▼`}
                          </button>
                        )}
                      </div>
                    </div>
                    {visibleNodes.length === 0 ? (
                      <div className="text-[12px] text-[var(--text-3)]">
                        {rawNodes.length === 0 ? '暂无可用运行态节点。' : '当前筛选条件下无匹配节点。'}
                      </div>
                    ) : (
                      <div className="ef-anim-fade grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                        {visibleNodes.map(n => {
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

      {/* X2: Custom Routing Rules Panel */}
      <Panel
        idx="02"
        title="CUSTOM RULES // 自定义分流规则"
        tag={`${customRules.length} RULES`}
        tagTone={customRules.length > 0 ? 'ok' : ''}
      >
        <div className="flex flex-col gap-3">
          <div className="text-[12px] text-[var(--text-3)]">
            自定义规则位于 <span className="ef-mono text-[var(--text-2)]">GEOIP,LAN</span> 之后、
            <span className="ef-mono text-[var(--text-2)]">GEOIP,CN / MATCH</span> 之前，按自上而下顺序匹配。
          </div>

          <div className="grid grid-cols-1 md:grid-cols-[190px_1fr_190px_auto] gap-2 items-center p-3 border border-[var(--border)] bg-[var(--surface-2)]">
            <Dropdown
              options={RULE_TYPE_OPTIONS}
              value={ruleType}
              onChange={v => setRuleType(v as CustomRuleType)}
            />
            <input
              type="text"
              value={ruleValue}
              onChange={e => setRuleValue(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter') void handleAddRule();
              }}
              placeholder={
                ruleType.includes('IP-CIDR') ? '例如 10.0.0.0/8 或 1.1.1.1/32' : '例如 openai.com 或 github'
              }
              className="w-full px-3 py-2 bg-[var(--surface)] border border-[var(--border)] focus:border-[var(--accent-ui)] text-[13px] ef-mono text-[var(--text)] outline-none"
            />
            <Dropdown options={ruleTargetOptions} value={ruleTarget} onChange={setRuleTarget} />
            <div className="flex items-center gap-2 justify-end">
              {(ruleType === 'IP-CIDR' || ruleType === 'SRC-IP-CIDR') && (
                <label className="flex items-center gap-1.5 text-[11.5px] ef-mono text-[var(--text-2)] cursor-pointer select-none whitespace-nowrap">
                  <input
                    type="checkbox"
                    checked={ruleNoResolve}
                    onChange={e => setRuleNoResolve(e.target.checked)}
                  />
                  no-resolve
                </label>
              )}
              <Button variant="accent" onClick={() => void handleAddRule()} disabled={savingRules}>
                + 添加规则
              </Button>
            </div>
          </div>

          {customRules.length === 0 ? (
            <div className="py-6 text-center text-[12.5px] text-[var(--text-3)]">
              暂无自定义分流规则。可直接在此添加，或在「连接流量」页面一键将活跃连接加入规则。
            </div>
          ) : (
            <div className="border border-[var(--border)] divide-y divide-[var(--border)]">
              {customRules.map((r, idx) => (
                <div
                  key={`${r.raw}-${idx}`}
                  className="px-3 py-2 bg-[var(--surface)] flex items-center justify-between gap-2 flex-wrap hover:bg-[var(--surface-2)]/60"
                >
                  <div className="flex items-center gap-2 min-w-0 flex-1 flex-wrap">
                    <span className="ef-mono text-[10.5px] font-bold text-[var(--text-3)] w-6">
                      #{idx + 1}
                    </span>
                    <span className="ef-tag accent">{r.type}</span>
                    <span className="ef-mono text-[12.5px] font-bold text-[var(--text)] break-all">
                      {r.editable ? r.value : r.raw}
                    </span>
                    {r.editable && (
                      <>
                        <span className="ef-mono text-[11px] text-[var(--text-3)]">→</span>
                        <span
                          className={`ef-tag ${
                            r.target === 'DIRECT' ? 'ok' : r.target === 'REJECT' ? 'danger' : ''
                          }`}
                        >
                          {r.target}
                        </span>
                        {r.no_resolve && <span className="ef-tag">no-resolve</span>}
                      </>
                    )}
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    <Button
                      size="sm"
                      disabled={savingRules || idx === 0}
                      onClick={() => void handleMoveRule(idx, -1)}
                    >
                      ↑
                    </Button>
                    <Button
                      size="sm"
                      disabled={savingRules || idx === customRules.length - 1}
                      onClick={() => void handleMoveRule(idx, 1)}
                    >
                      ↓
                    </Button>
                    <Button
                      size="sm"
                      variant="danger"
                      disabled={savingRules}
                      onClick={() => void handleDeleteRule(idx, r)}
                    >
                      删除
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </Panel>
    </section>
  );
}
