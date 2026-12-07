import { render } from 'preact';
import { applyInitialTheme } from '../shared/theme';
import '../styles/dia-tokens.css';
import './setup.css';
import { Setup } from './Setup';

applyInitialTheme();

const rootEl = document.getElementById('root');
if (rootEl) {
  render(<Setup />, rootEl);
}
