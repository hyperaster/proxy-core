import { useMemo, useState } from 'react';
import { proxyApi } from '../../api/client';
import type { NodeItem, ProviderItem } from '../../api/types';
import { Button, Field, HeroBanner, KpiCard, Modal, OptionGroup, Panel, Switch, useDialog, useToast } from '../../components/endfield';

interface ProvidersPageProps {
  providers: ProviderItem[];
  nodes: NodeItem[];
  mihomoOnline: boolean;
  onRefresh: () => Promise<void>;
  onCreateGroupFromNodes: (nodeNames: string[]) => void;
}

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

export function ProvidersPage({
  providers,
  nodes,
  mihomoOnline,
  onRefresh,
  onCreateGroupFromNodes,
}: ProvidersPageProps) {
  const { toast } = useToast();
  const { confirm } = useDialog();

  const [search, setSearch] = useState('');
  const [providerFilter, setProviderFilter] = useState('ALL');
  const [picked, setPicked] = useState<string[]>([]);
  const [busyProvider, setBusyProvider] = useState<string | null>(null);
  const [testingNode, setTestingNode] = useState<string | null>(null);

  // Provider editor modal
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
    if (!pName.trim() || !pUrl.trim()) {
      toast('请填写订阅名称与订阅地址');
      return;
    }
    setSaving(true);
    try {
      const payload = {
        name: pName.trim(),
        url: pUrl.trim(),
        interval: Number(pInterval) || 3600,
        health_check: {
          enable: hcEnable,
          url: hcUrl.trim() || 'https://www.gstatic.com/generate_204',
          interval: Number(hcInterval) || 600,
        },
      };
      if (editing) {
        await proxyApi.updateProvider(editing.name, payload);
        toast(`订阅「${payload.name}」已更新`);
      } else {
        await proxyApi.createProvider(payload);
        toast(`订阅「${payload.name}」已添加`);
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
      message: '将从 config.yaml 中移除该订阅配置，并从引用它的策略组中解除关联。',
      confirmLabel: '确认删除',
      danger: true,
    });
    if (!ok) return;
    try {
      await proxyApi.deleteProvider(p.name);
      toast(`已删除订阅「${p.name}」`);
      await onRefresh();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    }
  };

  const handleRefreshProvider = async (name: string) => {
    setBusyProvider(name);
    try {
      await proxyApi.refreshProvider(name);
      await onRefresh();
      toast(`订阅「${name}」节点已刷新`);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyProvider(null);
    }
  };

  const handleHealthcheck = async (name: string) => {
    setBusyProvider(name);
    try {
      await proxyApi.healthcheckProvider(name);
      await onRefresh();
      toast(`订阅「${name}」全量测速完成`);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyProvider(null);
    }
  };

  const handleTestSingleNode = async (name: string) => {
    setTestingNode(name);
    try {
      const res = await proxyApi.testNodeDelay(name);
      await onRefresh();
      toast(res.delay ? `${name}: ${res.delay}ms` : `${name}: 测速超时`);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setTestingNode(null);
    }
  };

  const filteredNodes = useMemo(() => {
    const q = search.trim().toLowerCase();
    return nodes.filter(n => {
      if (providerFilter !== 'ALL' && n.provider !== providerFilter) return false;
      if (q && !n.name.toLowerCase().includes(q) && !n.type.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [nodes, search, providerFilter]);

  const togglePick = (name: string) => {
    setPicked(prev => (prev.includes(name) ? prev.filter(x => x !== name) : [...prev, name]));
  };

  return (
    <div className="flex flex-col gap-5">
      <HeroBanner
        kicker="PROXY HUB // SUBSCRIPTION & NODE POOL"
        title="PROVIDERS // 订阅与节点池"
        desc="管理远程代理订阅源并浏览全部可用节点；可直接勾选任意节点一键创建专属策略组与代理端口。"
        actions={
          <div className="flex items-center gap-2 flex-wrap">
            <Button variant="accent" onClick={openCreate}>
              + 添加订阅源
            </Button>
            {picked.length > 0 && (
              <Button
                variant="accent"
                onClick={() => {
                  onCreateGroupFromNodes(picked);
                  setPicked([]);
                }}
              >
                用已选 {picked.length} 个节点建组
              </Button>
            )}
          </div>
        }
      />

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <KpiCard label="PROVIDERS // 订阅源" value={providers.length} sub="proxy-providers" accentGreen={false} />
        <KpiCard label="TOTAL NODES // 总节点" value={nodes.length} sub="已加载全部节点" accentGreen={true} />
        <KpiCard label="FILTERED // 当前筛选" value={filteredNodes.length} sub="满足搜索条件" accentGreen={false} />
        <KpiCard label="PICKED // 待建组勾选" value={picked.length} sub="勾选后可一键成组" accentGreen={true} />
      </div>

      <Panel idx="01" title="SUBSCRIPTIONS // 订阅源管理" tag={`${providers.length} SOURCES`}>
        {providers.length === 0 ? (
          <div className="py-10 flex flex-col items-center gap-3 text-center">
            <div className="text-[14px] font-bold text-[var(--text)]">暂无订阅源</div>
            <div className="text-[12.5px] text-[var(--text-3)]">添加远程订阅链接后，内核将自动拉取节点列表供策略组编排使用。</div>
            <Button variant="accent" onClick={openCreate}>
              + 添加第一个订阅源
            </Button>
          </div>
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
            {providers.map(p => {
              const info = p.subscription_info || {};
              const used = (info.Upload || 0) + (info.Download || 0);
              const total = info.Total || 0;
              return (
                <div
                  key={p.name}
                  className="p-4 border border-[var(--border-strong)] bg-[var(--surface-2)] flex flex-col gap-2.5"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="text-[15px] font-extrabold text-[var(--text)]">{p.name}</span>
                        <span className="ef-mono text-[11px] font-bold px-1.5 py-0.5 bg-[var(--surface)] border border-[var(--border)] text-[var(--ok)]">
                          {p.node_count} NODES
                        </span>
                      </div>
                      <div className="mt-1 ef-mono text-[11px] text-[var(--text-3)] truncate">
                        更新周期 {p.interval}s {p.updated_at ? `· 最近更新 ${p.updated_at.slice(0, 19).replace('T', ' ')}` : ''}
                      </div>
                      {total > 0 && (
                        <div className="mt-1 ef-mono text-[11px] text-[var(--text-2)]">
                          流量：{fmtBytes(used)} / {fmtBytes(total)}
                        </div>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0 flex-wrap justify-end">
                      <Button
                        size="sm"
                        onClick={() => void handleRefreshProvider(p.name)}
                        disabled={busyProvider === p.name || !mihomoOnline}
                      >
                        {busyProvider === p.name ? '处理中' : '更新订阅'}
                      </Button>
                      <Button
                        size="sm"
                        onClick={() => void handleHealthcheck(p.name)}
                        disabled={busyProvider === p.name || !mihomoOnline}
                      >
                        全量测速
                      </Button>
                      <Button size="sm" onClick={() => openEdit(p)}>
                        编辑
                      </Button>
                      <Button size="sm" variant="danger" onClick={() => void handleDeleteProvider(p)}>
                        删除
                      </Button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </Panel>

      <Panel idx="02" title="NODE POOL // 节点池与快速建组" tag={`${filteredNodes.length} NODES`}>
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2 flex-1">
              <div className="relative flex-1 min-w-[220px] max-w-[380px]">
                <input
                  className="ef-input w-full pr-8"
                  value={search}
                  onChange={e => setSearch(e.target.value)}
                  placeholder="搜索节点名称或协议类型"
                />
                {search && (
                  <button
                    type="button"
                    onClick={() => setSearch('')}
                    aria-label="清空搜索"
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-[var(--text-3)] hover:text-[var(--text)] ef-mono text-[12px] px-1 cursor-pointer bg-transparent border-0"
                  >
                    ✕
                  </button>
                )}
              </div>
              {providers.length > 0 && (
                <OptionGroup
                  value={providerFilter}
                  onChange={setProviderFilter}
                  options={[
                    { value: 'ALL', label: '全部来源' },
                    ...providers.map(p => ({ value: p.name, label: p.name })),
                  ]}
                />
              )}
            </div>

            <div className="flex items-center gap-2 flex-wrap">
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
                    将所选 {picked.length} 个节点创建为策略组
                  </Button>
                </>
              )}
            </div>
          </div>

          {filteredNodes.length === 0 ? (
            <div className="py-10 text-center text-[12.5px] text-[var(--text-3)]">
              {nodes.length === 0 ? (
                '暂无节点数据，请先添加并更新订阅源。'
              ) : (
                <div className="flex flex-col items-center gap-2">
                  <span>当前筛选条件下无匹配节点。</span>
                  <Button
                    size="sm"
                    onClick={() => {
                      setSearch('');
                      setProviderFilter('ALL');
                    }}
                  >
                    重置筛选
                  </Button>
                </div>
              )}
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-2">
              {filteredNodes.map(n => {
                const isPicked = picked.includes(n.name);
                return (
                  <div
                    key={`${n.provider}-${n.name}`}
                    className={`px-3 py-2 border flex items-center justify-between gap-2 transition-colors ${
                      isPicked
                        ? 'border-[var(--accent-ui)] bg-[var(--accent-ui)]/15'
                        : 'border-[var(--border)] bg-[var(--surface-2)]'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => togglePick(n.name)}
                      className="flex items-center gap-2 min-w-0 flex-1 text-left bg-transparent border-0 p-0 cursor-pointer"
                    >
                      <span
                        className={`w-4 h-4 shrink-0 border grid place-items-center ef-mono text-[11px] font-extrabold ${
                          isPicked
                            ? 'bg-[var(--accent-ui)] text-[var(--accent-ui-fg)] border-[var(--accent-ui)]'
                            : 'border-[var(--border-strong)] bg-[var(--surface)]'
                        }`}
                      >
                        {isPicked ? '✓' : ''}
                      </span>
                      <div className="min-w-0">
                        <div className="text-[12.5px] font-bold text-[var(--text)] truncate">{n.name}</div>
                        <div className="ef-mono text-[10.5px] text-[var(--text-3)]">
                          {n.provider} · {n.type || 'PROXY'}
                        </div>
                      </div>
                    </button>
                    <button
                      type="button"
                      disabled={!mihomoOnline || testingNode === n.name}
                      onClick={() => void handleTestSingleNode(n.name)}
                      className="ef-mono text-[11px] font-bold px-2 py-1 border border-[var(--border)] bg-[var(--surface)] cursor-pointer shrink-0"
                    >
                      {testingNode === n.name
                        ? '...'
                        : n.delay == null
                          ? '测速'
                          : n.delay === 0
                            ? '超时'
                            : `${n.delay}ms`}
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </Panel>

      <Modal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        size="md"
        dismissOnBackdrop={false}
        kicker={editing ? 'PROVIDER // EDIT' : 'PROVIDER // ADD'}
        title={editing ? `编辑订阅源 · ${editing.name}` : '添加远程订阅源'}
        footer={
          <div className="flex items-center justify-end gap-2 w-full">
            <Button onClick={() => setModalOpen(false)} disabled={saving}>
              取消
            </Button>
            <Button variant="accent" onClick={() => void handleSaveProvider()} disabled={saving}>
              {saving ? '保存中...' : '保存并热重载'}
            </Button>
          </div>
        }
      >
        <div className="flex flex-col gap-4">
          <Field
            label="NAME // 订阅标识"
            value={pName}
            onChange={e => setPName(e.target.value)}
            hint="不含空格的简短英文或数字标识，用于在策略组中引用。"
            required
          />
          <Field
            label="SUBSCRIPTION URL // 订阅链接"
            value={pUrl}
            onChange={e => setPUrl(e.target.value)}
            hint="完整的 HTTP 或 HTTPS 订阅地址。"
            required
          />
          <Field
            label="INTERVAL // 自动更新间隔（秒）"
            type="number"
            value={pInterval}
            onChange={e => setPInterval(e.target.value)}
          />
          <div className="p-3 border border-[var(--border)] bg-[var(--surface-2)] flex flex-col gap-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[13px] font-bold text-[var(--text)]">启用节点健康检查</span>
              <Switch checked={hcEnable} onCheckedChange={setHcEnable} />
            </div>
            {hcEnable && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <Field label="CHECK URL // 探测地址" value={hcUrl} onChange={e => setHcUrl(e.target.value)} />
                <Field
                  label="CHECK INTERVAL // 探测间隔（秒）"
                  type="number"
                  value={hcInterval}
                  onChange={e => setHcInterval(e.target.value)}
                />
              </div>
            )}
          </div>
        </div>
      </Modal>
    </div>
  );
}
