import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import './look-soft.css';
import App from './App';
import { demoRuntime } from './api/demoRuntime';

// Here and not in the runtime, so a test that boots the demo door sees only the fixtures.
demoRuntime?.showExampleFiles?.();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>
);
