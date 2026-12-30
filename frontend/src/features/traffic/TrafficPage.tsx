import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
  SearchBar,
  useToast,
} from '../../components/endfield';

interface TrafficPageProps {
  active: boolean;
  mihomoOnline: boolean;
  loading?: boolean;
}

function fmtSpeed(bps: number): string {
  if (!Number.isFinite(bps) || bps <= 0) return '0 B/S';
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
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = bytes;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toFixed(i === 0 ? 0 : 2)} ${units[i]}`;
}

export function TrafficPage({ active, mihomoOnline, loading = false }: TrafficPageProps) {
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
  const [pollReady, setPollReady] = useState(false);

  const [connSearch, setConnSearch] = useState('');
  const [connSort, setConnSort] = useState<'total' | 'down' | 'up' | 'recent'>('total');
  const [logLevel, setLogLevel] = useState('ALL');
  const [logSearch, setLogSearch] = useState('');

  const inFlightRef = useRef(false);
  const pollSeqRef = useRef(0);
  const aliveRef = useRef(true);
  const initialLoading = loading || !pollReady;

  const poll = useCallback(async () => {
    if (inFlightRef.current) return;
    const seq = ++pollSeqRef.current;
    inFlightRef.current = true;
    try {
      const [tr, lg] = await Promise.all([proxyApi.traffic(), proxyApi.logs(250)]);
      if (!aliveRef.current || seq !== pollSeqRef.current) return;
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
      if (!aliveRef.current || seq !== pollSeqRef.current) return;
      setPollError(e instanceof Error ? e.message : '流量遥测获取失败');
    } finally {
      if (seq === pollSeqRef.current) {
        inFlightRef.current = false;
        if (aliveRef.current) setPollReady(true);
      }
    }
  }, []);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!active) return;
    aliveRef.current = true;
    void poll();
    const id = window.setInterval(() => {
      if (document.visibilityState === 'visible') void poll();
    }, 2500);
    return () => {
      aliveRef.current = false;
      pollSeqRef.current += 1;
      inFlightRef.current = false;
      window.clearInterval(id);
    };
  }, [active, poll]);

  const { filteredConns, matchedConnCount } = useMemo(() => {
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
    return { matchedConnCount: list.length, filteredConns: list.slice(0, 120) };
  }, [connections, connSearch, connSort]);

  const filteredLogs = useMemo(() => {
    const q = logSearch.trim().toLowerCase();
    return logs.filter(l => {
      if (logLevel !== 'ALL' && l.level !== logLevel) return false;
      if (q && !l.payload.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [logs, logLevel, logSearch]);

  const renderedLogs = useMemo(() => {
    const seen = new Map<string, number>();
    return filteredLogs
      .map(line => {
        const base = `${line.time}|${line.level}|${line.payload}`;
        const occ = seen.get(base) ?? 0;
        seen.set(base, occ + 1);
        return { key: `${base}|${occ}`, line };
      })
      .reverse();
  }, [filteredLogs]);

  const handleCloseOne = async (id: string) => {
    try {
      await proxyApi.closeConnection(id);
      setConnections(prev => prev.filter(c => c.id !== id));
      pollSeqRef.current += 1;
      inFlightRef.current = false;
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
    <section className="ef-anim-page w-full flex flex-col gap-4">
      <HeroBanner
        kicker="SECTOR 03 // LIVE TELEMETRY & LOGS"
        title="TRAFFIC // 流量监控台"
        desc="实时观测 MIHOMO 上下行速率、日/月累计流量、内存占用、活跃会话命中规则与内核运行日志。"
      />

      {!initialLoading && (!mihomoOnline || pollError) && (
        <div className="px-4 py-2.5 border border-[var(--warn)] bg-[var(--surface-2)] ef-mono text-[12px] text-[var(--warn)] flex items-center justify-between gap-2">
          <span>
            {!mihomoOnline ? 'MIHOMO 内核当前离线，连接与速率数据暂不可用。' : `遥测轮询异常：${pollError}`}
          </span>
          <Button size="sm" onClick={() => void poll()}>
            ↻ 重试
          </Button>
        </div>
      )}

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <KpiCard
          label="DOWNLINK // 实时下行"
          value={initialLoading ? '...' : fmtSpeed(down)}
          tone="default"
          sub={
            initialLoading
              ? '正在加载遥测数据'
              : stats
                ? `今日 ${fmtSize(stats.today_down)} · 本月 ${fmtSize(stats.month_down)}`
                : `会话累计 ${fmtSize(downTotal)}`
          }
        />
        <KpiCard
          label="UPLINK // 实时上行"
          value={initialLoading ? '...' : fmtSpeed(up)}
          tone="default"
          sub={
            initialLoading
              ? '正在加载遥测数据'
              : stats
                ? `今日 ${fmtSize(stats.today_up)} · 本月 ${fmtSize(stats.month_up)}`
                : `会话累计 ${fmtSize(upTotal)}`
          }
        />
        <KpiCard
          label="ACTIVE // 活跃连接"
          value={initialLoading ? '...' : String(connections.length).padStart(2, '0')}
          tone="default"
          sub={initialLoading ? '正在加载遥测数据' : `本次启动总计 ↓${fmtSize(downTotal)} / ↑${fmtSize(upTotal)}`}
        />
        <KpiCard
          label="MEMORY // 内核内存"
          value={initialLoading ? '...' : memory.inuse > 0 ? fmtSize(memory.inuse) : `${logs.length} LOGS`}
          tone="default"
          sub={initialLoading ? '正在加载遥测数据' : `日志缓冲 ${logs.length} 条 · 实时刷新中`}
        />
      </div>

      <Panel
        idx="01"
        title="CONNECTIONS // 活跃连接列表"
        tag={initialLoading ? '...' : `${matchedConnCount} / ${connections.length}`}
        tagTone={initialLoading ? '' : connections.length > 0 ? 'ok' : ''}
      >
        <div className="flex flex-col gap-3">
          <div className="flex items-center gap-2.5 flex-wrap">
            <SearchBar
              value={connSearch}
              onChange={setConnSearch}
              placeholder="按目标域名、IP、链路或命中规则筛选"
            />

            <OptionGroup
              size="md"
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

            <div
              key={`conn-${connSearch}|${connSort}`}
              className="ef-anim-fade transition-opacity duration-150"
            >
              {initialLoading ? (
                <div className="py-8 text-center text-[12.5px] text-[var(--text-3)]">正在加载连接数据...</div>
              ) : filteredConns.length === 0 ? (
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
          </div>
        </Panel>

        <Panel idx="02" title="KERNEL LOGS // MIHOMO 运行日志" tag={initialLoading ? '...' : `${filteredLogs.length} LINES`}>
          <div className="flex flex-col gap-3">
            {/* Row 1: SearchBar (flex-1) + 清空日志 (36px) */}
            <div className="flex items-center gap-2.5 flex-wrap">
              <SearchBar
                value={logSearch}
                onChange={setLogSearch}
                placeholder="搜索日志关键词..."
              />

              <Button size="md" onClick={() => void handleClearLogs()}>
                清空日志
              </Button>
            </div>

            {/* Row 2: Log-level filters left + 重置筛选 flush-right (32px) */}
            <div className="flex items-center justify-between gap-2.5 flex-wrap">
              <OptionGroup
                size="sm"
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
                className="ml-auto !px-2.5"
                disabled={!logFilterActive}
                onClick={() => {
                  setLogLevel('ALL');
                  setLogSearch('');
                }}
              >
                重置筛选
              </Button>
            </div>

            <div
              key={`logs-${logLevel}|${logSearch}`}
              className="ef-anim-fade transition-opacity duration-150 p-3 border border-[var(--border-strong)] bg-[var(--surface)] ef-mono text-[11.5px] leading-relaxed max-h-[340px] overflow-y-auto flex flex-col gap-1"
            >
              {initialLoading ? (
                <div className="text-[var(--text-3)] py-4 text-center">正在加载内核日志...</div>
              ) : renderedLogs.length === 0 ? (
                <div className="text-[var(--text-3)] py-4 text-center">暂无日志记录。</div>
              ) : (
                renderedLogs.map(({ key, line: l }) => (
                  <div key={key} className="break-all">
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
    </section>
  );
}
