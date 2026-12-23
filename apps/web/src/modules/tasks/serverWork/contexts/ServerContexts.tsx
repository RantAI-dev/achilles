import { useAccess } from '../../../../api/AccessProvider';
import { useServerNavigation } from '../navigation';
import type { ServerContextsProps } from '../contract';
import { DirectoryView } from './DirectoryView';
import { PortfolioView } from './PortfolioView';
import { RosterView } from './RosterView';
import { SettingsView } from './SettingsView';
import { TeamView } from './TeamView';
import { ErrorState } from './shared';

export function ServerContexts(props: ServerContextsProps) {
  const access = useAccess();
  const { scope } = useServerNavigation();
  if (access.route('tasks') !== 'api') {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto p-4 md:p-6">
        <ErrorState
          denied
          message="Work context surfaces are available only on the server API transport."
        />
      </div>
    );
  }
  switch (props.view) {
    case 'portfolio':
      return <PortfolioView key={scope} open={props.open} />;
    case 'directory':
      return <DirectoryView key={scope} open={props.open} />;
    case 'team':
      return <TeamView key={scope} {...props} />;
    case 'settings':
      return <SettingsView key={scope} {...props} />;
    case 'roster':
      return <RosterView key={scope} {...props} />;
    default:
      return null;
  }
}
