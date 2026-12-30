import { useEffect, useMemo, useRef, useState } from 'react';
import { proxyApi } from '../../api/client';
import type { NodeItem, ProviderItem, ReloadResult } from '../../api/types';
import { Button, Field, HeroBanner, KpiCard, Modal, OptionGroup, Panel, SearchBar, Switch, useDialog, useToast } from '../../components/endfield';

interface ProvidersPageProps {
  providers: ProviderItem[];
  nodes: NodeItem[];
  mihomoOnline: boolean;
  loading?: boolean;
  loadError?: string;
  expiryAlertDays?: number;
  trafficAlertPct?: number;
  onRefresh: () => Promise<void>;
  onCreateGroupFromNodes: (nodeNames: string[]) => void;
}

const REGION_PRESETS: Array<{ id: string; label: string; re: RegExp }> = [
  { id: 'HK', label: '香港', re: /香港|港|\bHK\b|Hong\s*Kong|\u{1F1ED}\u{1F1F0}/iu },
  { id: 'TW', label: '台湾', re: /台湾|台灣|台|\bTW\b|Taiwan|\u{1F1F9}\u{1F1FC}/iu },
  { id: 'JP', label: '日本', re: /日本|日|\bJP\b|Japan|Tokyo|Osaka|\u{1F1EF}\u{1F1F5}/iu },
  { id: 'SG', label: '新加坡', re: /新加坡|狮城|坡|\bSG\b|Singapore|\u{1F1F8}\u{1F1EC}/iu },
  { id: 'US', label: '美国', re: /美国|美國|美|\bUS\b|United\s*States|America|\u{1F1FA}\u{1F1F8}/iu },
  { id: 'EU', label: '欧洲', re: /欧洲|英国|德国|法国|荷兰|瑞士|\bUK\b|\bGB\b|\bDE\b|\bFR\b|\bNL\b|Europe|\u{1F1EC}\u{1F1E7}|\u{1F1E9}\u{1F1EA}|\u{1F1EB}\u{1F1F7}|\u{1F1F3}\u{1F1F1}/iu },
];

