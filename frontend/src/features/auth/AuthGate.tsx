import { useEffect, useState } from 'react';
import { proxyApi } from '../../api/client';
import type { AuthMeResponse } from '../../api/types';
import { Button, Field, useToast } from '../../components/endfield';
import type { ThemeMode } from '../../hooks/useTheme';

interface AuthGateProps {
  mode: 'setup' | 'login';
  theme?: ThemeMode;
  onAuthed: (me: AuthMeResponse) => void;
}

export function AuthGate({ mode, theme = 'dark', onAuthed }: AuthGateProps) {
  const { toast } = useToast();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [password2, setPassword2] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setUsername('');
    setPassword('');
    setPassword2('');
    setErr('');
    setBusy(false);
  }, [mode]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr('');
    const trimmed = username.trim();
    if (!trimmed) {
      setErr('请输入账号');
      return;
    }
    if (/\s/.test(trimmed) || trimmed.length > 48) {
      setErr('账号不可包含空格且不超过 48 个字符');
      return;
    }
    if (!password) {
      setErr('请输入密码');
      return;
    }
    if (mode === 'setup' && password.length < 6) {
      setErr('登录密码长度不少于 6 位字符');
      return;
    }
    if (mode === 'setup' && password !== password2) {
      setErr('两次输入的密码不一致');
      return;
    }
    setBusy(true);
    try {
      if (mode === 'setup') {
        const res = await proxyApi.authSetup(trimmed, password);
        toast('管理员账号创建成功');
        onAuthed({ user: res.user });
      } else {
        const res = await proxyApi.authLogin(trimmed, password);
        onAuthed({ user: res.user });
      }
    } catch (e2) {
      setErr(e2 instanceof Error ? e2.message : String(e2));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="ef-anim-fade fixed inset-0 z-[250] bg-[var(--bg)] grid place-items-center p-5 overflow-y-auto">
      <div className="ef-anim-modal w-full max-w-[430px] bg-[var(--surface)] border border-[var(--border-strong)] border-t-4 border-t-[var(--accent-ui)] shadow-[0_24px_60px_rgba(0,0,0,0.45)]">
        <div className="ef-prts-mask relative px-6 py-5 bg-[var(--panel-head-bg)] text-[var(--panel-head-fg)] border-b border-[var(--panel-head-border)] overflow-hidden">
          <div className="relative z-[1] flex items-center gap-3.5">
            <img
              src={theme === 'light' ? '/icons/icon-light-256.png' : '/icons/icon-dark-256.png'}
              alt="PROXY HUB"
              width={48}
              height={48}
              className="w-[46px] h-[46px] shrink-0 object-cover border border-white/25"
            />
            <div className="min-w-0">
              <div className="ef-mono text-[10.5px] font-bold tracking-[0.12em] opacity-75">
                {mode === 'setup' ? 'FIRST-BOOT // 终端初始化' : 'ACCESS GATE // 身份认证'}
              </div>
              <h1 className="mt-0.5 mb-0.5 text-[22px] font-extrabold tracking-[0.08em]">PROXY HUB</h1>
              <p className="m-0 text-[12px] opacity-78">
                {mode === 'setup' ? '创建首个管理员账号以完成网关控制台初始化。' : 'ENDFIELD MULTI-PORT MIHOMO GATEWAY'}
              </p>
            </div>
          </div>
        </div>

        <form onSubmit={handleSubmit} className="p-6 flex flex-col gap-4">
          <Field
            label={mode === 'setup' ? '管理员账号' : '登录账号'}
            allowAutofill
            value={username}
            onChange={e => setUsername(e.target.value)}
            autoComplete="username"
            hint={mode === 'setup' ? '不含空格的管理员登录名。' : undefined}
            required
            autoFocus
          />
          <Field
            label={mode === 'setup' ? '管理员密码' : '登录密码'}
            allowAutofill
            passwordToggle
            value={password}
            onChange={e => setPassword(e.target.value)}
            autoComplete={mode === 'setup' ? 'new-password' : 'current-password'}
            minLength={mode === 'setup' ? 6 : undefined}
            hint={mode === 'setup' ? '登录密码长度不少于 6 位字符。' : undefined}
            required
          />
          {mode === 'setup' && (
            <Field
              label="确认密码"
              allowAutofill
              passwordToggle
              value={password2}
              onChange={e => setPassword2(e.target.value)}
              autoComplete="new-password"
              minLength={6}
              required
            />
          )}
          {err && <div className="ef-telemetry err">{err}</div>}
          <Button type="submit" variant="accent" disabled={busy} className="w-full">
            {busy ? '提交中...' : mode === 'setup' ? 'INITIALIZE // 完成初始化' : 'LOGIN // 登录系统'}
          </Button>
        </form>
      </div>
    </div>
  );
}
