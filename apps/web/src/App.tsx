import { demoRuntime } from './api/demoRuntime';
import { AchillesShell } from './components/layout/AchillesShell';
import { TooltipProvider } from './components/ui/tooltip';
import { AchillesProvider } from './store/AchillesContext';

// S3 replaces this with the session gate; until then an api-only build has no workspace to show.
export function App() {
  if (!demoRuntime) {
    return <p className="p-6 text-sm text-muted-foreground">Sign-in is not wired yet.</p>;
  }
  return (
    <AchillesProvider dataSource={demoRuntime.seedDataSource}>
      <TooltipProvider delay={350} closeDelay={80}>
        <AchillesShell />
      </TooltipProvider>
    </AchillesProvider>
  );
}

export default App;