function fmtBytes(n?: number): string {
  if (!n || n <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let idx = 0;
  let val = n;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val.toFixed(idx === 0 ? 0 : 2)} ${units[idx]}`;
}

function fmtExpire(
  expireSec?: number,
  warnDays = 7,
): { label: string; tone: 'ok' | 'warn' | 'danger' } | null {
  if (!expireSec || expireSec <= 0) return null;
  const d = new Date(expireSec * 1000);
  const dateStr = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const days = Math.ceil((expireSec * 1000 - Date.now()) / 86400000);
  if (days <= 0) return { label: `已过期 (${dateStr})`, tone: 'danger' };
  if (days <= Math.max(1, warnDays)) return { label: `剩余 ${days} 天 (${dateStr})`, tone: 'warn' };
  return { label: `剩余 ${days} 天 (${dateStr})`, tone: 'ok' };
}

function reloadNotice(reload: ReloadResult | undefined, fallback: string): string {
  if (!reload || reload.reloaded) return fallback;
  if (reload.reason === 'auto_reload_disabled') return `${fallback}（自动热重载已关闭）`;
  if (reload.reason === 'mihomo_offline') return `${fallback}（内核离线，待内核恢复后生效）`;
  if (reload.error) return `${fallback}，但热重载失败：${reload.error}`;
  return fallback;
}

function isHttpUrl(value: string): boolean {
  try {
    const u = new URL(value);
    return (u.protocol === 'http:' || u.protocol === 'https:') && Boolean(u.hostname);
  } catch {
    return false;
  }
}

function parsePositiveInterval(raw: string, fallback: number): number | null {
  const trimmed = raw.trim();
  const num = trimmed === '' ? fallback : Number(trimmed);
  if (!Number.isInteger(num) || num < 60) return null;
  return num;
}

export function ProvidersPage({
  providers,
  nodes,
  mihomoOnline,
  loading = false,
  loadError = '',
  expiryAlertDays = 7,
  trafficAlertPct = 85,
  onRefresh,
  onCreateGroupFromNodes,
}: ProvidersPageProps) {
  const { toast } = useToast();
  const { confirm } = useDialog();

  const [search, setSearch] = useState('');
  const [providerFilter, setProviderFilter] = useState('ALL');
  const [regionFilter, setRegionFilter] = useState('ALL');
  const [picked, setPicked] = useState<string[]>([]);
  const [busyProviders, setBusyProviders] = useState<Set<string>>(new Set());
  const [testingNodes, setTestingNodes] = useState<Set<string>>(new Set());
  const busyProvidersRef = useRef<Set<string>>(new Set());
  const testingNodesRef = useRef<Set<string>>(new Set());
  const markProviderBusy = (name: string, busy: boolean): boolean => {
    if (busy) {
      if (busyProvidersRef.current.has(name)) return false;
      busyProvidersRef.current.add(name);
    } else {
      busyProvidersRef.current.delete(name);
    }
    setBusyProviders(prev => {
      const next = new Set(prev);
      if (busy) next.add(name);
      else next.delete(name);
      return next;
    });
    return true;
  };
  const markNodeBusy = (name: string, busy: boolean): boolean => {
    if (busy) {
      if (testingNodesRef.current.has(name)) return false;
      testingNodesRef.current.add(name);
    } else {
      testingNodesRef.current.delete(name);
    }
    setTestingNodes(prev => {
      const next = new Set(prev);
      if (busy) next.add(name);
      else next.delete(name);
      return next;
    });
    return true;
  };
  const [localNodeDelays, setLocalNodeDelays] = useState<Record<string, number>>({});

  const initialLoading = loading && providers.length === 0 && nodes.length === 0;
  const filterActive = Boolean(search.trim()) || providerFilter !== 'ALL' || regionFilter !== 'ALL';

  useEffect(() => {
    if (providerFilter !== 'ALL' && !providers.some(p => p.name === providerFilter)) {
      setProviderFilter('ALL');
    }
  }, [providers, providerFilter]);

  useEffect(() => {
    const liveSet = new Set(nodes.map(n => n.name));
    setPicked(prev => {
      const next = prev.filter(name => liveSet.has(name));
      return next.length === prev.length ? prev : next;
    });
    const freshDelays = new Map(nodes.map(n => [n.name, n.delay]));
    setLocalNodeDelays(prev => {
      if (Object.keys(prev).length === 0) return prev;
      let changed = false;
      const next: Record<string, number> = {};
      for (const [k, v] of Object.entries(prev)) {
        const fresh = freshDelays.get(k);
        if (!liveSet.has(k) || (fresh !== null && fresh !== undefined)) {
          changed = true;
        } else {
          next[k] = v;
        }
      }
      return changed ? next : prev;
    });
  }, [nodes]);

  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<ProviderItem | null>(null);
  const [pName, setPName] = useState('');
  const [pUrl, setPUrl] = useState('');
  const [pInterval, setPInterval] = useState('3600');
  const [hcEnable, setHcEnable] = useState(true);
  const [hcUrl, setHcUrl] = useState('https://www.gstatic.com/generate_204');
  const [hcInterval, setHcInterval] = useState('600');
  const [saving, setSaving] = useState(false);

  const openCreate = () => {
    setEditing(null);
    setPName('');
    setPUrl('');
    setPInterval('3600');
    setHcEnable(true);
    setHcUrl('https://www.gstatic.com/generate_204');
    setHcInterval('600');
    setModalOpen(true);
  };

  const openEdit = (p: ProviderItem) => {
    setEditing(p);
    setPName(p.name);
    setPUrl(p.url);
    setPInterval(String(p.interval || 3600));
    setHcEnable(p.health_check?.enable ?? true);
    setHcUrl(p.health_check?.url || 'https://www.gstatic.com/generate_204');
    setHcInterval(String(p.health_check?.interval || 600));
    setModalOpen(true);
  };

  const handleSaveProvider = async () => {
    const nameTrim = pName.trim();
    const urlTrim = pUrl.trim();
    if (!nameTrim || /\s/.test(nameTrim) || /[\\/]/.test(nameTrim)) {
      toast('订阅标识不能为空且不可包含空格或斜杠');
      return;
    }
    if (!isHttpUrl(urlTrim)) {
      toast('订阅链接必须以 http:// 或 https:// 开头且格式有效');
      return;
    }
    const intervalNum = parsePositiveInterval(pInterval, 3600);
    if (intervalNum === null) {
      toast('订阅更新间隔必须为不小于 60 的整数（秒）');
      return;
    }
    const hcUrlRaw = hcUrl.trim() || 'https://www.gstatic.com/generate_204';
    const hcUrlTrim = hcEnable
      ? hcUrlRaw
      : isHttpUrl(hcUrlRaw)
        ? hcUrlRaw
        : 'https://www.gstatic.com/generate_204';
    if (hcEnable && !isHttpUrl(hcUrlTrim)) {
      toast('健康检查探测地址必须以 http:// 或 https:// 开头且格式有效');
      return;
    }
    const hcIntervalNum = parsePositiveInterval(hcInterval, 600);
    if (hcEnable && hcIntervalNum === null) {
      toast('健康检查间隔必须为不小于 60 的整数（秒）');
      return;
    }
    setSaving(true);
    try {
      const payload = {
        name: nameTrim,
        url: urlTrim,
        interval: intervalNum,
        health_check: {
          enable: hcEnable,
          url: hcUrlTrim,
          interval: hcIntervalNum ?? 600,
        },
      };
      if (editing) {
        const res = await proxyApi.updateProvider(editing.name, payload);
        toast(reloadNotice(res.reload, `订阅「${payload.name}」已更新`));
      } else {
        const res = await proxyApi.createProvider(payload);
        toast(reloadNotice(res.reload, `订阅「${payload.name}」已添加`));
      }
      setModalOpen(false);
      await onRefresh();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteProvider = async (p: ProviderItem) => {
    const ok = await confirm({
      title: `删除订阅源「${p.name}」`,
      message: '将从 CONFIG.YAML 中移除该订阅配置，并从引用它的策略组中解除关联。',
      confirmLabel: '确认删除',
      danger: true,
    });
    if (!ok) return;
    try {
      const res = await proxyApi.deleteProvider(p.name);
      toast(reloadNotice(res.reload, `已删除订阅「${p.name}」`));
      await onRefresh();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    }
  };

  const handleRefreshProvider = async (name: string) => {
    if (!markProviderBusy(name, true)) return;
    try {
      await proxyApi.refreshProvider(name);
      await onRefresh();
      toast(`订阅「${name}」节点已刷新`);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      markProviderBusy(name, false);
    }
  };

  const handleHealthcheck = async (name: string) => {
    if (!markProviderBusy(name, true)) return;
    try {
      await proxyApi.healthcheckProvider(name);
      setLocalNodeDelays({});
      await onRefresh();
      toast(`订阅「${name}」全量测速完成`);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      markProviderBusy(name, false);
    }
  };

  const handleTestSingleNode = async (name: string) => {
    if (!markNodeBusy(name, true)) return;
    try {
      const res = await proxyApi.testNodeDelay(name);
      const isTimeout = Boolean(res.timeout) || !res.delay || res.delay <= 0;
      setLocalNodeDelays(prev => ({ ...prev, [name]: isTimeout ? 0 : Number(res.delay) }));
      await onRefresh();
      toast(isTimeout ? `${name}: 测速超时` : `${name}: ${res.delay} MS`);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      markNodeBusy(name, false);
    }
  };

  const filteredNodes = useMemo(() => {
    const q = search.trim().toLowerCase();
    const regionPreset = regionFilter !== 'ALL' ? REGION_PRESETS.find(r => r.id === regionFilter) : null;
    return nodes.filter(n => {
      if (providerFilter !== 'ALL' && n.provider !== providerFilter) return false;
      if (regionPreset && !regionPreset.re.test(n.name)) return false;
      if (q && !n.name.toLowerCase().includes(q) && !n.type.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [nodes, search, providerFilter, regionFilter]);

  const togglePick = (name: string) => {
    setPicked(prev => (prev.includes(name) ? prev.filter(x => x !== name) : [...prev, name]));
  };

  const handlePickAllFiltered = () => {
    const names = filteredNodes.map(n => n.name);
    setPicked(prev => Array.from(new Set([...prev, ...names])));
  };

  const closeProviderModal = () => {
    if (saving) return;
    setModalOpen(false);
  };

  return (
    <section className="ef-anim-page w-full flex flex-col gap-4">
      <HeroBanner
        kicker="SECTOR 02 // SUBSCRIPTION & NODE POOL"
        title="PROVIDERS // 节点订阅池"
        desc="管理远程代理订阅源并观测流量配额与到期时间；支持按地区筛选并批量选择节点建组。"
        actions={
          <>
            {picked.length > 0 && (
              <Button
                variant="outline"
                onClick={() => {
                  onCreateGroupFromNodes(picked);
                  setPicked([]);
                }}
              >
                + 用已选 {picked.length} 个节点建组
              </Button>
            )}
            <Button variant="accent" onClick={openCreate}>
              + 添加订阅源
            </Button>
          </>
        }
      />

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <KpiCard
          label="PROVIDERS // 订阅源"
          value={initialLoading ? '...' : String(providers.length).padStart(2, '0')}
          tone="default"
          sub="远程节点订阅"
        />
        <KpiCard
          label="TOTAL NODES // 总节点"
          value={initialLoading ? '...' : String(nodes.length).padStart(2, '0')}
          tone="default"
          sub="当前已加载全部节点"
        />
        <KpiCard
          label="FILTERED // 当前筛选"
          value={initialLoading ? '...' : String(filteredNodes.length).padStart(2, '0')}
          tone="default"
          sub="满足搜索与地区条件的节点"
        />
        <KpiCard
          label="PICKED // 待建组勾选"
          value={String(picked.length).padStart(2, '0')}
          tone="default"
          sub="勾选后可快速创建策略组"
        />
      </div>

      <Panel
        idx="01"
        title="SUBSCRIPTIONS // 订阅源管理"
        tag={initialLoading ? '...' : `${providers.length} SOURCES`}
        tagTone={initialLoading ? '' : providers.length > 0 ? 'ok' : ''}
      >
          {initialLoading ? (
            <div className="py-10 text-center text-[12.5px] text-[var(--text-3)]">正在加载订阅源...</div>
          ) : providers.length === 0 ? loadError ? (
            <div className="py-10 flex flex-col items-center gap-3 text-center">
              <div className="text-[14px] font-bold text-[var(--danger)]">订阅状态加载失败</div>
              <div className="text-[12.5px] text-[var(--text-3)] max-w-[520px] break-words">{loadError}</div>
              <Button variant="accent" onClick={() => void onRefresh()}>
                ↻ 重试
              </Button>
            </div>
          ) : (
            <div className="py-10 flex flex-col items-center gap-3 text-center">
              <div className="text-[14px] font-bold text-[var(--text)]">暂无订阅源</div>
              <div className="text-[12.5px] text-[var(--text-3)]">
                添加远程订阅链接后，内核将自动拉取节点列表供策略组编排使用。
              </div>
              <Button variant="accent" onClick={openCreate}>
                + 添加第一个订阅源
              </Button>
            </div>
          ) : (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-3.5">
              {providers.map((p, idx) => {
                const info = p.subscription_info || {};
                const used = (info.Upload || 0) + (info.Download || 0);
                const total = info.Total || 0;
                const pct = total > 0 ? Math.min(100, (used * 100) / total) : 0;
                const expInfo = fmtExpire(info.Expire, expiryAlertDays);
                return (
                  <article
                    key={p.name}
                    className="ef-chamfer-card relative bg-[var(--surface)] border border-[var(--border)] shadow-[var(--card-shadow)] flex flex-col transition-[border-color,transform] duration-150 hover:border-[var(--accent-ui)] hover:-translate-y-0.5 min-w-0"
                  >
                    <div className="ef-prts-mask relative px-4 py-3 bg-[var(--surface-2)] border-b border-[var(--border)] flex flex-col sm:flex-row sm:items-start justify-between gap-2 overflow-hidden">
                      <div className="relative z-[1] min-w-0 flex-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-[15px] font-extrabold text-[var(--text)]">{p.name}</span>
                          <span className={`ef-tag ${p.node_count > 0 ? 'ok' : 'danger'}`}>
                            {p.node_count} NODES
                          </span>
                          {expInfo && (
                            <span
                              className={`ef-tag ${
                                expInfo.tone === 'danger'
                                  ? 'danger'
                                  : expInfo.tone === 'warn'
                                    ? 'warn'
                                    : ''
                              }`}
                            >
                              {expInfo.label}
                            </span>
                          )}
                        </div>
                        <div className="mt-1 ef-mono text-[11px] text-[var(--text-3)] truncate">
                          SUB-{String(idx + 1).padStart(2, '0')} // 周期 {p.interval}S
                          {p.updated_at ? ` · 更新于 ${p.updated_at.slice(0, 19).replace('T', ' ')}` : ''}
                        </div>
                      </div>
                      <div className="relative z-[1] flex items-center gap-1.5 shrink-0 flex-wrap justify-start sm:justify-end max-w-full">
                        <Button
                          size="sm"
                          onClick={() => void handleRefreshProvider(p.name)}
                          disabled={busyProviders.has(p.name) || !mihomoOnline}
                          className={busyProviders.has(p.name) ? 'ef-anim-pulse' : ''}
                        >
                          {busyProviders.has(p.name) ? '处理中...' : '↻ 更新订阅'}
                        </Button>
                        <Button
                          size="sm"
                          onClick={() => void handleHealthcheck(p.name)}
                          disabled={busyProviders.has(p.name) || !mihomoOnline}
                          className={busyProviders.has(p.name) ? 'ef-anim-pulse' : ''}
                        >
                          ▶ 全量测速
                        </Button>
                        <Button size="sm" onClick={() => openEdit(p)} disabled={busyProviders.has(p.name)}>
                          编辑
                        </Button>
                        <Button
                          size="sm"
                          variant="danger"
                          onClick={() => void handleDeleteProvider(p)}
                          disabled={busyProviders.has(p.name)}
                        >
                          删除
                        </Button>
                      </div>
                    </div>
                    {total > 0 && (
                      <div className="px-4 py-2.5 bg-[var(--surface)] flex flex-col gap-1.5">
                        <div className="flex items-center justify-between ef-mono text-[11px]">
                          <span className="text-[var(--text-2)]">
                            已用流量：{fmtBytes(used)} / {fmtBytes(total)}
                          </span>
                          <span
                            className={`font-bold ${
                              pct >= 95
                                ? 'text-[var(--danger)]'
                                : pct >= trafficAlertPct
                                  ? 'text-[var(--warn)]'
                                  : 'text-[var(--ok)]'
                            }`}
                          >
                            {pct.toFixed(1)}%
                          </span>
                        </div>
                        <div className="h-1.5 w-full bg-[var(--surface-2)] overflow-hidden border border-[var(--border)]">
                          <div
                            className="h-full transition-[width] duration-300"
                            style={{
                              width: `${pct}%`,
                              backgroundColor:
                                pct >= 95
                                  ? 'var(--danger)'
                                  : pct >= trafficAlertPct
                                    ? 'var(--warn)'
                                    : 'var(--ok)',
                            }}
                          />
                        </div>
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )}
        </Panel>

        <Panel
          idx="02"
          title="NODE POOL // 节点池与快速建组"
          tag={initialLoading ? '...' : `${filteredNodes.length} NODES`}
          tagTone={initialLoading ? '' : filteredNodes.length > 0 ? 'ok' : ''}
        >
          <div className="flex flex-col gap-3">
            {/* Row 1: SearchBar (flex-1) + provider OptionGroup (36px) */}
            <div className="flex flex-wrap items-center gap-2.5">
              <SearchBar
                value={search}
                onChange={setSearch}
                placeholder="搜索节点名称或协议类型"
              />
              {providers.length > 0 && (
                <OptionGroup
                  size="md"
                  value={providerFilter}
                  onChange={setProviderFilter}
                  options={[
                    { value: 'ALL', label: '全部来源' },
                    ...providers.map(p => ({ value: p.name, label: p.name })),
                  ]}
                />
              )}
            </div>

            {/* Row 2: Region filters (32px) + 重置筛选 flush-right */}
            <div className="flex items-center justify-between gap-2.5 flex-wrap">
              <OptionGroup
                size="sm"
                value={regionFilter}
                onChange={setRegionFilter}
                options={[
                  { value: 'ALL', label: '全部地区' },
                  ...REGION_PRESETS.map(r => ({ value: r.id, label: r.label })),
                ]}
              />
              <Button
                size="sm"
                variant="outline"
                className="ml-auto !px-2.5"
                disabled={!filterActive}
                onClick={() => {
                  setSearch('');
                  setProviderFilter('ALL');
                  setRegionFilter('ALL');
                }}
              >
                重置筛选
              </Button>
            </div>

            {(filteredNodes.length > 0 || picked.length > 0) && (
              <div className="flex items-center justify-end gap-2 flex-wrap">
                {filteredNodes.length > 0 && (
                  <Button size="sm" onClick={handlePickAllFiltered}>
                    全选当前结果 ({filteredNodes.length})
                  </Button>
                )}
                {picked.length > 0 && (
                  <>
                    <Button size="sm" onClick={() => setPicked([])}>
                      清空勾选 ({picked.length})
                    </Button>
                    <Button
                      size="sm"
                      variant="accent"
                      onClick={() => {
                        onCreateGroupFromNodes(picked);
                        setPicked([]);
                      }}
                    >
                      + 将所选 {picked.length} 个节点创建为策略组
                    </Button>
                  </>
                )}
              </div>
            )}

            <div
              key={`nodes-${search}|${providerFilter}|${regionFilter}|${initialLoading ? 'loading' : 'ready'}`}
              className="ef-anim-fade transition-opacity duration-150"
            >
              {initialLoading ? (
                <div className="py-10 text-center text-[12.5px] text-[var(--text-3)]">正在加载节点数据...</div>
              ) : filteredNodes.length === 0 ? (
                <div className="py-10 text-center text-[12.5px] text-[var(--text-3)]">
                  {nodes.length === 0 ? (
                    '暂无节点数据，请先添加并更新订阅源。'
                  ) : (
                    <span>当前筛选条件下无匹配节点。</span>
                  )}
                </div>
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-2">
                  {filteredNodes.map(n => {
                    const isPicked = picked.includes(n.name);
                    const effectiveDelay =
                      Object.prototype.hasOwnProperty.call(localNodeDelays, n.name)
                        ? localNodeDelays[n.name]
                        : n.delay;
                    return (
                      <div
                        key={`${n.provider}-${n.name}`}
                        className={`px-3 py-2 border flex items-center justify-between gap-2 transition-colors ${
                          isPicked
                            ? 'border-[var(--accent-ui)] bg-[var(--accent-dim)]'
                            : 'border-[var(--border)] bg-[var(--surface-2)] hover:border-[var(--border-strong)]'
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() => togglePick(n.name)}
                          className="ef-pressable flex items-center gap-2 min-w-0 flex-1 text-left bg-transparent border-0 p-0 cursor-pointer"
                        >
                          <span
                            className={`w-4 h-4 shrink-0 border grid place-items-center ef-mono text-[11px] font-extrabold ${
                              isPicked
                                ? 'bg-[var(--accent-ui)] text-[var(--accent-ui-ink)] border-[var(--accent-ui)]'
                                : 'border-[var(--border-strong)] bg-[var(--surface)]'
                            }`}
                          >
                            {isPicked ? '✓' : ''}
                          </span>
                          <div className="min-w-0">
                            <div className="text-[12.5px] font-bold text-[var(--text)] truncate">{n.name}</div>
                            <div className="ef-mono text-[10.5px] text-[var(--text-3)]">
                              {n.provider === 'static' ? 'STATIC' : n.provider} · {(n.type || 'PROXY').toUpperCase()}
                            </div>
                          </div>
                        </button>
                        <button
                          type="button"
                          disabled={!mihomoOnline || testingNodes.has(n.name)}
                          onClick={() => void handleTestSingleNode(n.name)}
                          className={`ef-pressable ef-mono text-[11px] font-bold px-2 py-1 border border-[var(--border)] bg-[var(--surface)] cursor-pointer shrink-0 hover:border-[var(--accent-ui)] transition-colors duration-200 ${
                            testingNodes.has(n.name) ? 'ef-anim-pulse' : ''
                          } ${
                            effectiveDelay == null
                              ? 'text-[var(--text-2)]'
                              : effectiveDelay === 0
                                ? 'text-[var(--danger)]'
                                : effectiveDelay < 150
                                  ? 'text-[var(--ok)]'
                                  : effectiveDelay < 400
                                    ? 'text-[var(--warn)]'
                                    : 'text-[var(--danger)]'
                          }`}
                        >
                          {testingNodes.has(n.name)
                            ? '...'
                            : effectiveDelay == null
                              ? '测速'
                              : effectiveDelay === 0
                                ? '超时'
                                : `${effectiveDelay} MS`}
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </Panel>

      <Modal
        open={modalOpen}
        onClose={closeProviderModal}
        size="md"
        dismissOnBackdrop={false}
        kicker={editing ? 'PROVIDER // EDIT' : 'PROVIDER // ADD'}
        title={editing ? `PROVIDER // 编辑订阅源 · ${editing.name}` : 'PROVIDER // 添加订阅源'}
        footer={
          <div className="flex items-center justify-end gap-2 w-full">
            <Button onClick={closeProviderModal} disabled={saving}>
              取消
            </Button>
            <Button variant="accent" onClick={() => void handleSaveProvider()} disabled={saving}>
              {saving ? '保存中...' : 'APPLY // 保存'}
            </Button>
          </div>
        }
      >
        <div className="flex flex-col gap-4">
          <Field
            label="订阅标识"
            value={pName}
            onChange={e => setPName(e.target.value)}
            hint="不含空格的简短英文或数字标识，用于在策略组中引用。"
            required
          />
          <Field
            label="订阅链接"
            passwordToggle
            value={pUrl}
            onChange={e => setPUrl(e.target.value)}
            hint="完整的 HTTP 或 HTTPS 订阅地址（默认保密显示，可点击「显示」查看）。"
            required
          />
          <Field
            label="更新间隔"
            type="number"
            value={pInterval}
            onChange={e => setPInterval(e.target.value)}
            hint="自动拉取订阅的间隔秒数，默认 3600 秒。"
          />
          <div className="p-3 border border-[var(--border)] bg-[var(--surface-2)] flex flex-col gap-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[13px] font-bold text-[var(--text)]">启用节点健康检查</span>
              <Switch checked={hcEnable} onCheckedChange={setHcEnable} />
            </div>
            {hcEnable && (
              <div className="ef-anim-fade grid grid-cols-1 sm:grid-cols-2 gap-3">
                <Field label="探测地址" value={hcUrl} onChange={e => setHcUrl(e.target.value)} />
                <Field
                  label="探测间隔"
                  type="number"
                  value={hcInterval}
                  onChange={e => setHcInterval(e.target.value)}
                  hint="单位为秒。"
                />
              </div>
            )}
          </div>
        </div>
      </Modal>
    </section>
  );
}
