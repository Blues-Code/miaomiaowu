import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '../shared/palette.css';
import './styles/tokens.css';
import './styles/layout.css';
import './styles/pages.css';
import { startMotion } from '../shared/motion';
import { PanelApp } from './PanelApp';

startMotion();

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <PanelApp />
    </StrictMode>,
  );
}
