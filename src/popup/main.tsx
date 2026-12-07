import { render } from 'preact';
import { applyInitialTheme } from '../shared/theme';
import '../styles/dia-tokens.css';
import './popup.css';
import { Popup } from './Popup';

applyInitialTheme();

const rootEl = document.getElementById('root');
if (rootEl) {
  render(<Popup />, rootEl);
}
