import { useState, type FormEvent, type ReactNode } from 'react';
import { isApiError } from '../api/errors';
import type { AppRuntime } from '../api/runtime';
import { Button } from '../components/ui/button';
import { acceptInvite } from './authApi';
import { AuthCardLayout, AuthField, AuthFormError } from './AuthCardLayout';
import { formatRateLimitMessage, mapFieldErrors } from './authErrors';

export interface InvitePageProps {
  runtime: AppRuntime;
  navigate: (to: string) => void;
  token: string;
}

export function InvitePage({ runtime, navigate, token }: InvitePageProps) {
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<ReactNode>(null);
  const [fieldErrors, setFieldErrors] = useState<{
    displayName?: string;
    password?: string;
    confirmPassword?: string;
  }>({});

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (submitting) return;
    setFormError(null);
    setFieldErrors({});

    if (password !== confirmPassword) {
      setFieldErrors({ confirmPassword: 'Passwords do not match.' });
      return;
    }

    setSubmitting(true);
    try {
      const trimmedName = displayName.trim();
      await acceptInvite(runtime.router.auth, {
        token,
        password,
        ...(trimmedName ? { displayName: trimmedName } : {}),
      });
      navigate('/');
    } catch (err) {
      if (isApiError(err)) {
        if (err.status === 409 || err.code === 'conflict') {
          setFormError(
            <div className="space-y-1">
              <p>This invite was already used. Sign in instead.</p>
              <a
                href="/login"
                onClick={(event) => {
                  event.preventDefault();
                  navigate('/login');
                }}
                className="inline-block font-medium underline underline-offset-2 hover:opacity-80"
              >
                Go to sign in
              </a>
            </div>
          );
        } else if (err.code === 'rate_limited') {
          setFormError(formatRateLimitMessage(err.retryAfterSeconds));
        } else if (err.code === 'invalid_request') {
          const mapped = mapFieldErrors(err, ['/token', '/password', '/displayName']);
          const hasFieldError = Boolean(
            mapped['/token'] || mapped['/password'] || mapped['/displayName']
          );
          if (mapped['/token']) {
            setFormError('This invite link is not valid or has expired.');
          }
          if (mapped['/password'] || mapped['/displayName']) {
            setFieldErrors({
              password: mapped['/password'],
              displayName: mapped['/displayName'],
            });
          }
          if (!hasFieldError) {
            setFormError('Could not accept the invite. Try again.');
          }
        } else {
          setFormError('Could not accept the invite. Try again.');
        }
      } else {
        setFormError('Could not accept the invite. Try again.');
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <AuthCardLayout title="Accept your invite">
      <form onSubmit={handleSubmit} className="space-y-4" noValidate>
        <AuthFormError>{formError}</AuthFormError>

        <AuthField
          id="invite-display-name"
          label="Name (optional)"
          type="text"
          value={displayName}
          onChange={setDisplayName}
          error={fieldErrors.displayName}
          autoComplete="name"
          autoFocus
        />

        <AuthField
          id="invite-password"
          label="Password"
          type="password"
          value={password}
          onChange={setPassword}
          error={fieldErrors.password}
          autoComplete="new-password"
        />

        <AuthField
          id="invite-confirm-password"
          label="Confirm password"
          type="password"
          value={confirmPassword}
          onChange={setConfirmPassword}
          error={fieldErrors.confirmPassword}
          autoComplete="new-password"
        />

        <Button type="submit" className="w-full" disabled={submitting}>
          Accept invite
        </Button>
      </form>
    </AuthCardLayout>
  );
}
