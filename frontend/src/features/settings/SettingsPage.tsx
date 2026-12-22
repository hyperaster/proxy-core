import { useCallback, useEffect, useMemo, useState } from 'react';
import { proxyApi } from '../../api/client';
import type { BackupItem, CoreSettings, ProcessStatus, UiSettings, UserInfo } from '../../api/types';
import { Button, Field, HeroBanner, OptionGroup, Panel, PrefRow, Switch, useDialog, useToast } from '../../components/endfield';

interface SettingsPageProps {
  user: UserInfo;
  onRefreshOverview: () => Promise<void>;
  onUserUpdated: (u: UserInfo) => void;
  onLogout: () => void;
}

export function SettingsPage({ user, onRefreshOverview, onUserUpdated, onLogout }: SettingsPageProps) {
  const { toast } = useToast();
  const { confirm } = useDialog();

  const [core, setCore] = useState<CoreSettings | null>(null);
  const [savedCore, setSavedCore] = useState<CoreSettings | null>(null);
  const [ui, setUi] = useState<UiSettings | null>(null);
  const [savedUi, setSavedUi] = useState<UiSettings | null>(null);
  const [proc, setProc] = useState<ProcessStatus | null>(null);
  const [backups, setBackups] = useState<BackupItem[]>([]);
  const [rawYaml, setRawYaml] = useState('');
  const [rawDirty, setRawDirty] = useState(false);
  const [savingSettings, setSavingSettings] = useState(false);
  const [savingRaw, setSavingRaw] = useState(false);

  // Admin account password
  const [curPw, setCurPw] = useState('');
  const [newPw, setNewPw] = useState('');

  const loadAll = useCallback(async () => {
    try {
      const [st, raw] = await Promise.all([proxyApi.getSettings(), proxyApi.getRawConfig()]);
      setCore(st.core);
      setSavedCore(st.core);
      setUi(st.ui);
      setSavedUi(st.ui);
      setProc(st.process);
      setBackups(st.backups || []);
      setRawYaml(raw.raw || '');
      setRawDirty(false);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    }
  }, [toast]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const settingsDirty = useMemo(() => {
    if (!core || !savedCore || !ui || !savedUi) return false;
    return JSON.stringify(core) !== JSON.stringify(savedCore) || JSON.stringify(ui) !== JSON.stringify(savedUi);
  }, [core, savedCore, ui, savedUi]);

  // Warn before closing tab with unsaved settings or raw YAML edits
  useEffect(() => {
    if (!settingsDirty && !rawDirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [settingsDirty, rawDirty]);

  const handleSaveSettings = async () => {
    if (!core || !ui) return;
    setSavingSettings(true);
    try {
      await proxyApi.saveSettings({ core, ui });
      toast('核心参数与控制台偏好已保存');
      await Promise.all([loadAll(), onRefreshOverview()]);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setSavingSettings(false);
    }
  };

  const handleSaveRaw = async () => {
    setSavingRaw(true);
    try {
      const res = await proxyApi.saveRawConfig(rawYaml);
      setBackups(res.backups || []);
      setRawDirty(false);
      toast(res.reload?.reloaded ? 'config.yaml 已保存并热重载生效' : 'config.yaml 已保存');
      await onRefreshOverview();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setSavingRaw(false);
    }
  };

  const handleRestore = async (b: BackupItem) => {
    const ok = await confirm({
      title: `恢复历史备份「${b.name}」`,
      message: '当前配置将先自动备份，随后回滚为选中的历史快照并触发热重载。',
      confirmLabel: '确认恢复',
      danger: true,
    });
    if (!ok) return;
    try {
      await proxyApi.restoreBackup(b.name);
      toast(`已恢复备份 ${b.name}`);
      await Promise.all([loadAll(), onRefreshOverview()]);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    }
  };

  const handleRestartCore = async () => {
    const ok = await confirm({
      title: '重启 mihomo 内核进程',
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

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const res = await proxyApi.changePassword(curPw, newPw);
      setCurPw('');
      setNewPw('');
      onUserUpdated(res.user);
      toast('密码已更新，其余旧会话已自动失效');
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <section className="ef-anim-page w-full flex flex-col gap-4">
      <HeroBanner
        kicker="SECTOR 04 // SYSTEM & CORE CONTROL"
        title="SYSTEM // 核心与系统设置"
        desc="调整 mihomo 全局网络参数、配置复制代理地址的主机名、编辑原始 YAML 与管理员账号安全。"
        actions={
          <>
            {proc?.managed && (
              <Button variant="outline" onClick={() => void handleRestartCore()}>
                ↻ 重启 mihomo 内核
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

      {core && ui && (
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
                title="日志级别"
                desc="控制 mihomo 内核输出日志的详细程度。"
                control={
                  <OptionGroup
                    value={core.log_level}
                    onChange={v => setCore({ ...core, log_level: v as CoreSettings['log_level'] })}
                    options={[
                      { value: 'info', label: 'INFO' },
                      { value: 'warning', label: 'WARN' },
                      { value: 'error', label: 'ERROR' },
                      { value: 'debug', label: 'DEBUG' },
                    ]}
                  />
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
                    <div>开启：保存策略组或入站端口后自动通知 mihomo 即时生效。</div>
                    <div>关闭：仅写入 config.yaml，需手动触发重载。</div>
                  </>
                }
                control={<Switch checked={ui.auto_reload} onCheckedChange={v => setUi({ ...ui, auto_reload: v })} />}
              />

              <PrefRow
                title="统一延迟测试（Unified Delay）"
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

            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              <Field
                label="MIXED PORT // 默认混合端口"
                type="number"
                value={String(core.mixed_port)}
                onChange={e => setCore({ ...core, mixed_port: Number(e.target.value) || 7890 })}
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
            </div>

            <div className="flex items-center justify-between gap-2 flex-wrap">
              <span className="ef-mono text-[11px] text-[var(--text-3)]">
                {settingsDirty ? '存在未保存的参数修改。' : '当前运行参数已同步。'}
              </span>
              <Button variant="accent" onClick={() => void handleSaveSettings()} disabled={savingSettings}>
                {savingSettings ? '保存中...' : settingsDirty ? '保存参数并应用 · 有未保存改动' : '保存参数并应用'}
              </Button>
            </div>
          </div>
        </Panel>
      )}

      <Panel
        idx="02"
        title="CONFIG.YAML // 原始配置与历史快照"
        tag={rawDirty ? 'UNSAVED' : `${backups.length} BACKUPS`}
        tagTone={rawDirty ? 'warn' : ''}
      >
        <div className="flex flex-col gap-3">
          <textarea
            className="ef-input w-full ef-mono text-[12px] leading-relaxed min-h-[280px] resize-y"
            value={rawYaml}
            onChange={e => {
              setRawYaml(e.target.value);
              setRawDirty(true);
            }}
            spellCheck={false}
          />
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <span className="text-[12px] text-[var(--text-3)]">
              保存前将自动校验 YAML 语法与端口冲突，并留存历史快照。
            </span>
            <Button variant="accent" onClick={() => void handleSaveRaw()} disabled={savingRaw}>
              {savingRaw ? '校验并保存...' : rawDirty ? '保存原始配置并热重载 · 有未保存改动' : '保存原始配置并热重载'}
            </Button>
          </div>

          {backups.length > 0 && (
            <div className="pt-3 border-t border-[var(--border)] flex flex-col gap-2">
              <div className="ef-mono text-[11px] font-bold text-[var(--text-3)]">AUTO BACKUPS // 最近快照</div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                {backups.slice(0, 6).map(b => (
                  <div
                    key={b.name}
                    className="px-3 py-2 border border-[var(--border)] bg-[var(--surface-2)] flex items-center justify-between gap-2"
                  >
                    <div className="min-w-0">
                      <div className="ef-mono text-[11.5px] font-bold text-[var(--text)] truncate">{b.name}</div>
                      <div className="ef-mono text-[10.5px] text-[var(--text-3)]">
                        {b.modified_at} · {b.size} B
                      </div>
                    </div>
                    <Button size="sm" onClick={() => void handleRestore(b)}>
                      恢复
                    </Button>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </Panel>

      <Panel
        idx="03"
        title="ACCOUNT // 管理员账号安全"
        tag={`${user.username} · ADMIN`}
        tagTone="ok"
      >
        <div className="flex flex-col gap-2.5">
          <div className="text-[13px] font-extrabold text-[var(--text)] border-l-[3px] border-l-[var(--accent-ui)] pl-2.5">
            修改管理员密码
          </div>
          <form onSubmit={handleChangePassword} className="grid grid-cols-1 md:grid-cols-3 gap-3 items-end">
            <Field
              label="当前密码"
              passwordToggle
              autoComplete="current-password"
              value={curPw}
              onChange={e => setCurPw(e.target.value)}
              required
            />
            <Field
              label="新密码（至少 6 位）"
              passwordToggle
              autoComplete="new-password"
              value={newPw}
              onChange={e => setNewPw(e.target.value)}
              minLength={6}
              required
            />
            <div>
              <Button type="submit" variant="accent">
                保存新密码
              </Button>
            </div>
          </form>
        </div>
      </Panel>
    </section>
  );
}
