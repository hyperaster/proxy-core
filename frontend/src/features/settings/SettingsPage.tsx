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
  const { confirm, prompt } = useDialog();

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

  // Password & accounts
  const [curPw, setCurPw] = useState('');
  const [newPw, setNewPw] = useState('');
  const [users, setUsers] = useState<UserInfo[]>([]);
  const [newUserName, setNewUserName] = useState('');
  const [newUserPw, setNewUserPw] = useState('');
  const [newUserRole, setNewUserRole] = useState<'member' | 'admin'>('member');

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
      if (user.is_admin) {
        const ures = await proxyApi.listUsers();
        setUsers(ures.users || []);
      }
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    }
  }, [toast, user.is_admin]);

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

  const handleCreateUser = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await proxyApi.createUser(newUserName.trim(), newUserPw, newUserRole === 'admin');
      setNewUserName('');
      setNewUserPw('');
      setNewUserRole('member');
      toast('账号已创建');
      await loadAll();
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err));
    }
  };

  const handleResetUserPassword = async (u: UserInfo) => {
    const nextPwd = await prompt({
      title: `重置账号「${u.username}」密码`,
      message: '密码长度不少于 6 位字符，重置后该账号旧会话将立即失效。',
      label: 'NEW PASSWORD // 新密码',
      password: true,
      confirmLabel: '确认重置',
      validate: v => (v.length < 6 ? '密码长度至少为 6 位' : null),
    });
    if (!nextPwd) return;
    try {
      await proxyApi.updateUser(u.id, { password: nextPwd });
      toast(`已重置账号 ${u.username} 的登录密码`);
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeleteUser = async (u: UserInfo) => {
    const ok = await confirm({
      title: `删除账号「${u.username}」`,
      message: '删除后该账号将无法继续登录控制台，操作不可恢复。',
      confirmLabel: '确认删除',
      danger: true,
    });
    if (!ok) return;
    try {
      await proxyApi.deleteUser(u.id);
      toast(`已删除账号 ${u.username}`);
      await loadAll();
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <section className="ef-anim-page w-full flex flex-col gap-4">
      <HeroBanner
        kicker="SECTOR 04 // CORE & SECURITY"
        title="SETTINGS // 核心设置与配置"
        desc="调整 mihomo 全局网络参数、配置复制代理地址的主机名、直接编辑原始 YAML 或管理控制台账号。"
        actions={
          <>
            {user.is_admin && proc?.managed && (
              <Button variant="danger" onClick={() => void handleRestartCore()}>
                重启 mihomo 内核
              </Button>
            )}
            <Button variant="outline" onClick={onLogout}>
              退出登录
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
                {savingSettings ? '保存中...' : settingsDirty ? '保存参数并应用 *' : '保存参数并应用'}
              </Button>
            </div>
          </div>
        </Panel>
      )}

      {user.is_admin && (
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
                {savingRaw ? '校验并保存...' : rawDirty ? '保存原始配置并热重载 *' : '保存原始配置并热重载'}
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
      )}

      <Panel
        idx="03"
        title="SECURITY // 账号与访问安全"
        tag={user.is_admin ? 'ADMIN' : 'OPERATOR'}
        tagTone="ok"
      >
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-5">
          <form onSubmit={handleChangePassword} className="flex flex-col gap-3">
            <div className="ef-mono text-[11.5px] font-bold text-[var(--text-2)]">PASSWORD // 修改当前账号密码</div>
            <Field
              label="CURRENT PASSWORD // 当前密码"
              passwordToggle
              value={curPw}
              onChange={e => setCurPw(e.target.value)}
              required
            />
            <Field
              label="NEW PASSWORD // 新密码"
              passwordToggle
              value={newPw}
              onChange={e => setNewPw(e.target.value)}
              minLength={6}
              hint="密码长度不少于 6 位字符。"
              required
            />
            <div>
              <Button type="submit" variant="accent">
                更新登录密码
              </Button>
            </div>
          </form>

          {user.is_admin && (
            <div className="flex flex-col gap-3">
              <div className="ef-mono text-[11.5px] font-bold text-[var(--text-2)]">ACCOUNTS // 控制台账号列表</div>
              <div className="flex flex-col gap-1.5">
                {users.map(u => (
                  <div
                    key={u.id}
                    className="px-3 py-2 border border-[var(--border)] bg-[var(--surface-2)] flex items-center justify-between gap-2 flex-wrap"
                  >
                    <div className="flex items-center gap-2">
                      <span className="text-[13px] font-bold text-[var(--text)]">{u.username}</span>
                      <span className={`ef-tag ${u.is_admin ? 'accent' : ''}`}>
                        {u.is_admin ? 'ADMIN' : 'MEMBER'}
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <Button size="sm" onClick={() => void handleResetUserPassword(u)}>
                        重置密码
                      </Button>
                      {u.id !== user.id && (
                        <Button size="sm" variant="danger" onClick={() => void handleDeleteUser(u)}>
                          删除
                        </Button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
              <form onSubmit={handleCreateUser} className="pt-3 border-t border-[var(--border)] flex flex-col gap-2.5">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <Field
                    label="NEW USER // 新增账号"
                    value={newUserName}
                    onChange={e => setNewUserName(e.target.value)}
                    required
                  />
                  <Field
                    label="PASSWORD // 初始密码"
                    passwordToggle
                    value={newUserPw}
                    onChange={e => setNewUserPw(e.target.value)}
                    minLength={6}
                    required
                  />
                </div>
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <OptionGroup
                    value={newUserRole}
                    onChange={v => setNewUserRole(v as 'member' | 'admin')}
                    options={[
                      { value: 'member', label: '普通成员' },
                      { value: 'admin', label: '管理员' },
                    ]}
                  />
                  <Button type="submit">创建账号</Button>
                </div>
              </form>
            </div>
          )}
        </div>
      </Panel>
    </section>
  );
}
