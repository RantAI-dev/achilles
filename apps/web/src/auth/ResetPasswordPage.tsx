import { useState, type FormEvent } from 'react';
import { isApiError } from '../api/errors';
import type { AppRuntime } from '../api/runtime';
import { Button } from '../components/ui/button';
import { confirmPasswordReset } from './authApi';
import { AuthCardLayout, AuthField, AuthFormError } from './AuthCardLayout';
import { formatRateLimitMessage, mapFieldErrors } from './authErrors';

export interface ResetPasswordPageProps {
  runtime: AppRuntime;
  navigate: (to: string) => void;
  token: string;
}

export function ResetPasswordPage({ runtime, navigate, token }: ResetPasswordPageProps) {
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<{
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
      await confirmPasswordReset(runtime.router.auth, { token, password });
      navigate('/login?reset=1');
    } catch (err) {
      if (isApiError(err)) {
        if (err.code === 'rate_limited') {
          setFormError(formatRateLimitMessage(err.retryAfterSeconds));
        } else if (err.code === 'invalid_request') {
          const mapped = mapFieldErrors(err, ['/token', '/password']);
          const hasFieldError = Boolean(mapped['/token'] || mapped['/password']);
          if (mapped['/token']) {
            setFormError('This reset link is not valid or has expired.');
          }
          if (mapped['/password']) {
            setFieldErrors({ password: mapped['/password'] });
          }
          if (!hasFieldError) {
            setFormError('Could not change the password. Try again.');
          }
        } else {
          setFormError('Could not change the password. Try again.');
        }
      } else {
        setFormError('Could not change the password. Try again.');
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <AuthCardLayout title="Choose a new password">
      <form onSubmit={handleSubmit} className="space-y-4" noValidate>
        <AuthFormError>{formError}</AuthFormError>

        <AuthField
          id="reset-password"
          label="New password"
          type="password"
          value={password}
          onChange={setPassword}
          error={fieldErrors.password}
          autoComplete="new-password"
          autoFocus
        />

        <AuthField
          id="reset-confirm-password"
          label="Confirm password"
          type="password"
          value={confirmPassword}
          onChange={setConfirmPassword}
          error={fieldErrors.confirmPassword}
          autoComplete="new-password"
        />

        <Button type="submit" className="w-full" disabled={submitting}>
          Change password
        </Button>
      </form>
    </AuthCardLayout>
  );
}
