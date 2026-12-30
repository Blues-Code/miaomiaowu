import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '../shared/palette.css';
import './styles.css';
import { PopoverApp } from './PopoverApp';

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <PopoverApp />
    </StrictMode>,
  );
}
