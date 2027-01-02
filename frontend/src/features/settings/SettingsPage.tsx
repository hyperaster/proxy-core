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

function normalizeUiSettings(next: UiSettings): {
  ui: UiSettings;
  rawToken: string | null;
  rawMailPassword: string | null;
} {
  const token = next.ntfy_token || '';
  const rawToken = !token || token === NTFY_TOKEN_MASK ? null : token;
  const mailPw = next.mail_password || '';
  const rawMailPassword = !mailPw || mailPw === NTFY_TOKEN_MASK ? null : mailPw;
  return {
    ui: {
      ...next,
      ntfy_token: token ? NTFY_TOKEN_MASK : '',
      mail_password: mailPw ? NTFY_TOKEN_MASK : '',
      notify_channel: next.notify_channel === 'email' ? 'email' : 'ntfy',
      mail_security:
        next.mail_security === 'starttls' || next.mail_security === 'ssl' ? next.mail_security : 'none',
    },
    rawToken,
    rawMailPassword,
  };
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
  const [failoverProbeIntervalDraft, setFailoverProbeIntervalDraft] = useState('15');
  const [failoverMaxFailsDraft, setFailoverMaxFailsDraft] = useState('2');
  const [expiryDaysDraft, setExpiryDaysDraft] = useState('7');
  const [trafficPctDraft, setTrafficPctDraft] = useState('85');
  const [showAdvancedMail, setShowAdvancedMail] = useState(false);
  const [ui, setUi] = useState<UiSettings | null>(null);
  const [savedUi, setSavedUi] = useState<UiSettings | null>(null);
  const [proc, setProc] = useState<ProcessStatus | null>(null);
  const [mihomoOnline, setMihomoOnline] = useState<boolean>(false);
  const [fetchedGroups, setFetchedGroups] = useState<string[]>([]);
  const [savingSettings, setSavingSettings] = useState(false);
  const [testingNtfy, setTestingNtfy] = useState(false);
  const [initialLoading, setInitialLoading] = useState(true);
  const rawTokenRef = useRef<string | null>(null);
  const rawMailPasswordRef = useRef<string | null>(null);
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
      setFailoverProbeIntervalDraft(String(st.ui.failover_probe_interval ?? 15));
      setFailoverMaxFailsDraft(String(st.ui.failover_max_fails ?? 2));
      setExpiryDaysDraft(String(st.ui.expiry_alert_days ?? 7));
      setTrafficPctDraft(String(st.ui.traffic_alert_pct ?? 85));
      rawTokenRef.current = normalizedUi.rawToken;
      rawMailPasswordRef.current = normalizedUi.rawMailPassword;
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
      failoverProbeIntervalDraft !== String(savedUi.failover_probe_interval ?? 15) ||
      failoverMaxFailsDraft !== String(savedUi.failover_max_fails ?? 2) ||
      expiryDaysDraft !== String(savedUi.expiry_alert_days ?? 7) ||
      trafficPctDraft !== String(savedUi.traffic_alert_pct ?? 85) ||
      JSON.stringify(core) !== JSON.stringify(savedCore) ||
      JSON.stringify(ui) !== JSON.stringify(savedUi)
    );
  }, [
    core,
    savedCore,
    ui,
    savedUi,
    mixedPortDraft,
    testIntervalDraft,
    failoverProbeIntervalDraft,
    failoverMaxFailsDraft,
    expiryDaysDraft,
    trafficPctDraft,
  ]);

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
    const probeTrim = failoverProbeIntervalDraft.trim();
    const probeNum = Number(probeTrim);
    if (!probeTrim || !Number.isInteger(probeNum) || probeNum < 10 || probeNum > 120) {
      toast('活跃节点探测间隔必须为 10-120 之间的整数（秒）');
      return;
    }
    const maxFailsTrim = failoverMaxFailsDraft.trim();
    const maxFailsNum = Number(maxFailsTrim);
    if (!maxFailsTrim || !Number.isInteger(maxFailsNum) || maxFailsNum < 1 || maxFailsNum > 5) {
      toast('连续超时触发切换次数必须为 1-5 之间的整数');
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
    const activeChannel = ui.notify_channel === 'email' ? 'email' : 'ntfy';
    if (ui.ntfy_enabled) {
      if (activeChannel === 'email') {
        if (!ui.mail_to?.trim()) {
          toast('启用邮件通知前请填写通知接收邮箱');
          return;
        }
        if (!ui.mail_relay_env_configured && !ui.mail_relay_host?.trim()) {
          toast('启用邮件通知前请填写中继 / SMTP 地址');
          return;
        }
      } else {
        if (!ui.ntfy_topic.trim()) {
          toast('启用 NTFY 通知前请填写推送目标话题');
          return;
        }
        if (!ui.ntfy_host.trim() && !ui.ntfy_base.trim()) {
          toast('启用 NTFY 通知前请至少填写一个服务地址（内网直连或公网备用）');
          return;
        }
      }
    }
    setSavingSettings(true);
    try {
      const { log_level: _omitLogLevel, ...coreRest } = core;
      const nextCorePayload: Partial<CoreSettings> = { ...coreRest, mixed_port: portNum };
      const outgoingToken =
        ui.ntfy_token === NTFY_TOKEN_MASK ? (rawTokenRef.current ?? NTFY_TOKEN_MASK) : ui.ntfy_token;
      const outgoingMailPassword =
        ui.mail_password === NTFY_TOKEN_MASK
          ? (rawMailPasswordRef.current ?? NTFY_TOKEN_MASK)
          : (ui.mail_password ?? '');
      const {
        mail_relay_env_configured: _omitRelayEnv,
        mail_from_env_configured: _omitFromEnv,
        mail_has_password: _omitHasPw,
        ...uiRest
      } = ui;
      const nextUiPayload: UiSettings = {
        ...uiRest,
        ntfy_token: outgoingToken,
        mail_password: outgoingMailPassword,
        test_interval: ivNum,
        failover_probe_interval: probeNum,
        failover_max_fails: maxFailsNum,
        expiry_alert_days: expDays,
        traffic_alert_pct: trPct,
      };
      const res = await proxyApi.saveSettings({ core: nextCorePayload, ui: nextUiPayload });
      const normalizedUi = normalizeUiSettings(res.ui);
      setCore(res.core);
      setSavedCore(res.core);
      setMixedPortDraft(String(res.core.mixed_port));
      setTestIntervalDraft(String(res.ui.test_interval || 300));
      setFailoverProbeIntervalDraft(String(res.ui.failover_probe_interval ?? 15));
      setFailoverMaxFailsDraft(String(res.ui.failover_max_fails ?? 2));
      setExpiryDaysDraft(String(res.ui.expiry_alert_days ?? 7));
      setTrafficPctDraft(String(res.ui.traffic_alert_pct ?? 85));
      rawTokenRef.current = normalizedUi.rawToken;
      rawMailPasswordRef.current = normalizedUi.rawMailPassword;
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
    const activeChannel = ui.notify_channel === 'email' ? 'email' : 'ntfy';
    if (activeChannel === 'email') {
      if (!ui.mail_to?.trim()) {
        toast('请填写通知接收邮箱');
        return;
      }
      if (!ui.mail_relay_env_configured && !ui.mail_relay_host?.trim()) {
        toast('请填写中继 / SMTP 地址');
        return;
      }
      const mailPwForTest =
        ui.mail_password === NTFY_TOKEN_MASK
          ? (rawMailPasswordRef.current ?? NTFY_TOKEN_MASK)
          : (ui.mail_password ?? '');
      setTestingNtfy(true);
      try {
        const res = await proxyApi.testNtfy({
          ntfy_enabled: true,
          notify_channel: 'email',
          mail_to: ui.mail_to,
          mail_relay_host: ui.mail_relay_host,
          mail_from: ui.mail_from,
          mail_security: ui.mail_security || 'none',
          mail_username: ui.mail_username,
          mail_password: mailPwForTest,
          mail_subject_prefix: ui.mail_subject_prefix,
        });
        toast(res.message || '测试邮件已发送');
      } catch (e) {
        toast(e instanceof Error ? e.message : String(e));
      } finally {
        setTestingNtfy(false);
      }
      return;
    }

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
        notify_channel: 'ntfy',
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

                <PrefRow
                  title="主动故障转移看门狗"
                  desc={
                    <>
                      <div>开启：持续探测智能优选组当前节点，连续超时自动秒级切走</div>
                      <div>关闭：仅依赖内核定时测速周期切换</div>
                    </>
                  }
                  control={
                    <Switch
                      checked={ui.failover_watchdog_enabled ?? true}
                      onCheckedChange={v => setUi({ ...ui, failover_watchdog_enabled: v })}
                    />
                  }
                />
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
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
                  hint="单位为秒，保存后同步至全部智能优选与均衡策略组。"
                />
                <Field
                  label="活跃节点探测间隔 (秒)"
                  type="number"
                  value={failoverProbeIntervalDraft}
                  onChange={e => setFailoverProbeIntervalDraft(e.target.value)}
                  hint="看门狗健康检查周期，范围 10-120 秒。"
                />
                <Field
                  label="连续超时触发切换次数"
                  type="number"
                  value={failoverMaxFailsDraft}
                  onChange={e => setFailoverMaxFailsDraft(e.target.value)}
                  hint="连续探测失败达到该次数后立即切走，范围 1-5。"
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

          {/* X1: Alerting & Subscription Patrol */}
          <Panel
            idx="02"
            title="ALERTS // 通知告警设置"
            tag={
              ui.ntfy_enabled
                ? ui.notify_channel === 'email'
                  ? 'EMAIL ON'
                  : 'NTFY ON'
                : 'DISABLED'
            }
            tagTone={ui.ntfy_enabled ? 'ok' : ''}
          >
            <div className="flex flex-col gap-4">
              <div className="flex items-center justify-between gap-3 flex-wrap p-3 border border-[var(--border)] bg-[var(--surface-2)]">
                <div className="flex flex-col gap-0.5">
                  <span className="text-[12.5px] font-bold text-[var(--text)]">通知推送渠道</span>
                  <span className="text-[11.5px] text-[var(--text-3)]">
                    选择内核异常、节点熔断及订阅临期/流量超限时的告警投递方式。
                  </span>
                </div>
                <OptionGroup
                  size="md"
                  value={ui.notify_channel === 'email' ? 'email' : 'ntfy'}
                  onChange={v => setUi({ ...ui, notify_channel: v as 'ntfy' | 'email' })}
                  options={[
                    { value: 'ntfy', label: 'NTFY 推送' },
                    { value: 'email', label: '邮件转发' },
                  ]}
                />
              </div>

              <PrefRow
                title="启用通知推送"
                desc={
                  <>
                    <div>开启：内核异常、空节点、订阅临期或流量超阈值时推送告警</div>
                    <div>关闭：不主动推送告警通知</div>
                  </>
                }
                control={
                  <Switch
                    checked={Boolean(ui.ntfy_enabled)}
                    onCheckedChange={v => setUi({ ...ui, ntfy_enabled: v })}
                  />
                }
              />

              {ui.notify_channel === 'email' ? (
                <div className="ef-anim-fade flex flex-col gap-3">
                  {ui.mail_relay_env_configured && (
                    <div className="flex items-center gap-2 flex-wrap px-3 py-2 border border-[var(--ok)] bg-[var(--surface-2)]">
                      <span className="ef-mono text-[11px] font-extrabold text-[var(--ok)]">
                        RELAY READY // 已接入内网邮件中继
                      </span>
                      <span className="text-[11.5px] text-[var(--text-3)]">
                        已通过环境变量预设邮件中继，填写接收邮箱即可使用。
                      </span>
                    </div>
                  )}

                  <div
                    className={`grid grid-cols-1 ${ui.mail_relay_env_configured ? '' : 'md:grid-cols-2'} gap-3`}
                  >
                    <Field
                      label="通知接收邮箱"
                      required
                      value={ui.mail_to || ''}
                      onChange={e => setUi({ ...ui, mail_to: e.target.value })}
                      placeholder="alerts@example.com"
                      hint="接收告警邮件的目标邮箱地址，多个邮箱可用英文逗号分隔。"
                    />
                    {!ui.mail_relay_env_configured && (
                      <Field
                        label="中继 / SMTP 地址"
                        required
                        value={ui.mail_relay_host || ''}
                        onChange={e => setUi({ ...ui, mail_relay_host: e.target.value })}
                        placeholder="postfix-host:587"
                        hint="格式为 host:port，内网无认证中继通常为 25 或 587 端口。"
                      />
                    )}
                  </div>

                  <div className="border border-[var(--border)] bg-[var(--surface-2)]">
                    <button
                      type="button"
                      onClick={() => setShowAdvancedMail(prev => !prev)}
                      className="w-full px-3 py-2 flex items-center justify-between gap-2 text-left cursor-pointer hover:bg-[var(--surface-3)]"
                    >
                      <span className="ef-mono text-[11.5px] font-bold text-[var(--text-2)]">
                        高级 SMTP 选项
                      </span>
                      <span className="ef-mono text-[11px] text-[var(--text-3)]">
                        {showAdvancedMail ? '▲ 收起' : '▼ 展开'}
                      </span>
                    </button>

                    {showAdvancedMail && (
                      <div className="ef-anim-fade p-3 border-t border-[var(--border)] flex flex-col gap-3">
                        <div className="flex flex-col gap-1.5">
                          <label className="text-[12.5px] font-bold text-[var(--text)]">加密模式</label>
                          <OptionGroup
                            value={ui.mail_security || 'none'}
                            onChange={v =>
                              setUi({ ...ui, mail_security: v as 'none' | 'starttls' | 'ssl' })
                            }
                            options={[
                              { value: 'none', label: '无加密（内网中继）' },
                              { value: 'starttls', label: 'STARTTLS' },
                              { value: 'ssl', label: 'SSL/TLS' },
                            ]}
                          />
                        </div>

                        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                          {ui.mail_relay_env_configured && (
                            <Field
                              label="中继地址覆盖"
                              optional
                              value={ui.mail_relay_host || ''}
                              onChange={e => setUi({ ...ui, mail_relay_host: e.target.value })}
                              placeholder="postfix-host:587"
                              hint="留空则使用环境变量预设的内网中继。"
                            />
                          )}
                          <Field
                            label="自定义发件人"
                            optional
                            value={ui.mail_from || ''}
                            onChange={e => setUi({ ...ui, mail_from: e.target.value })}
                            placeholder="noreply@example.com"
                            hint={
                              ui.mail_from_env_configured
                                ? '环境变量已预设发件人，留空将沿用默认发件人。'
                                : '留空则由中继或默认发件人自动补全。'
                            }
                          />
                          <Field
                            label="SMTP 账号"
                            optional
                            value={ui.mail_username || ''}
                            onChange={e => setUi({ ...ui, mail_username: e.target.value })}
                            hint="仅在外部 SMTP 服务器要求认证时填写。"
                          />
                          <Field
                            label="SMTP 密码"
                            optional
                            passwordToggle
                            value={ui.mail_password || ''}
                            onChange={e => setUi({ ...ui, mail_password: e.target.value })}
                            hint="已配置的密码以 ******** 掩码显示，未改动保存时保留原值；清空保存将移除密码。"
                          />
                          <Field
                            label="主题前缀"
                            optional
                            value={ui.mail_subject_prefix || ''}
                            onChange={e => setUi({ ...ui, mail_subject_prefix: e.target.value })}
                            placeholder="[PROXY HUB]"
                            hint="附加在告警邮件标题最前方的标识前缀。"
                          />
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              ) : (
                <div className="ef-anim-fade grid grid-cols-1 md:grid-cols-2 gap-3">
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
                </div>
              )}

              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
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
                      (ui.notify_channel === 'email'
                        ? !ui.mail_to?.trim() ||
                          (!ui.mail_relay_env_configured && !ui.mail_relay_host?.trim())
                        : !ui.ntfy_topic.trim() || (!ui.ntfy_host.trim() && !ui.ntfy_base.trim()))
                    }
                  >
                    {testingNtfy
                      ? '发送中...'
                      : ui.notify_channel === 'email'
                        ? '发送测试邮件'
                        : '发送测试通知'}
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
