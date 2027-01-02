import { useEffect, useMemo, useRef, useState } from 'react';
import { proxyApi } from '../../api/client';
import type { ListenerItem, NodeItem, ProviderItem, ProxyGroupItem } from '../../api/types';
import { Button, Field, Modal, OptionGroup, SearchBar, Switch, useToast } from '../../components/endfield';

interface GroupComposerModalProps {
  open: boolean;
  editingGroup: ProxyGroupItem | null;
  initialSelectedNodes?: string[];
  allGroups: ProxyGroupItem[];
  allListeners: ListenerItem[];
  providers: ProviderItem[];
  nodes: NodeItem[];
  displayHost: string;
  globalTestUrl: string;
  globalTestInterval: number;
  globalMixedPort?: number;
  externalController?: string;
  onClose: () => void;
  onSaved: () => Promise<void>;
}

interface ListenerDraft {
  id: string;
  type: ListenerItem['type'];
  name: string;
  autoName: boolean;
  port: string;
  listen: string;
  udp: boolean;
  authUser: string;
  authPass: string;
  authExtra: { username: string; password: string }[];
}

const REGION_HINTS = ['香港', '日本', '美国', '新加坡', '台湾', '韩国'];
const KNOWN_BUILTINS = new Set(['DIRECT', 'REJECT', 'REJECT-DROP', 'PASS', 'COMPATIBLE']);
const DEDICATED_PORT_START = 11031;
const DEDICATED_PORT_END = 11039;

