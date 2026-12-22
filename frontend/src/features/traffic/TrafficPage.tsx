import { useCallback, useEffect, useMemo, useState } from 'react';
import { proxyApi } from '../../api/client';
import type { ConnectionItem, LogLine } from '../../api/types';
import { Button, HeroBanner, KpiCard, OptionGroup, Panel, useDialog, useToast } from '../../components/endfield';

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
  const { confirm } = useDialog();

  const [up, setUp] = useState(0);
  const [down, setDown] = useState(0);
  const [upTotal, setUpTotal] = useState(0);
  const [downTotal, setDownTotal] = useState(0);
  const [connections, setConnections] = useState<ConnectionItem[]>([]);
  const [logs, setLogs] = useState<LogLine[]>([]);
  const [connSearch, setConnSearch] = useState('');
  const [logLevel, setLogLevel] = useState('ALL');

  const poll = useCallback(async () => {
    try {
      const [tr, lg] = await Promise.all([proxyApi.traffic(), proxyApi.logs(200)]);
      setUp(tr.up || 0);
      setDown(tr.down || 0);
      setUpTotal(tr.upload_total || 0);
      setDownTotal(tr.download_total || 0);
      setConnections(tr.connections || []);
      setLogs(lg.logs || []);
    } catch {}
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
    return connections
      .filter(c => {
        if (!q) return true;
        const target = `${c.metadata?.host || ''} ${c.metadata?.destinationIP || ''} ${c.chains?.join(' ') || ''} ${c.rule || ''} ${c.metadata?.sourceIP || ''}`.toLowerCase();
        return target.includes(q);
      })
      .slice(0, 120);
  }, [connections, connSearch]);

  const filteredLogs = useMemo(() => {
    if (logLevel === 'ALL') return logs;
    return logs.filter(l => l.level === logLevel);
  }, [logs, logLevel]);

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

  return (
    <section className="ef-anim-page w-full">
      <HeroBanner
        kicker="SECTOR 03 // LIVE TELEMETRY & LOGS"
        title="TRAFFIC // 连接与流量监控"
        desc="实时观测 MIHOMO 上下行速率、活跃会话链路与内核运行日志。"
        actions={
          <>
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

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 md:gap-3.5 mb-5">
        <KpiCard
          label="DOWNLINK // 实时下行"
          value={fmtSpeed(down)}
          sub={`累计 ${fmtSize(downTotal)}。`}
        />
        <KpiCard
          label="UPLINK // 实时上行"
          value={fmtSpeed(up)}
          accentGreen
          sub={`累计 ${fmtSize(upTotal)}。`}
        />
        <KpiCard
          label="ACTIVE // 活跃连接"
          value={String(connections.length).padStart(2, '0')}
          sub="当前并发代理隧道。"
        />
        <KpiCard
          label="LOGS // 日志缓冲"
          value={String(logs.length).padStart(2, '0')}
          accentGreen
          sub="内核实时输出条数。"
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
            <div className="flex items-center max-w-[420px] bg-[var(--surface)] border border-[var(--border)] focus-within:border-[var(--accent-ui)]">
              <span className="px-3 ef-mono text-[11px] font-bold text-[var(--text-3)] shrink-0">
                FILTER &gt;
              </span>
              <input
                type="text"
                className="flex-1 min-w-0 py-2 pr-2 border-0 bg-transparent text-[var(--text)] text-[13.5px] outline-none"
                value={connSearch}
                onChange={e => setConnSearch(e.target.value)}
                placeholder="按目标域名、IP、链路或规则筛选"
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

            {filteredConns.length === 0 ? (
              <div className="py-8 text-center text-[12.5px] text-[var(--text-3)]">
                {connections.length === 0 ? (
                  '当前无活跃连接。'
                ) : (
                  <div className="flex flex-col items-center gap-2">
                    <span>当前筛选无匹配连接。</span>
                    <Button size="sm" onClick={() => setConnSearch('')}>
                      重置筛选
                    </Button>
                  </div>
                )}
              </div>
            ) : (
              <div className="overflow-x-auto border border-[var(--border)]">
                <table className="w-full border-collapse text-[12px]">
                  <thead>
                    <tr className="bg-[var(--surface-2)] border-b border-[var(--border)] text-left ef-mono text-[11px] text-[var(--text-3)]">
                      <th className="py-2 px-3">目标主机</th>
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
                      return (
                        <tr
                          key={c.id}
                          className="border-b border-[var(--border)] transition-colors hover:bg-[var(--surface-2)]/60"
                        >
                          <td className="py-2 px-3 ef-mono font-bold text-[var(--text)] max-w-[260px] truncate">
                            {host}
                            {port}
                          </td>
                          <td className="py-2 px-3 text-[var(--text-2)] max-w-[240px] truncate">
                            {(c.chains || []).slice().reverse().join(' → ')}
                          </td>
                          <td className="py-2 px-3 ef-mono text-[var(--text-3)]">
                            {c.metadata?.sourceIP || '-'} · {(c.metadata?.network || '').toUpperCase()}{' '}
                            {(c.metadata?.type || '').toUpperCase()}
                          </td>
                          <td className="py-2 px-3 ef-mono text-[var(--text-2)] whitespace-nowrap">
                            ↑ {fmtSize(c.upload)} / ↓ {fmtSize(c.download)}
                          </td>
                          <td className="py-2 px-3 text-right">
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
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <OptionGroup
                value={logLevel}
                onChange={setLogLevel}
                options={[
                  { value: 'ALL', label: '全部级别' },
                  { value: 'info', label: 'INFO' },
                  { value: 'warning', label: 'WARN' },
                  { value: 'error', label: 'ERROR' },
                ]}
              />
              <Button size="sm" onClick={() => void handleClearLogs()}>
                清空日志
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
