import { useCallback, useEffect, useMemo, useState } from 'react';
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
  onRefreshOverview: () => Promise<void>;
  onLogout: () => void;
  onDirtyChange?: (dirty: boolean) => void;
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

export function SettingsPage({
  groupNames = [],
  onRefreshOverview,
  onLogout,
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

  const loadAll = useCallback(async () => {
    try {
      const st = await proxyApi.getSettings();
      setCore(st.core);
      setSavedCore(st.core);
      setMixedPortDraft(String(st.core.mixed_port));
      setTestIntervalDraft(String(st.ui.test_interval || 300));
      setExpiryDaysDraft(String(st.ui.expiry_alert_days ?? 7));
      setTrafficPctDraft(String(st.ui.traffic_alert_pct ?? 85));
      setUi(st.ui);
      setSavedUi(st.ui);
      setProc(st.process);
      setMihomoOnline(Boolean(st.mihomo_online));
      if (Array.isArray(st.group_names)) {
        setFetchedGroups(st.group_names);
      }
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    }
  }, [toast]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const effectiveGroupNames = useMemo(() => {
    const merged = new Set<string>([...fetchedGroups, ...groupNames]);
    return Array.from(merged);
  }, [fetchedGroups, groupNames]);

  const defaultTargetOptions = useMemo<DropdownOption[]>(() => {
    const opts: DropdownOption[] = effectiveGroupNames.map(g => ({
      value: g,
      label: g,
      sub: 'PROXY GROUP // 策略组',
    }));
    opts.push({
      value: 'DIRECT',
      label: 'DIRECT // 全部直连',
      sub: 'BUILTIN // 直连出口',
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
    setSavingSettings(true);
    try {
      const { log_level: _omitLogLevel, ...coreRest } = core;
      const nextCorePayload: Partial<CoreSettings> = { ...coreRest, mixed_port: portNum };
      const nextUiPayload: UiSettings = {
        ...ui,
        test_interval: ivNum,
        expiry_alert_days: expDays,
        traffic_alert_pct: trPct,
      };
      const res = await proxyApi.saveSettings({ core: nextCorePayload, ui: nextUiPayload });
      setCore(res.core);
      setSavedCore(res.core);
      setMixedPortDraft(String(res.core.mixed_port));
      setTestIntervalDraft(String(res.ui.test_interval || 300));
      setExpiryDaysDraft(String(res.ui.expiry_alert_days ?? 7));
      setTrafficPctDraft(String(res.ui.traffic_alert_pct ?? 85));
      setUi(res.ui);
      setSavedUi(res.ui);
      if (res.reload && !res.reload.reloaded && res.reload.error) {
        toast(`参数已保存，但热重载失败：${res.reload.error}`);
      } else if (res.reload?.reason === 'auto_reload_disabled') {
        toast('参数已保存（自动热重载已关闭，请手动重载）');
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
    setTestingNtfy(true);
    try {
      const res = await proxyApi.testNtfy({
        ntfy_enabled: true,
        ntfy_host: ui.ntfy_host,
        ntfy_base: ui.ntfy_base,
        ntfy_token: ui.ntfy_token,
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
      message: '重启过程将短暂中断正在进行的代理连接（约 1-2 秒），确认继续？',
      confirmLabel: '确认重启',
      danger: true,
    });
    if (!ok) return;
    try {
      await proxyApi.restartCore();
      toast('已下发内核重启指令');
      window.setTimeout(() => void Promise.all([loadAll(), onRefreshOverview()]), 2000);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    }
  };

  const restarts = proc?.restarts ?? 0;

  return (
    <section className="ef-anim-page w-full flex flex-col gap-4">
      <HeroBanner
        kicker="SECTOR 04 // SYSTEM & CORE CONTROL"
        title="SYSTEM // 核心与系统设置"
        desc="调整 MIHOMO 全局网络与分流规则参数、配置复制代理地址的主机名、测速选项与 NTFY 异常告警。"
        actions={
          <>
            {proc?.managed && (
              <Button variant="outline" onClick={() => void handleRestartCore()}>
                ↻ 重启 MIHOMO 内核
              </Button>
            )}
            <Button
              variant="danger"
              onClick={async () => {
                if (
                  await confirm({
                    title: '退出当前登录',
                    message: '退出后需重新输入账号密码才能继续使用。',
                    confirmLabel: '确认退出',
                  })
                )
                  onLogout();
              }}
            >
              退出当前登录
            </Button>
          </>
        }
      />

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <KpiCard
          label="CORE // 内核健康"
          value={mihomoOnline ? 'ONLINE' : proc?.running ? 'STARTING' : 'OFFLINE'}
          accentGreen={mihomoOnline && restarts === 0}
          valueStyle={
            !mihomoOnline
              ? { color: 'var(--danger)' }
              : restarts > 0
                ? { color: 'var(--warn)' }
                : undefined
          }
          sub={
            proc?.running
              ? `PID ${proc.pid} · 运行 ${fmtUptime(proc.uptime_sec)}${restarts > 0 ? ` · 重启 ${restarts} 次` : ''}`
              : 'MIHOMO 守护进程未运行'
          }
        />
        <KpiCard
          label="MODE // 分流模式"
          value={(core?.mode || 'rule').toUpperCase()}
          sub={core?.cn_direct ? '中国大陆直连已启用' : '全流量按默认出口分流'}
          accentGreen
        />
        <KpiCard
          label="PORT // 混合端口"
          value={core?.mixed_port ?? '—'}
          sub="全局 HTTP / SOCKS5 入口"
        />
        <KpiCard
          label="ALERTS // NTFY 巡检"
          value={ui?.ntfy_enabled ? 'ACTIVE' : 'OFF'}
          sub={settingsDirty ? '存在未保存的配置改动' : '内核崩毁 / 订阅到期 / 流量阈值'}
          accentGreen={Boolean(ui?.ntfy_enabled)}
        />
      </div>

      {core && ui && (
        <>
          <Panel
            idx="01"
            title="RUNTIME & UI // 运行参数与偏好"
            tag={settingsDirty ? 'UNSAVED' : proc?.running ? `PID ${proc.pid}` : 'CONFIG'}
            tagTone={settingsDirty ? 'warn' : proc?.running ? 'ok' : ''}
          >
            <div className="flex flex-col gap-4">
              <div className="grid grid-cols-1 xl:grid-cols-2 gap-3">
                <PrefRow
                  title="运行模式"
                  desc="控制默认流量分流策略。"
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
                  title="中国大陆地址直连"
                  desc="开启后通过全局混合端口访问中国大陆 IP 时自动直连，关闭则全部流量走下方默认出口。"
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
                  desc="控制全局混合端口（MIXED PORT）的 MATCH 兜底分流目标。"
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
                  title="允许局域网接入"
                  desc={
                    <>
                      <div>开启：允许局域网其他设备连接代理端口。</div>
                      <div>关闭：仅限本机回环地址访问。</div>
                    </>
                  }
                  control={<Switch checked={core.allow_lan} onCheckedChange={v => setCore({ ...core, allow_lan: v })} />}
                />

                <PrefRow
                  title="配置变更后自动热重载"
                  desc={
                    <>
                      <div>开启：保存策略组或入站端口后自动通知 MIHOMO 即时生效。</div>
                      <div>关闭：仅写入 CONFIG.YAML，需手动触发重载。</div>
                    </>
                  }
                  control={<Switch checked={ui.auto_reload} onCheckedChange={v => setUi({ ...ui, auto_reload: v })} />}
                />

                <PrefRow
                  title="统一延迟测试（UNIFIED DELAY）"
                  desc={
                    <>
                      <div>开启：采用握手去抖后的真实延迟数据。</div>
                      <div>关闭：使用传统单次连接耗时。</div>
                    </>
                  }
                  control={
                    <Switch checked={core.unified_delay} onCheckedChange={v => setCore({ ...core, unified_delay: v })} />
                  }
                />

                <PrefRow
                  title="TCP 并发连接"
                  desc={
                    <>
                      <div>开启：向所有解析 IP 并发建连并择优使用。</div>
                      <div>关闭：按顺序单路尝试连接。</div>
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
                  label="MIXED PORT // 默认混合端口"
                  type="number"
                  value={mixedPortDraft}
                  onChange={e => setMixedPortDraft(e.target.value)}
                />
                <Field
                  label="DISPLAY HOST // 复制代理地址的主机名"
                  value={ui.display_host}
                  onChange={e => setUi({ ...ui, display_host: e.target.value })}
                  hint="留空时自动使用当前浏览器访问的主机名或局域网地址。"
                />
                <Field
                  label="TEST URL // 测速探测地址"
                  value={ui.test_url}
                  onChange={e => setUi({ ...ui, test_url: e.target.value })}
                />
                <Field
                  label="INTERVAL // 测速间隔（秒）"
                  type="number"
                  value={testIntervalDraft}
                  onChange={e => setTestIntervalDraft(e.target.value)}
                  hint="保存后自动同步至全部自动测速、故障转移与负载均衡策略组。"
                />
              </div>
            </div>
          </Panel>

          {/* X1: NTFY Alerting & Subscription Patrol */}
          <Panel
            idx="02"
            title="NTFY ALERTS // 推送告警与订阅巡检"
            tag={ui.ntfy_enabled ? 'ENABLED' : 'DISABLED'}
            tagTone={ui.ntfy_enabled ? 'ok' : ''}
          >
            <div className="flex flex-col gap-4">
              <PrefRow
                title="启用 NTFY 异常告警与巡检通知"
                desc="在 MIHOMO 内核意外崩溃、订阅节点为空、订阅即将到期或已用流量超阈值时自动推送提醒。"
                control={
                  <Switch
                    checked={Boolean(ui.ntfy_enabled)}
                    onCheckedChange={v => setUi({ ...ui, ntfy_enabled: v })}
                  />
                }
              />

              <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
                <Field
                  label="NTFY HOST // 内网优先地址"
                  value={ui.ntfy_host}
                  onChange={e => setUi({ ...ui, ntfy_host: e.target.value })}
                  hint="选填，优先尝试推送，失败时自动回退至下方公网地址。"
                />
                <Field
                  label="NTFY BASE // 公网备用地址"
                  value={ui.ntfy_base}
                  onChange={e => setUi({ ...ui, ntfy_base: e.target.value })}
                  hint="例如 https://ntfy.sh 或自建域名。"
                />
                <Field
                  label="TOPIC // 推送主题"
                  value={ui.ntfy_topic}
                  onChange={e => setUi({ ...ui, ntfy_topic: e.target.value })}
                  hint="仅支持字母、数字及 ._ - /"
                />
                <Field
                  label="TOKEN // BEARER 访问令牌"
                  type="password"
                  value={ui.ntfy_token}
                  onChange={e => setUi({ ...ui, ntfy_token: e.target.value })}
                  hint="私有 NTFY 实例鉴权令牌（可选）。"
                />
                <Field
                  label="EXPIRY ALERT // 订阅到期预警（天）"
                  type="number"
                  value={expiryDaysDraft}
                  onChange={e => setExpiryDaysDraft(e.target.value)}
                  hint="剩余天数小于等于该值时每日推送一次。"
                />
                <Field
                  label="TRAFFIC ALERT // 流量预警阈值（%）"
                  type="number"
                  value={trafficPctDraft}
                  onChange={e => setTrafficPctDraft(e.target.value)}
                  hint="已用流量达到该百分比或 95% 时推送告警。"
                />
              </div>

              <div className="pt-3 border-t border-[var(--border)] flex items-center justify-between gap-2 flex-wrap">
                <div className="flex items-center gap-2">
                  <Button
                    variant="outline"
                    onClick={() => void handleTestNtfy()}
                    disabled={testingNtfy || !ui.ntfy_topic.trim()}
                  >
                    {testingNtfy ? '发送中...' : '✦ 发送测试通知'}
                  </Button>
                  <span className="ef-mono text-[11px] text-[var(--text-3)]">
                    {settingsDirty ? '存在未保存的参数修改。' : '当前运行参数与告警配置已同步。'}
                  </span>
                </div>
                <Button variant="accent" onClick={() => void handleSaveSettings()} disabled={savingSettings}>
                  {savingSettings ? '保存中...' : settingsDirty ? '保存全部设置并应用 · 有改动' : '保存全部设置并应用'}
                </Button>
              </div>
            </div>
          </Panel>
        </>
      )}
    </section>
  );
}
