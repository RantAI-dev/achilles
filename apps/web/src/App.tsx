import { QueryClientProvider } from '@tanstack/react-query';
import { demoRuntime } from './api/demoRuntime';
import { createAppRuntime } from './api/runtime';
import { apiConfig } from './api/runtimeConfig';
import { AuthRoutes } from './auth/AuthRoutes';
import { queryClient } from './auth/queryClient';
import { createUnauthorizedHandler } from './auth/unauthorized';
import { TooltipProvider } from './components/ui/tooltip';

const appRuntime = createAppRuntime(apiConfig, demoRuntime, {
  onUnauthorized: createUnauthorizedHandler(),
});

export function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider delay={350} closeDelay={80}>
        <AuthRoutes runtime={appRuntime} />
      </TooltipProvider>
    </QueryClientProvider>
  );
}

export default App;
