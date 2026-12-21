'use client';

import { type FormEvent, useState } from 'react';

export function LoginForm({
  busy,
  onLogin,
}: {
  busy: boolean;
  onLogin: (login: string, password: string) => void;
}) {
  const [login, setLogin] = useState('');
  const [password, setPassword] = useState('');
  const submit = (event: FormEvent) => {
    event.preventDefault();
    onLogin(login, password);
  };
  return (
    <form onSubmit={submit}>
      <label>
        Логін
        <input
          autoComplete="username"
          required
          value={login}
          onChange={(event) => setLogin(event.target.value)}
        />
      </label>
      <label>
        Пароль
        <input
          type="password"
          autoComplete="current-password"
          required
          value={password}
          onChange={(event) => setPassword(event.target.value)}
        />
      </label>
      <button type="submit" disabled={busy}>
        Увійти
      </button>
    </form>
  );
}
