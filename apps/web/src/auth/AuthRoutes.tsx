import type { AppRuntime } from '../api/runtime';
import { InvitePage } from './InvitePage';
import { LoginPage } from './LoginPage';
import { matchAuthRoute } from './paths';
import { ResetPasswordPage } from './ResetPasswordPage';
import { SessionGate } from './SessionGate';

export interface AuthRoutesProps {
  runtime: AppRuntime;
  navigate?: (to: string) => void;
  location?: { pathname: string; search: string };
}

const defaultNavigate = (to: string) => window.location.assign(to);

export function AuthRoutes({
  runtime,
  navigate = defaultNavigate,
  location = window.location,
}: AuthRoutesProps) {
  const matched = matchAuthRoute(location.pathname);

  if (matched?.kind === 'login') {
    return <LoginPage runtime={runtime} navigate={navigate} search={location.search} />;
  }
  if (matched?.kind === 'invite') {
    return <InvitePage runtime={runtime} navigate={navigate} token={matched.token} />;
  }
  if (matched?.kind === 'reset-password') {
    return <ResetPasswordPage runtime={runtime} navigate={navigate} token={matched.token} />;
  }

  return <SessionGate runtime={runtime} navigate={navigate} location={location} />;
}
