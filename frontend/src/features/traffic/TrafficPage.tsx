import { useCallback, useEffect, useMemo, useState } from 'react';
import { proxyApi } from '../../api/client';
import type {
  ConnectionItem,
  LogLine,
  TrafficDailyStats,
  TrafficMemory,
} from '../../api/types';
import {
  Button,
  HeroBanner,
  KpiCard,
  OptionGroup,
  Panel,
  useToast,
} from '../../components/endfield';

interface TrafficPageProps {
  active: boolean;
  mihomoOnline: boolean;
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

export function TrafficPage({ active, mihomoOnline }: TrafficPageProps) {
  const { toast } = useToast();

  const [up, setUp] = useState(0);
  const [down, setDown] = useState(0);
  const [upTotal, setUpTotal] = useState(0);
  const [downTotal, setDownTotal] = useState(0);
  const [memory, setMemory] = useState<TrafficMemory>({ inuse: 0, oslimit: 0 });
  const [stats, setStats] = useState<TrafficDailyStats | null>(null);

  const [connections, setConnections] = useState<ConnectionItem[]>([]);
  const [logs, setLogs] = useState<LogLine[]>([]);
  const [pollError, setPollError] = useState<string | null>(null);

  const [connSearch, setConnSearch] = useState('');
  const [connSort, setConnSort] = useState<'total' | 'down' | 'up' | 'recent'>('total');
  const [logLevel, setLogLevel] = useState('ALL');
  const [logSearch, setLogSearch] = useState('');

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
      setLogs(lg.logs || []);
      setPollError(null);
    } catch (e) {
      setPollError(e instanceof Error ? e.message : '流量遥测获取失败');
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    void poll();
    const id = window.setInterval(() => {
      if (document.visibilityState === 'visible') void poll();
    }, 2500);
    return () => window.clearInterval(id);
  }, [active, poll]);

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

  const logFilterActive = logLevel !== 'ALL' || Boolean(logSearch.trim());

  return (
    <section className="ef-anim-page w-full flex flex-col gap-5">
      <HeroBanner
        kicker="SECTOR 03 // LIVE TELEMETRY & LOGS"
        title="TRAFFIC // 流量监控台"
        desc="实时观测 MIHOMO 上下行速率、日/月累计流量、内存占用、活跃会话命中规则与内核运行日志。"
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
          sub={`日志缓冲 ${logs.length} 条 · 实时刷新中`}
        />
      </div>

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
                {connections.length === 0 ? '当前无活跃连接。' : '当前筛选无匹配连接。'}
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
                          <td
                            className="py-2 px-3 ef-mono text-[11px] text-[var(--text-2)] max-w-[180px] truncate"
                            title={ruleLabel}
                          >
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
                            <Button size="sm" variant="danger" onClick={() => void handleCloseOne(c.id)}>
                              断开
                            </Button>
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
            {/* Row 1: Shortened search box on the left + 清空日志 on the right */}
            <div className="flex items-center justify-between gap-2.5 flex-wrap">
              <div className="flex items-center flex-1 min-w-[220px] sm:max-w-[520px] bg-[var(--surface)] border border-[var(--border)] focus-within:border-[var(--accent-ui)]">
                <span className="px-3 ef-mono text-[11px] font-bold text-[var(--text-3)] shrink-0">
                  SEARCH &gt;
                </span>
                <input
                  type="text"
                  value={logSearch}
                  onChange={e => setLogSearch(e.target.value)}
                  placeholder="搜索日志关键词..."
                  className="flex-1 min-w-0 py-1.5 pr-2 text-[13px] bg-transparent border-0 outline-none text-[var(--text)]"
                />
                {logSearch && (
                  <button
                    type="button"
                    onClick={() => setLogSearch('')}
                    aria-label="清空搜索"
                    className="px-2.5 py-1.5 text-[12px] font-bold text-[var(--text-3)] hover:text-[var(--text)] bg-transparent border-0 cursor-pointer shrink-0"
                  >
                    ✕
                  </button>
                )}
              </div>

              <Button size="sm" onClick={() => void handleClearLogs()}>
                清空日志
              </Button>
            </div>

            {/* Row 2: Log-level filters left + 重置筛选 flush-right */}
            <div className="flex items-center justify-between gap-2.5 flex-wrap">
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

              <Button
                size="sm"
                variant="outline"
                className="ml-auto"
                disabled={!logFilterActive}
                onClick={() => {
                  setLogLevel('ALL');
                  setLogSearch('');
                }}
              >
                重置筛选
              </Button>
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
    </section>
  );
}
