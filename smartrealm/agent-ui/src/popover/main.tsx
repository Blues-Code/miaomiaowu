import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '../shared/palette.css';
import './styles.css';
import { startMotion } from '../shared/motion';
import { PopoverApp } from './PopoverApp';

startMotion();

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <PopoverApp />
    </StrictMode>,
  );
}
