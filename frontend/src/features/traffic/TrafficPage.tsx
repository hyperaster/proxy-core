import { useCallback, useEffect, useMemo, useState } from 'react';
import { proxyApi } from '../../api/client';
import type {
  ConnectionItem,
  CustomRuleType,
  LogLine,
  TrafficDailyStats,
  TrafficHistoryPoint,
  TrafficMemory,
} from '../../api/types';
import {
  Button,
  Dropdown,
  Field,
  HeroBanner,
  KpiCard,
  Modal,
  OptionGroup,
  Panel,
  useDialog,
  useToast,
  type DropdownOption,
} from '../../components/endfield';

interface TrafficPageProps {
  active: boolean;
  mihomoOnline: boolean;
  groupNames?: string[];
  onRuleAdded?: () => Promise<void>;
}

function fmtSpeed(bps: number): string {
  if (!bps || bps <= 0) return '0 B/S';
  const units = ['B/S', 'KB/S', 'MB/S', 'GB/S'];
  let i = 0;
  let v = bps;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

function fmtSize(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = bytes;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toFixed(i === 0 ? 0 : 2)} ${units[i]}`;
}

function SpeedSparkline({ points }: { points: TrafficHistoryPoint[] }) {
  if (points.length < 2) {
    return (
      <div className="h-[68px] grid place-items-center ef-mono text-[11px] text-[var(--text-3)] border border-[var(--border)] bg-[var(--surface-2)]">
        COLLECTING 1HZ TELEMETRY...
      </div>
    );
  }
  const w = 480;
  const h = 68;
  const maxVal = Math.max(
    1024,
    ...points.map(p => Math.max(p.up || 0, p.down || 0)),
  );
  const toPath = (key: 'down' | 'up') =>
    points
      .map((p, idx) => {
        const x = (idx / (points.length - 1)) * w;
        const y = h - 4 - ((p[key] || 0) / maxVal) * (h - 10);
        return `${idx === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(' ');

  return (
    <div className="border border-[var(--border)] bg-[var(--surface-2)] p-2">
      <div className="flex items-center justify-between ef-mono text-[10.5px] text-[var(--text-3)] mb-1">
        <span>SPEED WAVEFORM // 近 {points.length}S 速率曲线</span>
        <span>
          <span className="text-[var(--accent-ui)] mr-3">■ 下行</span>
          <span className="text-[var(--ok)]">■ 上行</span>
          <span className="ml-3">PEAK {fmtSpeed(maxVal)}</span>
        </span>
      </div>
      <svg viewBox={`0 0 ${w} ${h}`} className="w-full h-[64px] block" preserveAspectRatio="none">
        <path d={toPath('down')} fill="none" stroke="var(--accent-ui)" strokeWidth="1.8" />
        <path d={toPath('up')} fill="none" stroke="var(--ok)" strokeWidth="1.5" strokeDasharray="3 2" />
      </svg>
    </div>
  );
}

export function TrafficPage({ active, mihomoOnline, groupNames = [], onRuleAdded }: TrafficPageProps) {
  const { toast } = useToast();
  const { confirm } = useDialog();

  const [up, setUp] = useState(0);
  const [down, setDown] = useState(0);
  const [upTotal, setUpTotal] = useState(0);
  const [downTotal, setDownTotal] = useState(0);
  const [memory, setMemory] = useState<TrafficMemory>({ inuse: 0, oslimit: 0 });
  const [stats, setStats] = useState<TrafficDailyStats | null>(null);
  const [history, setHistory] = useState<TrafficHistoryPoint[]>([]);
  const [runtimeLogLevel, setRuntimeLogLevel] = useState('info');

  const [connections, setConnections] = useState<ConnectionItem[]>([]);
  const [logs, setLogs] = useState<LogLine[]>([]);
  const [paused, setPaused] = useState(false);
  const [pollError, setPollError] = useState<string | null>(null);

  const [connSearch, setConnSearch] = useState('');
  const [connSort, setConnSort] = useState<'total' | 'down' | 'up' | 'recent'>('total');
  const [logLevel, setLogLevel] = useState('ALL');
  const [logSearch, setLogSearch] = useState('');
  const [switchingLevel, setSwitchingLevel] = useState(false);

  // Quick add rule modal from a connection row
  const [ruleModalOpen, setRuleModalOpen] = useState(false);
  const [qrType, setQrType] = useState<CustomRuleType>('DOMAIN-SUFFIX');
  const [qrValue, setQrValue] = useState('');
  const [qrTarget, setQrTarget] = useState('DIRECT');
  const [savingRule, setSavingRule] = useState(false);

  const targetOptions = useMemo<DropdownOption[]>(() => {
    return [
      { value: 'DIRECT', label: 'DIRECT', sub: '直连' },
      { value: 'REJECT', label: 'REJECT', sub: '拦截' },
      ...groupNames.map(g => ({ value: g, label: g, sub: '策略组' })),
    ];
  }, [groupNames]);

  const poll = useCallback(async () => {
    try {
      const [tr, lg] = await Promise.all([proxyApi.traffic(), proxyApi.logs(250)]);
      setUp(tr.up || 0);
      setDown(tr.down || 0);
      setUpTotal(tr.upload_total || 0);
      setDownTotal(tr.download_total || 0);
      setConnections(tr.connections || []);
      if (tr.memory) setMemory(tr.memory);
      if (tr.stats !== undefined) setStats(tr.stats || null);
      if (Array.isArray(tr.history)) setHistory(tr.history);
      if (tr.log_level) setRuntimeLogLevel(tr.log_level);
      setLogs(lg.logs || []);
      setPollError(null);
    } catch (e) {
      setPollError(e instanceof Error ? e.message : '流量遥测获取失败');
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    void poll();
    if (paused) return;
    const id = window.setInterval(() => {
      if (document.visibilityState === 'visible') void poll();
    }, 2500);
    return () => window.clearInterval(id);
  }, [active, paused, poll]);

  const filteredConns = useMemo(() => {
    const q = connSearch.trim().toLowerCase();
    const list = connections.filter(c => {
      if (!q) return true;
      const target = `${c.metadata?.host || ''} ${c.metadata?.destinationIP || ''} ${c.chains?.join(' ') || ''} ${c.rule || ''} ${c.rulePayload || ''} ${c.metadata?.sourceIP || ''}`.toLowerCase();
      return target.includes(q);
    });
    list.sort((a, b) => {
      if (connSort === 'down') return (b.download || 0) - (a.download || 0);
      if (connSort === 'up') return (b.upload || 0) - (a.upload || 0);
      if (connSort === 'recent') return String(b.start || '').localeCompare(String(a.start || ''));
      return (b.download || 0) + (b.upload || 0) - ((a.download || 0) + (a.upload || 0));
    });
    return list.slice(0, 120);
  }, [connections, connSearch, connSort]);

  const filteredLogs = useMemo(() => {
    const q = logSearch.trim().toLowerCase();
    return logs.filter(l => {
      if (logLevel !== 'ALL' && l.level !== logLevel) return false;
      if (q && !l.payload.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [logs, logLevel, logSearch]);

  const handleCloseAll = async () => {
    const ok = await confirm({
      title: '断开全部活跃连接',
      message: '将立即关闭 MIHOMO 当前所有代理会话，确认继续？',
      confirmLabel: '全部断开',
      danger: true,
    });
    if (!ok) return;
    try {
      await proxyApi.closeAllConnections();
      toast('已断开全部活跃连接');
      await poll();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    }
  };

  const handleCloseOne = async (id: string) => {
    try {
      await proxyApi.closeConnection(id);
      await poll();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    }
  };

  const handleClearLogs = async () => {
    try {
      await proxyApi.clearLogs();
      setLogs([]);
      toast('已清空内存日志缓冲');
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    }
  };

  const handleSwitchRuntimeLogLevel = async (lv: string) => {
    setSwitchingLevel(true);
    try {
      const res = await proxyApi.setLogLevel(lv);
      setRuntimeLogLevel(res.log_level);
      toast(
        res.patched_live
          ? `内核日志级别已热切换至 ${lv.toUpperCase()}`
          : `已保存日志级别 ${lv.toUpperCase()}（待内核上线后生效）`,
      );
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setSwitchingLevel(false);
    }
  };

  const openQuickRule = (c: ConnectionItem) => {
    const host = (c.metadata?.host || '').trim();
    const ip = (c.metadata?.destinationIP || '').trim();
    if (host) {
      const parts = host.split('.');
      const suggested = parts.length >= 2 ? parts.slice(-2).join('.') : host;
      setQrType('DOMAIN-SUFFIX');
      setQrValue(suggested);
    } else if (ip) {
      setQrType('IP-CIDR');
      setQrValue(ip.includes(':') ? `${ip}/128` : `${ip}/32`);
    } else {
      setQrType('DOMAIN-SUFFIX');
      setQrValue('');
    }
    setQrTarget('DIRECT');
    setRuleModalOpen(true);
  };

  const handleSaveQuickRule = async () => {
    if (!qrValue.trim()) {
      toast('请填写规则匹配值');
      return;
    }
    setSavingRule(true);
    try {
      const res = await proxyApi.addRule({
        type: qrType,
        value: qrValue.trim(),
        target: qrTarget,
        no_resolve: qrType === 'IP-CIDR' || qrType === 'SRC-IP-CIDR',
        prepend: true,
      });
      toast(
        res.reload?.reloaded
          ? `规则 ${qrType},${qrValue.trim()},${qrTarget} 已添加并热重载`
          : `规则已保存（${res.reload?.reason || '等待重载'}）`,
      );
      setRuleModalOpen(false);
      await onRuleAdded?.();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setSavingRule(false);
    }
  };

  return (
    <section className="ef-anim-page w-full flex flex-col gap-5">
      <HeroBanner
        kicker="SECTOR 03 // LIVE TELEMETRY & LOGS"
        title="TRAFFIC // 连接与流量监控"
        desc="实时观测 MIHOMO 上下行速率曲线、日/月累计流量、内存占用、活跃会话命中规则与内核运行日志。"
        actions={
          <>
            <Button
              variant={paused ? 'accent' : 'outline'}
              onClick={() => setPaused(p => !p)}
            >
              {paused ? '▶ 恢复刷新' : '⏸ 暂停刷新'}
            </Button>
            <Button variant="outline" onClick={() => void poll()}>
              ↻ 立即刷新
            </Button>
            <Button
              variant="danger"
              onClick={() => void handleCloseAll()}
              disabled={!mihomoOnline || connections.length === 0}
            >
              断开全部连接
            </Button>
          </>
        }
      />

      {(!mihomoOnline || pollError) && (
        <div className="px-4 py-2.5 border border-[var(--warn)] bg-[var(--surface-2)] ef-mono text-[12px] text-[var(--warn)] flex items-center justify-between gap-2">
          <span>
            ⚠ {!mihomoOnline ? 'MIHOMO 内核当前离线，连接与速率数据暂不可用。' : `遥测轮询异常：${pollError}`}
          </span>
          <Button size="sm" onClick={() => void poll()}>
            重试
          </Button>
        </div>
      )}

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 md:gap-3.5">
        <KpiCard
          label="DOWNLINK // 实时下行"
          value={fmtSpeed(down)}
          sub={
            stats
              ? `今日 ${fmtSize(stats.today_down)} · 本月 ${fmtSize(stats.month_down)}`
              : `会话累计 ${fmtSize(downTotal)}。`
          }
        />
        <KpiCard
          label="UPLINK // 实时上行"
          value={fmtSpeed(up)}
          accentGreen
          sub={
            stats
              ? `今日 ${fmtSize(stats.today_up)} · 本月 ${fmtSize(stats.month_up)}`
              : `会话累计 ${fmtSize(upTotal)}。`
          }
        />
        <KpiCard
          label="ACTIVE // 活跃连接"
          value={String(connections.length).padStart(2, '0')}
          sub={`本次启动总计 ↓${fmtSize(downTotal)} / ↑${fmtSize(upTotal)}`}
        />
        <KpiCard
          label="MEMORY // 内核内存"
          value={memory.inuse > 0 ? fmtSize(memory.inuse) : `${logs.length} LOGS`}
          accentGreen
          sub={paused ? '自动刷新已暂停。' : `日志缓冲 ${logs.length} 条 · 级别 ${runtimeLogLevel.toUpperCase()}`}
        />
      </div>

      <SpeedSparkline points={history} />

      <div className="flex flex-col gap-5">
        <Panel
          idx="01"
          title="CONNECTIONS // 活跃连接列表"
          tag={`${filteredConns.length} / ${connections.length}`}
          tagTone={connections.length > 0 ? 'ok' : ''}
        >
          <div className="flex flex-col gap-3">
            <div className="flex items-center justify-between gap-2.5 flex-wrap">
              <div className="flex items-center flex-1 min-w-[220px] max-w-[420px] bg-[var(--surface)] border border-[var(--border)] focus-within:border-[var(--accent-ui)]">
                <span className="px-3 ef-mono text-[11px] font-bold text-[var(--text-3)] shrink-0">
                  FILTER &gt;
                </span>
                <input
                  type="text"
                  className="flex-1 min-w-0 py-2 pr-2 border-0 bg-transparent text-[var(--text)] text-[13.5px] outline-none"
                  value={connSearch}
                  onChange={e => setConnSearch(e.target.value)}
                  placeholder="按目标域名、IP、链路或命中规则筛选"
                />
                {connSearch && (
                  <button
                    type="button"
                    onClick={() => setConnSearch('')}
                    aria-label="清空搜索"
                    className="px-2.5 py-2 text-[var(--text-3)] hover:text-[var(--text)] text-[12px] font-bold cursor-pointer bg-transparent border-0 shrink-0"
                  >
                    ✕
                  </button>
                )}
              </div>

              <OptionGroup
                value={connSort}
                onChange={v => setConnSort(v as typeof connSort)}
                options={[
                  { value: 'total', label: '按总流量' },
                  { value: 'down', label: '按下行' },
                  { value: 'up', label: '按上行' },
                  { value: 'recent', label: '按最新' },
                ]}
              />
            </div>

            {filteredConns.length === 0 ? (
              <div className="py-8 text-center text-[12.5px] text-[var(--text-3)]">
                {connections.length === 0 ? (
                  '当前无活跃连接。'
                ) : (
                  <span>当前筛选无匹配连接。</span>
                )}
              </div>
            ) : (
              <div className="overflow-x-auto border border-[var(--border)]">
                <table className="w-full border-collapse text-[12px]">
                  <thead>
                    <tr className="bg-[var(--surface-2)] border-b border-[var(--border)] text-left ef-mono text-[11px] text-[var(--text-3)]">
                      <th className="py-2 px-3">目标主机</th>
                      <th className="py-2 px-3">命中规则</th>
                      <th className="py-2 px-3">策略链路</th>
                      <th className="py-2 px-3">来源 / 协议</th>
                      <th className="py-2 px-3">上行 / 下行</th>
                      <th className="py-2 px-3 text-right">操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredConns.map(c => {
                      const host = c.metadata?.host || c.metadata?.destinationIP || '-';
                      const port = c.metadata?.destinationPort ? `:${c.metadata.destinationPort}` : '';
                      const ruleLabel = c.rule
                        ? c.rulePayload
                          ? `${c.rule}(${c.rulePayload})`
                          : c.rule
                        : '-';
                      return (
                        <tr
                          key={c.id}
                          className="border-b border-[var(--border)] transition-colors hover:bg-[var(--surface-2)]/60"
                        >
                          <td className="py-2 px-3 ef-mono font-bold text-[var(--text)] max-w-[230px] truncate">
                            {host}
                            {port}
                          </td>
                          <td className="py-2 px-3 ef-mono text-[11px] text-[var(--text-2)] max-w-[180px] truncate" title={ruleLabel}>
                            {ruleLabel}
                          </td>
                          <td className="py-2 px-3 text-[var(--text-2)] max-w-[200px] truncate">
                            {(c.chains || []).slice().reverse().join(' → ')}
                          </td>
                          <td className="py-2 px-3 ef-mono text-[var(--text-3)] whitespace-nowrap">
                            {c.metadata?.sourceIP || '-'} · {(c.metadata?.network || '').toUpperCase()}{' '}
                            {(c.metadata?.type || '').toUpperCase()}
                          </td>
                          <td className="py-2 px-3 ef-mono text-[var(--text-2)] whitespace-nowrap">
                            ↑ {fmtSize(c.upload)} / ↓ {fmtSize(c.download)}
                          </td>
                          <td className="py-2 px-3 text-right whitespace-nowrap">
                            <div className="inline-flex items-center gap-1">
                              <Button size="sm" onClick={() => openQuickRule(c)}>
                                + 规则
                              </Button>
                              <Button size="sm" variant="danger" onClick={() => void handleCloseOne(c.id)}>
                                断开
                              </Button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </Panel>

        <Panel idx="02" title="KERNEL LOGS // MIHOMO 运行日志" tag={`${filteredLogs.length} LINES`}>
          <div className="flex flex-col gap-3">
            <div className="flex items-center justify-between gap-2.5 flex-wrap">
              <div className="flex items-center gap-2 flex-wrap">
                <OptionGroup
                  value={logLevel}
                  onChange={setLogLevel}
                  options={[
                    { value: 'ALL', label: '全部' },
                    { value: 'debug', label: 'DEBUG' },
                    { value: 'info', label: 'INFO' },
                    { value: 'warning', label: 'WARN' },
                    { value: 'error', label: 'ERROR' },
                  ]}
                />
                <div className="flex items-center bg-[var(--surface)] border border-[var(--border)] focus-within:border-[var(--accent-ui)]">
                  <input
                    type="text"
                    value={logSearch}
                    onChange={e => setLogSearch(e.target.value)}
                    placeholder="搜索日志关键词..."
                    className="w-[160px] sm:w-[220px] px-2.5 py-1.5 text-[12px] bg-transparent border-0 outline-none text-[var(--text)]"
                  />
                  {logSearch && (
                    <button
                      type="button"
                      onClick={() => setLogSearch('')}
                      className="px-2 text-[11px] text-[var(--text-3)] bg-transparent border-0 cursor-pointer"
                    >
                      ✕
                    </button>
                  )}
                </div>
              </div>

              <div className="flex items-center gap-2 flex-wrap">
                <span className="ef-mono text-[11px] text-[var(--text-3)]">内核输出级别：</span>
                <OptionGroup
                  value={runtimeLogLevel}
                  onChange={lv => {
                    if (!switchingLevel) void handleSwitchRuntimeLogLevel(lv);
                  }}
                  options={[
                    { value: 'debug', label: 'DEBUG' },
                    { value: 'info', label: 'INFO' },
                    { value: 'warning', label: 'WARN' },
                    { value: 'error', label: 'ERROR' },
                  ]}
                />
                <Button size="sm" onClick={() => void handleClearLogs()}>
                  清空日志
                </Button>
              </div>
            </div>
            <div className="p-3 border border-[var(--border-strong)] bg-[var(--surface)] ef-mono text-[11.5px] leading-relaxed max-h-[340px] overflow-y-auto flex flex-col gap-1">
              {filteredLogs.length === 0 ? (
                <div className="text-[var(--text-3)] py-4 text-center">暂无日志记录。</div>
              ) : (
                filteredLogs
                  .slice()
                  .reverse()
                  .map((l, idx) => (
                    <div key={`${l.time}-${idx}`} className="break-all">
                      <span className="text-[var(--text-3)] mr-2">[{l.time}]</span>
                      <span
                        className={
                          l.level === 'error'
                            ? 'text-[var(--danger)]'
                            : l.level === 'warning'
                              ? 'text-[var(--warn)]'
                              : l.level === 'debug'
                                ? 'text-[var(--text-3)]'
                                : 'text-[var(--text-2)]'
                        }
                      >
                        {l.payload}
                      </span>
                    </div>
                  ))
              )}
            </div>
          </div>
        </Panel>
      </div>

      <Modal
        open={ruleModalOpen}
        onClose={() => setRuleModalOpen(false)}
        size="md"
        kicker="RULE // QUICK ADD"
        title="从连接快速添加自定义分流规则"
        footer={
          <div className="flex items-center justify-end gap-2 w-full">
            <Button onClick={() => setRuleModalOpen(false)} disabled={savingRule}>
              取消
            </Button>
            <Button variant="accent" onClick={() => void handleSaveQuickRule()} disabled={savingRule}>
              {savingRule ? '应用中...' : '添加并热重载'}
            </Button>
          </div>
        }
      >
        <div className="flex flex-col gap-3.5">
          <div>
            <div className="ef-mono text-[11px] font-bold text-[var(--text-3)] mb-1.5">RULE TYPE // 匹配类型</div>
            <OptionGroup
              value={qrType}
              onChange={v => setQrType(v as CustomRuleType)}
              options={[
                { value: 'DOMAIN-SUFFIX', label: 'DOMAIN-SUFFIX' },
                { value: 'DOMAIN', label: 'DOMAIN' },
                { value: 'DOMAIN-KEYWORD', label: 'KEYWORD' },
                { value: 'IP-CIDR', label: 'IP-CIDR' },
              ]}
            />
          </div>
          <Field
            label="MATCH VALUE // 域名或 IP 网段"
            value={qrValue}
            onChange={e => setQrValue(e.target.value)}
            required
          />
          <div>
            <div className="ef-mono text-[11px] font-bold text-[var(--text-3)] mb-1.5">TARGET // 分流目标</div>
            <Dropdown options={targetOptions} value={qrTarget} onChange={setQrTarget} />
          </div>
        </div>
      </Modal>
    </section>
  );
}
