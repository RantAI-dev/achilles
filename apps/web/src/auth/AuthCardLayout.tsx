import type { ReactNode } from 'react';
import { cn } from '../lib/cn';

export function AuthCardLayout({
  title,
  children,
  footer,
}: {
  title: string;
  children: ReactNode;
  footer?: ReactNode;
}) {
  return (
    <div className="min-h-screen w-full flex flex-col items-center justify-center bg-background text-foreground px-4 py-8">
      <div className="w-full max-w-[360px] space-y-6">
        <div className="flex items-center justify-center gap-2">
          <span className="inline-flex h-7 w-7 items-center justify-center rounded-md bg-primary text-primary-foreground text-xs font-bold tracking-tight">
            A
          </span>
          <span className="text-base font-semibold tracking-tight text-foreground">Achilles</span>
        </div>

        <div className="rounded-xl border border-border bg-card text-card-foreground shadow-sm p-6 space-y-5">
          <h1 className="text-lg font-semibold tracking-tight text-foreground">{title}</h1>
          {children}
        </div>

        {footer}
      </div>
    </div>
  );
}

export function AuthFormError({ children }: { children?: ReactNode }) {
  if (!children) return null;
  return (
    <div
      role="alert"
      className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
    >
      {children}
    </div>
  );
}

export function AuthField({
  id,
  label,
  type = 'text',
  value,
  onChange,
  error,
  autoComplete,
  placeholder,
  autoFocus,
  disabled,
}: {
  id: string;
  label: string;
  type?: 'text' | 'email' | 'password';
  value: string;
  onChange: (value: string) => void;
  error?: string;
  autoComplete?: string;
  placeholder?: string;
  autoFocus?: boolean;
  disabled?: boolean;
}) {
  const errorId = `${id}-error`;
  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className="text-xs font-medium text-foreground block">
        {label}
      </label>
      <input
        id={id}
        type={type}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        autoComplete={autoComplete}
        placeholder={placeholder}
        autoFocus={autoFocus}
        disabled={disabled}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? errorId : undefined}
        className={cn(
          'w-full h-9 rounded-md border bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground',
          'focus:outline-none focus:ring-2 transition-[border-color,box-shadow] duration-150',
          error
            ? 'border-destructive focus:border-destructive focus:ring-destructive/15'
            : 'border-input focus:border-primary focus:ring-primary/10'
        )}
      />
      {error && (
        <p id={errorId} className="text-xs text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
