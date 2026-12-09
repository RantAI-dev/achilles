import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import './look-soft.css';
import App from './App';
import { applyLook } from './lib/look';

applyLook();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>
);
