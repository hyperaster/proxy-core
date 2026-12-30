import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { proxyApi } from '../../api/client';
import type { CoreSettings, ProcessStatus, UiSettings } from '../../api/types';
import {
  Button,
  Dropdown,
  Field,
  HeroBanner,
  KpiCard,
  OptionGroup,
  Panel,
  PrefRow,
  Switch,
  useDialog,
  useToast,
  type DropdownOption,
} from '../../components/endfield';

interface SettingsPageProps {
  groupNames?: string[];
  liveMihomoOnline?: boolean | null;
  liveProcess?: ProcessStatus | null;
  onRefreshOverview: () => Promise<void>;
  onDirtyChange?: (dirty: boolean) => void;
}

const NTFY_TOKEN_MASK = '********';

function normalizeUiSettings(next: UiSettings): { ui: UiSettings; rawToken: string | null } {
  const token = next.ntfy_token || '';
  if (!token || token === NTFY_TOKEN_MASK) {
    return {
      ui: { ...next, ntfy_token: token === NTFY_TOKEN_MASK ? NTFY_TOKEN_MASK : '' },
      rawToken: null,
    };
  }
  return { ui: { ...next, ntfy_token: NTFY_TOKEN_MASK }, rawToken: token };
}

function fmtUptime(sec: number): string {
  if (!sec || sec <= 0) return '0S';
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d > 0) return `${d}D ${h}H`;
  if (h > 0) return `${h}H ${m}M`;
  if (m > 0) return `${m}M`;
  return `${sec}S`;
}

