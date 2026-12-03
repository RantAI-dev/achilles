import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { isApiError } from '../api/errors';
import type { AppRuntime } from '../api/runtime';
import { Button } from '../components/ui/button';
import { fetchMe, login } from './authApi';
import { AuthCardLayout, AuthField, AuthFormError } from './AuthCardLayout';
import { formatRateLimitMessage, mapFieldErrors } from './authErrors';
import { safeNextPath } from './paths';
import { ME_QUERY_KEY } from './queryClient';

export interface LoginPageProps {
  runtime: AppRuntime;
  navigate: (to: string) => void;
  search: string;
}

export function LoginPage({ runtime, navigate, search }: LoginPageProps) {
  const nextPath = safeNextPath(search);
  const resetConfirmed = new URLSearchParams(search).get('reset') === '1';

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<{ email?: string; password?: string }>({});

  const navigatedRef = useRef(false);
  const goToNext = () => {
    if (navigatedRef.current) return;
    navigatedRef.current = true;
    navigate(nextPath);
  };

  const meQuery = useQuery({
    queryKey: ME_QUERY_KEY,
    queryFn: ({ signal }) => fetchMe(runtime.router.auth, signal),
    retry: false,
    initialData: runtime.initialMe ?? undefined,
    staleTime: runtime.initialMe ? Infinity : 0,
  });

  useEffect(() => {
    if (meQuery.isSuccess) {
      goToNext();
    }
  });

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (submitting) return;
    setFormError(null);
    setFieldErrors({});
    setSubmitting(true);

    try {
      await login(runtime.router.auth, { email, password });
      goToNext();
    } catch (err) {
      if (isApiError(err)) {
        if (err.code === 'unauthenticated') {
          setFormError('Email or password is incorrect.');
        } else if (err.code === 'rate_limited') {
          setFormError(formatRateLimitMessage(err.retryAfterSeconds));
        } else if (err.code === 'invalid_request') {
          const mapped = mapFieldErrors(err, ['/email', '/password']);
          if (mapped['/email'] || mapped['/password']) {
            setFieldErrors({
              email: mapped['/email'],
              password: mapped['/password'],
            });
          } else {
            setFormError('Could not sign in. Try again.');
          }
        } else {
          setFormError('Could not sign in. Try again.');
        }
      } else {
        setFormError('Could not sign in. Try again.');
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <AuthCardLayout
      title="Sign in to Achilles"
      footer={
        <p className="text-center text-xs text-muted-foreground">
          Sign-up is by invite only. Ask an administrator for an invite link.
        </p>
      }
    >
      {resetConfirmed && (
        <div
          role="status"
          className="rounded-md border border-primary/25 bg-primary/10 px-3 py-2 text-xs text-foreground"
        >
          Password changed. Sign in with your new password.
        </div>
      )}

      <form onSubmit={handleSubmit} className="space-y-4" noValidate>
        <AuthFormError>{formError}</AuthFormError>

        <AuthField
          id="login-email"
          label="Email"
          type="email"
          value={email}
          onChange={setEmail}
          error={fieldErrors.email}
          autoComplete="email"
          autoFocus
        />

        <AuthField
          id="login-password"
          label="Password"
          type="password"
          value={password}
          onChange={setPassword}
          error={fieldErrors.password}
          autoComplete="current-password"
        />

        <Button type="submit" className="w-full" disabled={submitting}>
          Sign in
        </Button>
      </form>
    </AuthCardLayout>
  );
}