const RE2_UNSUPPORTED: Array<[RegExp, string]> = [
  [/\(\?[=!]/, 'lookahead assertions'],
  [/\(\?<[=!]/, 'lookbehind assertions'],
  [/\(\?[>|(]/, 'atomic/conditional groups'],
  [/\\(?:[1-9]|k<|g<|k')/, 'backreferences'],
  [/\(\?P=/, 'named backreferences'],
  [/\*\+|\+\+|\?\+/, 'possessive quantifiers'],
];

function compileMihomoRegex(pattern: string, label = '正则'): RegExp {
  const trimmed = pattern.trim();
  for (const [rx, desc] of RE2_UNSUPPORTED) {
    if (rx.test(trimmed)) {
      throw new Error(`${label}使用了 mihomo (RE2) 不支持的正则语法：${desc}`);
    }
  }
  try {
    if (trimmed.startsWith('(?i)')) {
      return new RegExp(trimmed.slice(4), 'i');
    }
    return new RegExp(trimmed);
  } catch (e) {
    throw new Error(`${label}包含正则语法错误：${e instanceof Error ? e.message : String(e)}`);
  }
}

function suggestNextPort(
  allListeners: ListenerItem[],
  drafts: ListenerDraft[],
  reservedPorts: Set<number>,
): number {
  const used = new Set<number>(reservedPorts);
  allListeners.forEach(l => used.add(l.port));
  drafts.forEach(d => {
    const p = Number(d.port);
    if (p > 0) used.add(p);
  });
  for (let p = DEDICATED_PORT_START; p <= DEDICATED_PORT_END; p += 1) {
    if (!used.has(p)) return p;
  }
  let base = DEDICATED_PORT_END + 1;
  while (used.has(base) && base < 65535) base += 1;
  return base;
}

function formatProxyUrl(scheme: 'http' | 'socks5', host: string, port: string, user?: string, pass?: string): string {
  const auth = user ? `${encodeURIComponent(user)}:${encodeURIComponent(pass || '')}@` : '';
  return `${scheme}://${auth}${host}:${port || '?'}`;
}

export function GroupComposerModal({
  open,
  editingGroup,
  initialSelectedNodes,
  allGroups,
  allListeners,
  providers,
  nodes,
  displayHost,
  globalTestUrl,
  globalTestInterval,
  globalMixedPort,
  externalController = '',
  onClose,
  onSaved,
}: GroupComposerModalProps) {
  const { toast } = useToast();

  const [name, setName] = useState('');
  const [groupType, setGroupType] = useState<'select' | 'url-test' | 'load-balance'>('select');
  const [wasLegacyFallback, setWasLegacyFallback] = useState(false);
  const [selectionMode, setSelectionMode] = useState<'manual' | 'filter'>('manual');
  const [selectedNodes, setSelectedNodes] = useState<string[]>([]);
  const [filterProxies, setFilterProxies] = useState<string[]>([]);
  const [useProviders, setUseProviders] = useState<string[]>([]);
  const [filterExpr, setFilterExpr] = useState('');
  const [excludeExpr, setExcludeExpr] = useState('');
  const [tolerance, setTolerance] = useState('50');
  const [timeoutMs, setTimeoutMs] = useState('3000');
  const [maxFailedTimes, setMaxFailedTimes] = useState('2');
  const [strategy, setStrategy] = useState('consistent-hashing');
  const [cnDirect, setCnDirect] = useState(false);
  const [listeners, setListeners] = useState<ListenerDraft[]>([]);

  const [nodeSearch, setNodeSearch] = useState('');
  const [providerFilter, setProviderFilter] = useState('ALL');
  const [saving, setSaving] = useState(false);

  const prevOpenRef = useRef(false);
  const prevEditNameRef = useRef<string | null>(null);
  const editingGroupRef = useRef(editingGroup);
  editingGroupRef.current = editingGroup;
  const initialSelectedNodesRef = useRef(initialSelectedNodes);
  initialSelectedNodesRef.current = initialSelectedNodes;
  const providersRef = useRef(providers);
  providersRef.current = providers;

  const effectiveHost = displayHost || (typeof window !== 'undefined' ? window.location.hostname : '127.0.0.1');

  const editGroupName = editingGroup?.name ?? null;

  const reservedPortLabels = useMemo(() => {
    const map = new Map<number, string>();
    if (
      typeof globalMixedPort === 'number' &&
      Number.isInteger(globalMixedPort) &&
      globalMixedPort >= 1 &&
      globalMixedPort <= 65535
    ) {
      map.set(globalMixedPort, '全局混合端口');
    }
    const ctrl = String(externalController || '').trim();
    if (ctrl) {
      const m = ctrl.match(/:(\d+)$/);
      const rawPort = m ? m[1] : /^\d+$/.test(ctrl) ? ctrl : '';
      const p = rawPort ? Number(rawPort) : NaN;
      if (Number.isInteger(p) && p >= 1 && p <= 65535 && !map.has(p)) {
        map.set(p, 'MIHOMO 控制端口');
      }
    }
    return map;
  }, [globalMixedPort, externalController]);

  useEffect(() => {
    const justOpened = open && !prevOpenRef.current;
    const switchedGroup = open && editGroupName !== prevEditNameRef.current;
    prevOpenRef.current = open;
    prevEditNameRef.current = open ? editGroupName : null;
    if (!open || (!justOpened && !switchedGroup)) return;

    const curEdit = editingGroupRef.current;
    const curSeed = initialSelectedNodesRef.current;
    const curProviders = providersRef.current;

    setNodeSearch('');
    setProviderFilter('ALL');
    if (curEdit) {
      const isLegacy = curEdit.type === 'fallback';
      setName(curEdit.name);
      setWasLegacyFallback(isLegacy);
      setGroupType(curEdit.type === 'fallback' ? 'url-test' : curEdit.type);
      setSelectionMode(curEdit.selection_mode);
      setSelectedNodes(curEdit.selected_nodes || []);
      setFilterProxies(curEdit.proxies || []);
      setUseProviders(curEdit.use || []);
      setFilterExpr(curEdit.selection_mode === 'filter' ? curEdit.filter || '' : '');
      setExcludeExpr(curEdit.exclude_filter || '');
      setTolerance(String(curEdit.tolerance ?? 50));
      setTimeoutMs(String(curEdit.timeout ?? 3000));
      setMaxFailedTimes(String(curEdit.max_failed_times ?? 2));
      setStrategy(curEdit.strategy || 'consistent-hashing');
      setCnDirect(Boolean(curEdit.cn_direct));
      setListeners(
        (curEdit.listeners || []).map((li, idx) => ({
          id: `li-${idx}-${li.port}`,
          type: li.type || 'mixed',
          name: li.name,
          autoName:
            !li.name ||
            li.name === `${li.type}-${curEdit.name}-${li.port}` ||
            li.name === `mixed-${curEdit.name}-${li.port}`,
          port: String(li.port),
          listen: li.listen || '0.0.0.0',
          udp: li.udp ?? true,
          authUser: li.users?.[0]?.username || '',
          authPass: li.users?.[0]?.password || '',
          authExtra: (li.users || []).slice(1).map(u => ({
            username: String(u.username || ''),
            password: String(u.password || ''),
          })),
        })),
      );
    } else {
      setName('');
      setWasLegacyFallback(false);
      setGroupType('select');
      setSelectionMode('manual');
      setSelectedNodes(curSeed && curSeed.length > 0 ? [...curSeed] : []);
      setFilterProxies([]);
      setUseProviders(curProviders.map(p => p.name));
      setFilterExpr('');
      setExcludeExpr('');
      setTolerance('50');
      setTimeoutMs('3000');
      setMaxFailedTimes('2');
      setStrategy('consistent-hashing');
      setCnDirect(false);
      setListeners([]);
    }
  }, [open, editGroupName]);

  const selectableNodes = useMemo(() => {
    const q = nodeSearch.trim().toLowerCase();
    return nodes.filter(n => {
      if (providerFilter !== 'ALL' && n.provider !== providerFilter) return false;
      if (q && !n.name.toLowerCase().includes(q) && !n.type.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [nodes, nodeSearch, providerFilter]);

  const otherGroups = useMemo(
    () => allGroups.map(g => g.name).filter(gn => gn !== (editingGroup?.name ?? '')),
    [allGroups, editingGroup],
  );

  const knownNodeSet = useMemo(() => {
    const s = new Set<string>(KNOWN_BUILTINS);
    for (const n of nodes) s.add(n.name);
    for (const g of otherGroups) s.add(g);
    return s;
  }, [nodes, otherGroups]);

  const staleSelectedNodes = useMemo(
    () => selectedNodes.filter(n => !knownNodeSet.has(n)),
    [selectedNodes, knownNodeSet],
  );

  const regexPreview = useMemo(() => {
    if (selectionMode !== 'filter') return { matched: [] as NodeItem[], error: '' };
    let incRe: RegExp | null = null;
    let excRe: RegExp | null = null;
    try {
      if (filterExpr.trim()) incRe = compileMihomoRegex(filterExpr, '包含正则');
      if (excludeExpr.trim()) excRe = compileMihomoRegex(excludeExpr, '排除正则');
    } catch (e) {
      return { matched: [] as NodeItem[], error: e instanceof Error ? e.message : String(e) };
    }
    const provSet = new Set(useProviders);
    if (provSet.size === 0) return { matched: [] as NodeItem[], error: '' };
    const matched = nodes.filter(n => {
      if (!provSet.has(n.provider)) return false;
      if (incRe && !incRe.test(n.name)) return false;
      if (excRe && excRe.test(n.name)) return false;
      return true;
    });
    return { matched, error: '' };
  }, [selectionMode, filterExpr, excludeExpr, useProviders, nodes]);

  const listenerPortFeedback = useMemo(() => {
    const otherListeners = allListeners.filter(l => l.proxy !== (editingGroup?.name ?? ''));
    const portOwners = new Map<number, string>();
    for (const l of otherListeners) {
      if (!portOwners.has(l.port)) portOwners.set(l.port, l.proxy || '其他策略组');
    }
    const draftPortCounts = new Map<number, number>();
    for (const d of listeners) {
      const p = Number(d.port);
      if (Number.isInteger(p) && p >= 1 && p <= 65535) {
        draftPortCounts.set(p, (draftPortCounts.get(p) ?? 0) + 1);
      }
    }
    const out: Record<string, { error: string; warning: string }> = {};
    for (const d of listeners) {
      const raw = d.port.trim();
      const portNum = Number(raw);
      let error = '';
      let warning = '';
      if (!raw || !Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
        error = `代理端口无效：${raw || '(空)'}，必须为 1–65535 之间的整数`;
      } else {
        const reservedLabel = reservedPortLabels.get(portNum);
        const owner = portOwners.get(portNum);
        if (reservedLabel) {
          error = `端口 ${portNum} 与${reservedLabel}冲突`;
        } else if (owner) {
          error = `端口 ${portNum} 已被策略组「${owner}」占用`;
        } else if ((draftPortCounts.get(portNum) ?? 0) > 1) {
          error = `端口 ${portNum} 在当前策略组内重复`;
        } else if (portNum < DEDICATED_PORT_START || portNum > DEDICATED_PORT_END) {
          warning = `专属混合端口推荐区间为 ${DEDICATED_PORT_START}–${DEDICATED_PORT_END}，请确认该端口未被系统其他服务占用。`;
        }
      }
      out[d.id] = { error, warning };
    }
    return out;
  }, [allListeners, editingGroup?.name, listeners, reservedPortLabels]);

  const toggleNode = (nodeName: string) => {
    setSelectedNodes(prev => (prev.includes(nodeName) ? prev.filter(x => x !== nodeName) : [...prev, nodeName]));
  };

  const toggleUseProvider = (pname: string) => {
    setUseProviders(prev => (prev.includes(pname) ? prev.filter(x => x !== pname) : [...prev, pname]));
  };

  const addListenerDraft = () => {
    const otherListeners = allListeners.filter(l => l.proxy !== (editingGroup?.name ?? ''));
    const nextPort = suggestNextPort(otherListeners, listeners, new Set(reservedPortLabels.keys()));
    const groupSlug = name.trim() || 'group';
    setListeners(prev => [
      ...prev,
      {
        id: `new-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        type: 'mixed',
        name: `mixed-${groupSlug}-${nextPort}`,
        autoName: true,
        port: String(nextPort),
        listen: '0.0.0.0',
        udp: true,
        authUser: '',
        authPass: '',
        authExtra: [],
      },
    ]);
  };

  const updateListenerDraft = (id: string, patch: Partial<ListenerDraft>) => {
    setListeners(prev =>
      prev.map(item => {
        if (item.id !== id) return item;
        const next = { ...item, ...patch };
        if (next.autoName && patch.port !== undefined) {
          const groupSlug = name.trim() || 'group';
          next.name = `${next.type}-${groupSlug}-${next.port || '0'}`;
        }
        return next;
      }),
    );
  };

  const removeListenerDraft = (id: string) => {
    setListeners(prev => prev.filter(item => item.id !== id));
  };

  const handleSubmit = async () => {
    const trimmedName = name.trim();
    if (!trimmedName) {
      toast('请输入策略组名称');
      return;
    }
    const validSelectedNodes = selectedNodes.filter(n => knownNodeSet.has(n));
    if (selectionMode === 'manual' && validSelectedNodes.length === 0) {
      toast(selectedNodes.length > 0 ? '已选节点均已失效，请重新勾选有效节点' : '请至少勾选一个节点');
      return;
    }
    if (selectionMode === 'filter' && useProviders.length === 0 && filterProxies.length === 0) {
      toast('请至少选择一个订阅源或保留静态节点');
      return;
    }
    if (selectionMode === 'filter' && regexPreview.error) {
      toast(`正则语法错误：${regexPreview.error}`);
      return;
    }

    const firstListenerError = listeners
      .map(d => listenerPortFeedback[d.id]?.error)
      .find(Boolean);
    if (firstListenerError) {
      toast(firstListenerError);
      return;
    }

    const usedListenerNames = new Set(
      allListeners
        .filter(l => l.proxy !== (editingGroup?.name ?? ''))
        .map(l => l.name)
        .filter(Boolean),
    );
    const compiledListeners: ListenerItem[] = [];
    for (const d of listeners) {
      const portNum = Number(d.port);
      if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
        toast(`代理端口无效：${d.port}`);
        return;
      }
      const baseName = d.autoName || !d.name.trim() ? `${d.type}-${trimmedName}-${portNum}` : d.name.trim();
      let finalName = baseName;
      let seq = 2;
      while (usedListenerNames.has(finalName)) {
        finalName = `${baseName}-${seq}`;
        seq += 1;
      }
      usedListenerNames.add(finalName);
      compiledListeners.push({
        name: finalName,
        type: d.type,
        port: portNum,
        listen: d.listen.trim() || '0.0.0.0',
        proxy: trimmedName,
        udp: d.udp,
        users: [
          ...(d.authUser.trim()
            ? [{ username: d.authUser.trim(), password: d.authPass }]
            : []),
          ...(d.authExtra || []).filter(u => u.username).map(u => ({ ...u })),
        ],
      });
    }

    const toleranceNum = tolerance.trim() === '' ? 50 : Number(tolerance);
    const parsedTolerance = Number.isFinite(toleranceNum) ? Math.max(0, Math.floor(toleranceNum)) : 50;
    const timeoutNum = timeoutMs.trim() === '' ? 3000 : Number(timeoutMs);
    const parsedTimeout = Number.isFinite(timeoutNum)
      ? Math.min(15000, Math.max(500, Math.floor(timeoutNum)))
      : 3000;
    const maxFailedNum = maxFailedTimes.trim() === '' ? 2 : Number(maxFailedTimes);
    const parsedMaxFailed = Number.isFinite(maxFailedNum)
      ? Math.min(10, Math.max(1, Math.floor(maxFailedNum)))
      : 2;

    setSaving(true);
    let saved = false;
    try {
      const payload: Partial<ProxyGroupItem> = {
        name: trimmedName,
        type: groupType,
        selection_mode: selectionMode,
        selected_nodes: selectionMode === 'manual' ? validSelectedNodes : [],
        use: selectionMode === 'filter' ? useProviders : [],
        proxies: selectionMode === 'filter' ? filterProxies : undefined,
        filter: selectionMode === 'filter' ? filterExpr.trim() : '',
        exclude_filter: selectionMode === 'filter' ? excludeExpr.trim() : '',
        url: globalTestUrl || 'https://www.gstatic.com/generate_204',
        interval: globalTestInterval || 300,
        tolerance: parsedTolerance,
        timeout: groupType === 'url-test' ? parsedTimeout : undefined,
        max_failed_times: groupType === 'url-test' ? parsedMaxFailed : undefined,
        strategy: groupType === 'load-balance' ? strategy : undefined,
        cn_direct: cnDirect,
        listeners: compiledListeners,
      };
      const res = editingGroup
        ? await proxyApi.updateGroup(editingGroup.name, payload)
        : await proxyApi.createGroup(payload);

      if (res.reload?.reloaded) {
        toast(editingGroup ? '策略组与代理端口已保存并热重载生效' : '新策略组与代理端口已创建并生效');
      } else if (res.reload?.error) {
        toast(`配置已写入，但热重载未完成：${res.reload.error}`);
      } else {
        toast('配置已写入 CONFIG.YAML');
      }
      await onSaved();
      saved = true;
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
      if (saved) onClose();
    }
  };

  const handleClose = () => {
    if (saving) return;
    onClose();
  };

  return (
    <Modal
      open={open}
      onClose={handleClose}
      size="lg"
      dismissOnBackdrop={false}
      kicker="GROUP CONFIGURATION"
      title={editingGroup ? `GROUP // 编辑策略组 · ${editingGroup.name}` : 'GROUP // 新建策略组'}
      footer={
        <div className="flex items-center justify-between gap-2 w-full flex-wrap">
          <span className="ef-mono text-[11px] text-[var(--text-3)]">
            {selectionMode === 'manual'
              ? `已选节点 ${selectedNodes.length} 个`
              : `匹配节点 ${regexPreview.matched.length} 个`}{' '}
            · 绑定端口 {listeners.length} 个{cnDirect ? ' · CN 直连' : ''}
          </span>
          <div className="flex items-center gap-2">
            <Button onClick={handleClose} disabled={saving}>
              取消
            </Button>
            <Button variant="accent" onClick={() => void handleSubmit()} disabled={saving}>
              {saving ? '保存中...' : 'APPLY // 保存'}
            </Button>
          </div>
        </div>
      }
    >
      <div className="flex flex-col gap-5">
        {/* 1. Basic Info */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <Field
            label="策略组名称"
            value={name}
            onChange={e => setName(e.target.value)}
            hint="用于在规则与多端口入站中引用该策略组。"
            required
          />
          <div className="flex flex-col gap-1.5">
            <label className="text-[12.5px] font-bold text-[var(--text)]">调度策略</label>
            <OptionGroup
              size="md"
              value={groupType}
              onChange={v => setGroupType(v as typeof groupType)}
              options={[
                { value: 'select', label: '手动选择' },
                { value: 'url-test', label: '智能优选' },
                { value: 'load-balance', label: '负载均衡' },
              ]}
            />
            {groupType === 'url-test' && (
              <span className="text-[11.5px] text-[var(--text-3)]">
                自动测速选最快节点 + 超时/故障自动秒切
              </span>
            )}
          </div>
        </div>

        {wasLegacyFallback && (
          <div className="ef-anim-fade px-3 py-2 border border-[var(--accent-ui)] bg-[var(--accent-dim)] text-[12px] text-[var(--text)]">
            旧版故障转移组将在保存后自动升级为增强版智能优选（测速+秒级故障转移）
          </div>
        )}

        <div className="flex flex-col gap-1.5 p-3 border border-[var(--border)] bg-[var(--surface-2)]">
          <div className="flex items-center justify-between gap-3 flex-wrap">
            <div className="flex flex-col gap-0.5">
              <label className="text-[12.5px] font-bold text-[var(--text)]">分流规则</label>
              <span className="text-[11.5px] text-[var(--text-3)]">
                开启「大陆地址直连」后，绑定本组的混合代理端口将通过 SUB-RULES 自动直连局域网与中国大陆 IP。
              </span>
            </div>
            <OptionGroup
              value={cnDirect ? 'cn_direct' : 'all'}
              onChange={v => setCnDirect(v === 'cn_direct')}
              options={[
                { value: 'all', label: '全部流量代理' },
                { value: 'cn_direct', label: '大陆地址直连' },
              ]}
            />
          </div>
        </div>

        {(groupType === 'url-test' || groupType === 'load-balance') && (
          <div className="ef-anim-fade flex flex-col gap-2.5 p-3 border border-[var(--border)] bg-[var(--surface-2)]">
            {groupType === 'url-test' && (
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <Field
                  label="测速容差 (ms)"
                  type="number"
                  value={tolerance}
                  onChange={e => setTolerance(e.target.value)}
                  hint="延迟差值低于容差时保持当前节点。"
                />
                <Field
                  label="探测超时 (ms)"
                  type="number"
                  value={timeoutMs}
                  onChange={e => setTimeoutMs(e.target.value)}
                  hint="单次健康探测超时时间，默认 3000。"
                />
                <Field
                  label="连续失败熔断次数"
                  type="number"
                  value={maxFailedTimes}
                  onChange={e => setMaxFailedTimes(e.target.value)}
                  hint="连续超时达到该次数立即切走，默认 2。"
                />
              </div>
            )}
            {groupType === 'load-balance' && (
              <div className="flex flex-col gap-1.5">
                <label className="text-[12.5px] font-bold text-[var(--text)]">均衡算法</label>
                <OptionGroup
                  value={strategy}
                  onChange={setStrategy}
                  options={[
                    { value: 'consistent-hashing', label: '一致性哈希' },
                    { value: 'round-robin', label: '轮询' },
                    ...(strategy !== 'consistent-hashing' && strategy !== 'round-robin'
                      ? [{ value: strategy, label: strategy.toUpperCase() }]
                      : []),
                  ]}
                />
              </div>
            )}
          </div>
        )}

        {/* 2. Node Selection */}
        <div className="border border-[var(--border-strong)] bg-[var(--surface-2)]">
          <div className="px-3.5 py-2.5 border-b border-[var(--border)] flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-2">
              <span className="ef-mono text-[11px] font-extrabold px-1.5 py-0.5 bg-[#f3c704] text-[#181a1f]">
                01
              </span>
              <span className="text-[13.5px] font-extrabold text-[var(--text)]">NODES // 节点编排</span>
            </div>
            <OptionGroup
              value={selectionMode}
              onChange={v => {
                const next = v as 'manual' | 'filter';
                if (next === 'manual') {
                  const seed =
                    regexPreview.matched.length > 0
                      ? regexPreview.matched.map(n => n.name)
                      : (editingGroup?.runtime_nodes || []).map(n => n.name);
                  if (seed.length > 0) {
                    setSelectedNodes(prev => Array.from(new Set([...prev, ...seed])));
                  }
                }
                setSelectionMode(next);
              }}
              options={[
                { value: 'manual', label: '精确勾选节点' },
                { value: 'filter', label: '订阅正则筛选' },
              ]}
            />
          </div>

          {selectionMode === 'manual' ? (
            <div className="ef-anim-fade transition-opacity duration-150 p-3.5 flex flex-col gap-3">
              {/* Search + Provider filter */}
              <div className="flex flex-wrap items-center gap-2">
                <SearchBar
                  value={nodeSearch}
                  onChange={setNodeSearch}
                  placeholder="按节点名称或协议搜索"
                />
                {providers.length > 1 && (
                  <OptionGroup
                    size="md"
                    value={providerFilter}
                    onChange={setProviderFilter}
                    options={[
                      { value: 'ALL', label: '全部订阅' },
                      ...providers.map(p => ({ value: p.name, label: p.name })),
                    ]}
                  />
                )}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  {REGION_HINTS.map(r => (
                    <button
                      key={r}
                      type="button"
                      onClick={() => setNodeSearch(prev => (prev === r ? '' : r))}
                      className={`ef-pressable inline-flex items-center justify-center h-[32px] px-2.5 text-[12px] font-bold border cursor-pointer ${
                        nodeSearch === r
                          ? 'ef-active-accent bg-[var(--accent-ui)] text-[var(--accent-ui-ink)] border-[var(--accent-ui)]'
                          : 'bg-[var(--surface)] text-[var(--text-2)] border-[var(--border)] hover:border-[var(--accent-ui)]'
                      }`}
                    >
                      {r}
                    </button>
                  ))}
                </div>
                <div className="flex items-center gap-2">
                  <Button
                    size="sm"
                    onClick={() => {
                      const names = selectableNodes.map(n => n.name);
                      setSelectedNodes(prev => Array.from(new Set([...prev, ...names])));
                    }}
                  >
                    全选当前结果 ({selectableNodes.length})
                  </Button>
                  <Button size="sm" onClick={() => setSelectedNodes([])}>
                    清空已选
                  </Button>
                </div>
              </div>

              {/* Stale / missing selected nodes */}
              {staleSelectedNodes.length > 0 && (
                <div className="p-2.5 border border-[var(--warn)] bg-[var(--surface)] flex flex-col gap-2">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <span className="ef-mono text-[11px] font-bold text-[var(--warn)]">
                      STALE NODES // 以下 {staleSelectedNodes.length} 个已选节点当前不在订阅中（保存时将自动忽略）
                    </span>
                    <Button
                      size="sm"
                      onClick={() => setSelectedNodes(prev => prev.filter(n => knownNodeSet.has(n)))}
                    >
                      移除失效节点
                    </Button>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {staleSelectedNodes.map(sn => (
                      <button
                        key={sn}
                        type="button"
                        onClick={() => toggleNode(sn)}
                        title="点击移除该失效节点"
                        className="ef-pressable px-2 py-0.5 ef-mono text-[11px] font-bold border border-[var(--warn)] bg-[var(--surface-2)] text-[var(--warn)] cursor-pointer hover:border-[var(--danger)] hover:text-[var(--danger)]"
                      >
                        ✕ {sn}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* Builtin & other groups */}
              <div className="flex flex-wrap items-center gap-1.5 text-[11.5px]">
                <span className="ef-mono text-[var(--text-3)] mr-1">内置/策略组:</span>
                {['DIRECT', 'REJECT', ...otherGroups].map(item => {
                  const checked = selectedNodes.includes(item);
                  return (
                    <button
                      key={item}
                      type="button"
                      onClick={() => toggleNode(item)}
                      className={`ef-pressable px-2.5 py-0.5 ef-mono text-[11px] font-bold border cursor-pointer ${
                        checked
                          ? 'ef-active-accent bg-[var(--accent-ui)] text-[var(--accent-ui-ink)] border-[var(--accent-ui)]'
                          : 'bg-[var(--surface)] text-[var(--text-2)] border-[var(--border)] hover:border-[var(--accent-ui)]'
                      }`}
                    >
                      {item}
                    </button>
                  );
                })}
              </div>

              {/* Node grid */}
              <div
                key={`nodes-${nodeSearch}|${providerFilter}`}
                className="ef-anim-fade transition-opacity duration-150 max-h-[260px] overflow-y-auto border border-[var(--border)] bg-[var(--surface)] p-2 grid grid-cols-1 sm:grid-cols-2 gap-1.5"
              >
                {selectableNodes.length === 0 ? (
                  <div className="col-span-full py-8 text-center text-[12.5px] text-[var(--text-3)]">
                    {nodes.length === 0
                      ? '当前尚未加载到订阅节点，请先在「订阅节点」页添加并刷新订阅。'
                      : '当前筛选条件无匹配节点。'}
                  </div>
                ) : (
                  selectableNodes.map(node => {
                    const checked = selectedNodes.includes(node.name);
                    return (
                      <button
                        key={`${node.provider}-${node.name}`}
                        type="button"
                        onClick={() => toggleNode(node.name)}
                        className={`ef-pressable text-left px-2.5 py-2 border flex items-center justify-between gap-2 cursor-pointer ${
                          checked
                            ? 'border-[var(--accent-ui)] bg-[var(--accent-dim)] text-[var(--text)]'
                            : 'border-[var(--border)] bg-[var(--surface-2)] text-[var(--text-2)] hover:border-[var(--accent-ui)]'
                        }`}
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          <span
                            className={`w-4 h-4 shrink-0 border grid place-items-center ef-mono text-[11px] font-extrabold ${
                              checked
                                ? 'bg-[var(--accent-ui)] text-[var(--accent-ui-ink)] border-[var(--accent-ui)]'
                                : 'border-[var(--border-strong)] bg-[var(--surface)]'
                            }`}
                          >
                            {checked ? '✓' : ''}
                          </span>
                          <span className="truncate text-[12.5px] font-bold">{node.name}</span>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0 ef-mono text-[10.5px]">
                          {node.type && (
                            <span className="px-1 py-0.5 bg-[var(--surface)] border border-[var(--border)] text-[var(--text-3)]">
                              {node.type.toUpperCase()}
                            </span>
                          )}
                          {node.delay != null && node.delay > 0 && (
                            <span
                              className={`transition-colors duration-200 ${
                                node.delay < 150
                                  ? 'text-[var(--ok)] font-bold'
                                  : node.delay < 400
                                    ? 'text-[var(--warn)] font-bold'
                                    : 'text-[var(--danger)] font-bold'
                              }`}
                            >
                              {node.delay} MS
                            </span>
                          )}
                        </div>
                      </button>
                    );
                  })
                )}
              </div>
            </div>
          ) : (
            <div className="ef-anim-fade transition-opacity duration-150 p-3.5 flex flex-col gap-3">
              <div className="flex flex-col gap-1.5">
                <span className="text-[12.5px] font-bold text-[var(--text)]">引用订阅源</span>
                <div className="flex flex-wrap gap-2">
                  {providers.length === 0 ? (
                    <span className="text-[12px] text-[var(--text-3)]">暂无订阅源，请先在「订阅节点」页添加。</span>
                  ) : (
                    providers.map(p => {
                      const active = useProviders.includes(p.name);
                      return (
                        <button
                          key={p.name}
                          type="button"
                          onClick={() => toggleUseProvider(p.name)}
                          className={`ef-pressable px-3 py-1.5 ef-mono text-[12px] font-bold border cursor-pointer ${
                            active
                              ? 'ef-active-accent bg-[var(--accent-ui)] text-[var(--accent-ui-ink)] border-[var(--accent-ui)]'
                              : 'bg-[var(--surface)] text-[var(--text-2)] border-[var(--border)] hover:border-[var(--accent-ui)]'
                          }`}
                        >
                          {p.name} ({p.node_count})
                        </button>
                      );
                    })
                  )}
                </div>
              </div>
              {filterProxies.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 text-[11.5px]">
                  <span className="ef-mono text-[var(--text-3)] mr-1">已附加静态策略:</span>
                  {filterProxies.map(fp => (
                    <button
                      key={fp}
                      type="button"
                      onClick={() => setFilterProxies(prev => prev.filter(x => x !== fp))}
                      title="点击移除该静态策略"
                      className="ef-pressable px-2 py-0.5 ef-mono text-[11px] font-bold border border-[var(--accent-ui)] bg-[var(--accent-dim)] text-[var(--text)] cursor-pointer"
                    >
                      ✕ {fp}
                    </button>
                  ))}
                </div>
              )}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <Field
                  label="包含正则"
                  optional
                  value={filterExpr}
                  onChange={e => setFilterExpr(e.target.value)}
                  hint="区分大小写（与 MIHOMO RE2 一致），如需忽略大小写请以 (?i) 开头；留空表示纳入全部。"
                />
                <Field
                  label="排除正则"
                  optional
                  value={excludeExpr}
                  onChange={e => setExcludeExpr(e.target.value)}
                  hint="匹配该正则的节点将从策略组中排除（默认区分大小写）。"
                />
              </div>
              <div
                key={`preview-${useProviders.join(',')}|${filterExpr}|${excludeExpr}`}
                className="ef-anim-fade transition-opacity duration-150"
              >
                {regexPreview.error ? (
                  <div className="ef-telemetry err">正则语法错误：{regexPreview.error}</div>
                ) : (
                  <div className="p-2.5 border border-[var(--border)] bg-[var(--surface)] text-[12px]">
                    <div className="ef-mono text-[11px] font-bold text-[var(--ok)] mb-1.5">
                      LIVE MATCH // 当前命中 {regexPreview.matched.length} 个节点
                    </div>
                    <div className="flex flex-wrap gap-1.5 max-h-[110px] overflow-y-auto">
                      {regexPreview.matched.slice(0, 40).map(n => (
                        <span
                          key={`${n.provider}-${n.name}`}
                          className="px-1.5 py-0.5 bg-[var(--surface-2)] border border-[var(--border)] text-[11.5px] text-[var(--text-2)]"
                        >
                          {n.name}
                        </span>
                      ))}
                      {regexPreview.matched.length > 40 && (
                        <span className="ef-mono text-[11px] text-[var(--text-3)]">
                          ...其余 {regexPreview.matched.length - 40} 个
                        </span>
                      )}
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>

        {/* 3. Bound Listeners (Unified MIXED HTTP/SOCKS5) */}
        <div className="border border-[var(--border-strong)] bg-[var(--surface-2)]">
          <div className="px-3.5 py-2.5 border-b border-[var(--border)] flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-2">
              <span className="ef-mono text-[11px] font-extrabold px-1.5 py-0.5 bg-[#f3c704] text-[#181a1f]">
                02
              </span>
              <span className="text-[13.5px] font-extrabold text-[var(--text)]">
                LISTENERS // 专属代理端口
              </span>
            </div>
            <Button size="sm" onClick={addListenerDraft}>
              + 添加代理端口
            </Button>
          </div>

          <div className="p-3.5 flex flex-col gap-3">
            {listeners.length === 0 ? (
              <div className="py-5 text-center text-[12.5px] text-[var(--text-3)] border border-dashed border-[var(--border)]">
                当前策略组尚未绑定独立入站端口，可点击上方按钮快速分配代理端口（默认 11031–11039，同时支持 HTTP / SOCKS5）。
              </div>
            ) : (
              listeners.map(li => (
                <div
                  key={li.id}
                  className="ef-anim-fade p-3 border border-[var(--border)] bg-[var(--surface)] flex flex-col gap-3"
                >
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div className="flex items-center gap-2 flex-wrap min-w-0">
                      <span className="ef-mono text-[10.5px] font-extrabold px-2 py-0.5 bg-[var(--accent-ui)] text-[var(--accent-ui-ink)] shrink-0">
                        {li.type === 'mixed' ? 'HTTP / SOCKS5' : li.type === 'socks' ? 'SOCKS5' : 'HTTP'}
                      </span>
                      {(li.type === 'mixed' || li.type === 'http') && (
                        <span className="ef-mono text-[11px] font-bold text-[var(--ok)] px-2 py-0.5 bg-[var(--surface-2)] border border-[var(--border)] truncate max-w-full">
                          {formatProxyUrl('http', effectiveHost, li.port, li.authUser, li.authPass)}
                        </span>
                      )}
                      {(li.type === 'mixed' || li.type === 'socks') && (
                        <span className="ef-mono text-[11px] font-bold text-[var(--text-2)] px-2 py-0.5 bg-[var(--surface-2)] border border-[var(--border)] truncate max-w-full">
                          {formatProxyUrl('socks5', effectiveHost, li.port, li.authUser, li.authPass)}
                        </span>
                      )}
                    </div>
                    <Button size="sm" variant="danger" onClick={() => removeListenerDraft(li.id)}>
                      移除端口
                    </Button>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    <Field
                      label="监听端口"
                      type="number"
                      value={li.port}
                      onChange={e => updateListenerDraft(li.id, { port: e.target.value })}
                      hint={`专属端口推荐 ${DEDICATED_PORT_START}–${DEDICATED_PORT_END}`}
                    />
                    <Field
                      label="监听地址"
                      value={li.listen}
                      onChange={e => updateListenerDraft(li.id, { listen: e.target.value })}
                    />
                  </div>
                  {listenerPortFeedback[li.id]?.error ? (
                    <div className="ef-telemetry err">{listenerPortFeedback[li.id].error}</div>
                  ) : listenerPortFeedback[li.id]?.warning ? (
                    <div className="text-[11.5px] text-[var(--warn)] leading-snug">
                      {listenerPortFeedback[li.id].warning}
                    </div>
                  ) : null}

                  <div className="grid grid-cols-1 sm:grid-cols-[1fr_1fr_auto] gap-2.5 items-start">
                    <Field
                      label="鉴权账号"
                      optional
                      value={li.authUser}
                      onChange={e => updateListenerDraft(li.id, { authUser: e.target.value })}
                    />
                    <Field
                      label="鉴权密码"
                      optional
                      passwordToggle
                      value={li.authPass}
                      onChange={e => updateListenerDraft(li.id, { authPass: e.target.value })}
                    />
                    <div className="flex flex-col gap-1.5 shrink-0">
                      <label className="text-[12.5px] font-bold text-[var(--text)] whitespace-nowrap">
                        UDP 转发
                      </label>
                      <div className="h-[36px] px-3 border border-[var(--border-strong)] bg-[var(--surface-2)] flex items-center justify-center">
                        <Switch
                          checked={li.udp}
                          onCheckedChange={v => updateListenerDraft(li.id, { udp: v })}
                        />
                      </div>
                    </div>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </Modal>
  );
}