export function SettingsPage({
  groupNames = [],
  liveMihomoOnline,
  liveProcess,
  onRefreshOverview,
  onDirtyChange,
}: SettingsPageProps) {
  const { toast } = useToast();
  const { confirm } = useDialog();

  const [core, setCore] = useState<CoreSettings | null>(null);
  const [savedCore, setSavedCore] = useState<CoreSettings | null>(null);
  const [mixedPortDraft, setMixedPortDraft] = useState('7890');
  const [testIntervalDraft, setTestIntervalDraft] = useState('300');
  const [expiryDaysDraft, setExpiryDaysDraft] = useState('7');
  const [trafficPctDraft, setTrafficPctDraft] = useState('85');
  const [ui, setUi] = useState<UiSettings | null>(null);
  const [savedUi, setSavedUi] = useState<UiSettings | null>(null);
  const [proc, setProc] = useState<ProcessStatus | null>(null);
  const [mihomoOnline, setMihomoOnline] = useState<boolean>(false);
  const [fetchedGroups, setFetchedGroups] = useState<string[]>([]);
  const [savingSettings, setSavingSettings] = useState(false);
  const [testingNtfy, setTestingNtfy] = useState(false);
  const [initialLoading, setInitialLoading] = useState(true);
  const rawTokenRef = useRef<string | null>(null);
  const restartTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (restartTimerRef.current !== null) {
        window.clearTimeout(restartTimerRef.current);
        restartTimerRef.current = null;
      }
    };
  }, []);

  const loadAll = useCallback(async () => {
    try {
      const st = await proxyApi.getSettings();
      const normalizedUi = normalizeUiSettings(st.ui);
      setCore(st.core);
      setSavedCore(st.core);
      setMixedPortDraft(String(st.core.mixed_port));
      setTestIntervalDraft(String(st.ui.test_interval || 300));
      setExpiryDaysDraft(String(st.ui.expiry_alert_days ?? 7));
      setTrafficPctDraft(String(st.ui.traffic_alert_pct ?? 85));
      rawTokenRef.current = normalizedUi.rawToken;
      setUi(normalizedUi.ui);
      setSavedUi(normalizedUi.ui);
      setProc(st.process);
      setMihomoOnline(Boolean(st.mihomo_online));
      if (Array.isArray(st.group_names)) {
        setFetchedGroups(st.group_names);
      }
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setInitialLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  useEffect(() => {
    if (liveMihomoOnline !== undefined && liveMihomoOnline !== null) {
      setMihomoOnline(Boolean(liveMihomoOnline));
    }
    if (liveProcess) setProc(liveProcess);
  }, [liveMihomoOnline, liveProcess]);

  const effectiveGroupNames = useMemo(() => {
    if (groupNames.length > 0) return Array.from(new Set(groupNames));
    return Array.from(new Set(fetchedGroups));
  }, [fetchedGroups, groupNames]);

  const defaultTargetOptions = useMemo<DropdownOption[]>(() => {
    const opts: DropdownOption[] = effectiveGroupNames.map(g => ({
      value: g,
      label: g,
      sub: '策略组',
    }));
    opts.push({
      value: 'DIRECT',
      label: 'DIRECT',
      sub: '全部直连',
    });
    opts.push({
      value: 'REJECT',
      label: 'REJECT',
      sub: '全部拒绝',
    });
    if (core?.default_target && !opts.some(o => o.value === core.default_target)) {
      opts.unshift({
        value: core.default_target,
        label: core.default_target,
      });
    }
    return opts;
  }, [effectiveGroupNames, core?.default_target]);

  const settingsDirty = useMemo(() => {
    if (!core || !savedCore || !ui || !savedUi) return false;
    return (
      mixedPortDraft !== String(savedCore.mixed_port) ||
      testIntervalDraft !== String(savedUi.test_interval || 300) ||
      expiryDaysDraft !== String(savedUi.expiry_alert_days ?? 7) ||
      trafficPctDraft !== String(savedUi.traffic_alert_pct ?? 85) ||
      JSON.stringify(core) !== JSON.stringify(savedCore) ||
      JSON.stringify(ui) !== JSON.stringify(savedUi)
    );
  }, [core, savedCore, ui, savedUi, mixedPortDraft, testIntervalDraft, expiryDaysDraft, trafficPctDraft]);

  useEffect(() => {
    onDirtyChange?.(settingsDirty);
  }, [settingsDirty, onDirtyChange]);

  useEffect(() => {
    return () => {
      onDirtyChange?.(false);
    };
  }, [onDirtyChange]);

  useEffect(() => {
    if (!settingsDirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [settingsDirty]);

  const handleSaveSettings = async () => {
    if (!core || !ui) return;
    const portTrim = mixedPortDraft.trim();
    const portNum = Number(portTrim);
    if (!portTrim || !Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      toast('默认混合端口必须为 1-65535 之间的整数');
      return;
    }
    const ivTrim = testIntervalDraft.trim();
    const ivNum = Number(ivTrim);
    if (!ivTrim || !Number.isInteger(ivNum) || ivNum < 30 || ivNum > 86400) {
      toast('测速间隔必须为 30-86400 之间的整数（秒）');
      return;
    }
    const expDays = Number(expiryDaysDraft.trim());
    if (!Number.isInteger(expDays) || expDays < 1 || expDays > 90) {
      toast('到期预警天数必须为 1-90 之间的整数');
      return;
    }
    const trPct = Number(trafficPctDraft.trim());
    if (!Number.isInteger(trPct) || trPct < 50 || trPct > 99) {
      toast('流量告警阈值必须为 50-99 之间的整数（%）');
      return;
    }
    if (ui.ntfy_enabled && !ui.ntfy_topic.trim()) {
      toast('启用 NTFY 通知前请填写推送目标话题');
      return;
    }
    if (ui.ntfy_enabled && !ui.ntfy_host.trim() && !ui.ntfy_base.trim()) {
      toast('启用 NTFY 通知前请至少填写一个服务地址（内网直连或公网备用）');
      return;
    }
    setSavingSettings(true);
    try {
      const { log_level: _omitLogLevel, ...coreRest } = core;
      const nextCorePayload: Partial<CoreSettings> = { ...coreRest, mixed_port: portNum };
      const outgoingToken =
        ui.ntfy_token === NTFY_TOKEN_MASK ? (rawTokenRef.current ?? NTFY_TOKEN_MASK) : ui.ntfy_token;
      const nextUiPayload: UiSettings = {
        ...ui,
        ntfy_token: outgoingToken,
        test_interval: ivNum,
        expiry_alert_days: expDays,
        traffic_alert_pct: trPct,
      };
      const res = await proxyApi.saveSettings({ core: nextCorePayload, ui: nextUiPayload });
      const normalizedUi = normalizeUiSettings(res.ui);
      setCore(res.core);
      setSavedCore(res.core);
      setMixedPortDraft(String(res.core.mixed_port));
      setTestIntervalDraft(String(res.ui.test_interval || 300));
      setExpiryDaysDraft(String(res.ui.expiry_alert_days ?? 7));
      setTrafficPctDraft(String(res.ui.traffic_alert_pct ?? 85));
      rawTokenRef.current = normalizedUi.rawToken;
      setUi(normalizedUi.ui);
      setSavedUi(normalizedUi.ui);
      if (res.reload && !res.reload.reloaded && res.reload.error) {
        toast(`参数已保存，但热重载失败：${res.reload.error}`);
      } else if (res.reload?.reason === 'auto_reload_disabled') {
        toast('参数已保存（自动热重载已关闭）');
      } else if (res.reload?.reason === 'mihomo_offline') {
        toast('参数已保存（内核当前离线，待上线后生效）');
      } else {
        toast('核心参数与告警偏好已保存');
      }
      await onRefreshOverview();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setSavingSettings(false);
    }
  };

  const handleTestNtfy = async () => {
    if (!ui) return;
    if (!ui.ntfy_topic.trim()) {
      toast('请填写推送目标话题');
      return;
    }
    if (!ui.ntfy_host.trim() && !ui.ntfy_base.trim()) {
      toast('请至少填写一个服务地址（内网直连或公网备用）');
      return;
    }
    const tokenForTest =
      ui.ntfy_token === NTFY_TOKEN_MASK ? (rawTokenRef.current ?? NTFY_TOKEN_MASK) : ui.ntfy_token;
    setTestingNtfy(true);
    try {
      const res = await proxyApi.testNtfy({
        ntfy_enabled: true,
        ntfy_host: ui.ntfy_host,
        ntfy_base: ui.ntfy_base,
        ntfy_token: tokenForTest,
        ntfy_topic: ui.ntfy_topic,
      });
      toast(res.message || '测试通知已发送');
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setTestingNtfy(false);
    }
  };

  const handleRestartCore = async () => {
    const ok = await confirm({
      title: '重启 MIHOMO 内核进程',
      message: settingsDirty
        ? '重启将短暂中断代理连接（约 1-2 秒），且当前存在未保存的系统设置改动，重启后未保存的改动将丢失，确认继续？'
        : '重启过程将短暂中断正在进行的代理连接（约 1-2 秒），确认继续？',
      confirmLabel: settingsDirty ? '放弃改动并重启' : '确认重启',
      danger: true,
    });
    if (!ok) return;
    try {
      await proxyApi.restartCore();
      toast('已下发内核重启指令');
      if (restartTimerRef.current !== null) window.clearTimeout(restartTimerRef.current);
      restartTimerRef.current = window.setTimeout(() => {
        restartTimerRef.current = null;
        void Promise.all([loadAll(), onRefreshOverview()]);
      }, 2000);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    }
  };

  const restarts = proc?.restarts ?? 0;

  return (
    <section className="ef-anim-page w-full flex flex-col gap-4">
      <HeroBanner
        kicker="SECTOR 04 // SYSTEM & CORE CONTROL"
        title="SETTINGS // 系统设置"
        desc="统一管理内核分流参数、外部展示地址、测速探测与 NTFY 通知推送。"
        actions={
          proc?.managed ? (
            <Button variant="outline" onClick={() => void handleRestartCore()}>
              ↻ 重启 MIHOMO 内核
            </Button>
          ) : undefined
        }
      />

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <KpiCard
          label="CORE // 内核健康"
          value={
            initialLoading
              ? '...'
              : mihomoOnline
                ? 'ONLINE'
                : proc?.running
                  ? 'STARTING'
                  : 'OFFLINE'
          }
          tone={initialLoading ? 'default' : mihomoOnline ? 'ok' : proc?.running ? 'default' : 'danger'}
          sub={
            initialLoading
              ? '正在加载内核状态'
              : proc?.running
                ? `PID ${proc.pid} · 运行 ${fmtUptime(proc.uptime_sec)}${restarts > 0 ? ` · 重启 ${restarts} 次` : ''}`
                : 'MIHOMO 守护进程未运行'
          }
        />
        <KpiCard
          label="MODE // 分流模式"
          value={initialLoading ? '...' : (core?.mode || 'rule').toUpperCase()}
          tone="default"
          sub={core?.cn_direct ? '中国大陆直连已启用' : '全流量按默认出口分流'}
        />
        <KpiCard
          label="PORT // 混合端口"
          value={initialLoading ? '...' : (core?.mixed_port ?? '—')}
          tone="default"
          sub="全局 HTTP / SOCKS5 入口"
        />
        <KpiCard
          label="ALERTS // NTFY 巡检"
          value={initialLoading ? '...' : ui?.ntfy_enabled ? 'ENABLED' : 'OFF'}
          tone={ui?.ntfy_enabled ? 'ok' : 'default'}
          sub={settingsDirty ? '存在未保存的配置改动' : '内核崩毁 / 订阅到期 / 流量阈值'}
        />
      </div>

      {initialLoading && (
        <div className="py-12 text-center ef-mono text-[12px] text-[var(--text-3)]">正在加载系统设置...</div>
      )}

      {core && ui && (
        <>
          <Panel
            idx="01"
            title="RUNTIME // 内核运行参数"
            tag={settingsDirty ? 'UNSAVED' : mihomoOnline ? (proc?.pid ? `PID ${proc.pid}` : 'ONLINE') : 'OFFLINE'}
            tagTone={settingsDirty ? 'warn' : mihomoOnline ? 'ok' : ''}
          >
            <div className="flex flex-col gap-4">
              <div className="grid grid-cols-1 xl:grid-cols-2 gap-3">
                <PrefRow
                  title="流量分流模式"
                  desc="控制内核默认的全局流量路由策略。"
                  control={
                    <OptionGroup
                      value={core.mode}
                      onChange={v => setCore({ ...core, mode: v as CoreSettings['mode'] })}
                      options={[
                        { value: 'rule', label: '规则分流' },
                        { value: 'global', label: '全局代理' },
                        { value: 'direct', label: '全局直连' },
                      ]}
                    />
                  }
                />

                <PrefRow
                  title="大陆地址直连"
                  desc={
                    <>
                      <div>开启：混合端口访问中国大陆地址自动直连</div>
                      <div>关闭：全部流量走默认出口</div>
                    </>
                  }
                  control={
                    <Switch
                      checked={Boolean(core.cn_direct)}
                      onCheckedChange={v =>
                        setCore({
                          ...core,
                          cn_direct: v,
                          ...(v && core.mode !== 'rule' ? { mode: 'rule' } : {}),
                        })
                      }
                    />
                  }
                />

                <PrefRow
                  title="全局默认出口"
                  desc="指定混合端口未命中分流规则时的默认出口策略组。"
                  control={
                    <div className="w-full sm:w-[220px]">
                      <Dropdown
                        options={defaultTargetOptions}
                        value={core.default_target || 'DIRECT'}
                        onChange={v => setCore({ ...core, default_target: v })}
                      />
                    </div>
                  }
                />

                <PrefRow
                  title="局域网接入"
                  desc={
                    <>
                      <div>开启：允许局域网内其他终端接入本机代理端口</div>
                      <div>关闭：仅限本机访问代理端口</div>
                    </>
                  }
                  control={<Switch checked={core.allow_lan} onCheckedChange={v => setCore({ ...core, allow_lan: v })} />}
                />

                <PrefRow
                  title="变更自动重载"
                  desc={
                    <>
                      <div>开启：保存配置后自动触发内核热重载</div>
                      <div>关闭：仅写入配置文件</div>
                    </>
                  }
                  control={<Switch checked={ui.auto_reload} onCheckedChange={v => setUi({ ...ui, auto_reload: v })} />}
                />

                <PrefRow
                  title="统一延迟测试"
                  desc={
                    <>
                      <div>开启：启用握手去抖后的真实延迟测算</div>
                      <div>关闭：采用单次建连耗时</div>
                    </>
                  }
                  control={
                    <Switch checked={core.unified_delay} onCheckedChange={v => setCore({ ...core, unified_delay: v })} />
                  }
                />

                <PrefRow
                  title="并发连接建连"
                  desc={
                    <>
                      <div>开启：向目标域名的全部解析地址并发建连并择优通信</div>
                      <div>关闭：按解析顺序建立单一连接</div>
                    </>
                  }
                  control={
                    <Switch
                      checked={core.tcp_concurrent}
                      onCheckedChange={v => setCore({ ...core, tcp_concurrent: v })}
                    />
                  }
                />
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-3">
                <Field
                  label="默认混合端口"
                  type="number"
                  value={mixedPortDraft}
                  onChange={e => setMixedPortDraft(e.target.value)}
                  hint="HTTP 与 SOCKS5 统一代理入口端口。"
                />
                <Field
                  label="外部展示主机"
                  optional
                  value={ui.display_host}
                  onChange={e => setUi({ ...ui, display_host: e.target.value })}
                  hint="复制代理地址时使用的主机名，留空自动跟随当前访问地址。"
                />
                <Field
                  label="测速探测地址"
                  value={ui.test_url}
                  onChange={e => setUi({ ...ui, test_url: e.target.value })}
                  hint="节点延迟检测使用的目标探测接口。"
                />
                <Field
                  label="自动测速周期"
                  type="number"
                  value={testIntervalDraft}
                  onChange={e => setTestIntervalDraft(e.target.value)}
                  hint="单位为秒，保存后同步至全部自动测速与容灾策略组。"
                />
              </div>

              <div className="pt-3 border-t border-[var(--border)] flex items-center justify-between gap-2 flex-wrap">
                {settingsDirty ? (
                  <span className="ef-mono text-[11px] font-bold text-[var(--warn)]">存在未保存修改</span>
                ) : (
                  <span className="ef-mono text-[11px] text-[var(--text-3)]">配置已同步</span>
                )}
                <div className="flex items-center gap-2 flex-wrap">
                  <Button variant="accent" onClick={() => void handleSaveSettings()} disabled={savingSettings}>
                    {savingSettings ? '保存中...' : 'APPLY // 保存'}
                  </Button>
                </div>
              </div>
            </div>
          </Panel>

          {/* X1: NTFY Alerting & Subscription Patrol */}
          <Panel
            idx="02"
            title="NTFY // 通知推送设置"
            tag={ui.ntfy_enabled ? 'ENABLED' : 'DISABLED'}
            tagTone={ui.ntfy_enabled ? 'ok' : ''}
          >
            <div className="flex flex-col gap-4">
              <PrefRow
                title="启用通知推送"
                desc={
                  <>
                    <div>开启：内核异常、空节点、订阅临期或流量超阈值时推送告警卡片</div>
                    <div>关闭：不推送 NTFY 通知</div>
                  </>
                }
                control={
                  <Switch
                    checked={Boolean(ui.ntfy_enabled)}
                    onCheckedChange={v => setUi({ ...ui, ntfy_enabled: v })}
                  />
                }
              />

              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <Field
                  label="内网直连地址"
                  value={ui.ntfy_host}
                  onChange={e => setUi({ ...ui, ntfy_host: e.target.value })}
                  hint="同网络环境下优先使用的推送服务地址。"
                />
                <Field
                  label="公网备用地址"
                  optional
                  value={ui.ntfy_base}
                  onChange={e => setUi({ ...ui, ntfy_base: e.target.value })}
                  hint="内网不可达时使用的外部回退地址。"
                />
                <Field
                  label="推送目标话题"
                  value={ui.ntfy_topic}
                  onChange={e => setUi({ ...ui, ntfy_topic: e.target.value })}
                  hint="不含空格的订阅主题名称。"
                />
                <Field
                  label="访问鉴权令牌"
                  optional
                  passwordToggle
                  value={ui.ntfy_token}
                  onChange={e => setUi({ ...ui, ntfy_token: e.target.value })}
                  hint="服务端启用访问控制时填写。已配置的令牌以 ******** 掩码显示，未改动保存时保留原值；如需更换请清空后输入新令牌，清空保存将移除鉴权。"
                />
                <Field
                  label="到期预警天数"
                  type="number"
                  value={expiryDaysDraft}
                  onChange={e => setExpiryDaysDraft(e.target.value)}
                  hint="订阅剩余天数不高于该值时每日推送提醒。"
                />
                <Field
                  label="流量预警阈值"
                  type="number"
                  value={trafficPctDraft}
                  onChange={e => setTrafficPctDraft(e.target.value)}
                  hint="单位为百分比，已用流量达到阈值时触发告警。"
                />
              </div>

              <div className="pt-3 border-t border-[var(--border)] flex items-center justify-between gap-2 flex-wrap">
                {settingsDirty ? (
                  <span className="ef-mono text-[11px] font-bold text-[var(--warn)]">存在未保存修改</span>
                ) : (
                  <span className="ef-mono text-[11px] text-[var(--text-3)]">配置已同步</span>
                )}
                <div className="flex items-center gap-2 flex-wrap">
                  <Button
                    variant="outline"
                    onClick={() => void handleTestNtfy()}
                    disabled={
                      testingNtfy ||
                      !ui.ntfy_topic.trim() ||
                      (!ui.ntfy_host.trim() && !ui.ntfy_base.trim())
                    }
                  >
                    {testingNtfy ? '发送中...' : '发送测试通知'}
                  </Button>
                  <Button variant="accent" onClick={() => void handleSaveSettings()} disabled={savingSettings}>
                    {savingSettings ? '保存中...' : 'APPLY // 保存'}
                  </Button>
                </div>
              </div>
            </div>
          </Panel>
        </>
      )}
    </section>
  );
}
