import { THEME_LOCAL_KEY } from './brand';
import type { AppTheme } from './types';

export function readCachedTheme(): AppTheme {
  try {
    return localStorage.getItem(THEME_LOCAL_KEY) === 'light' ? 'light' : 'dark';
  } catch {
    return 'dark';
  }
}

export function applyTheme(theme: AppTheme): void {
  const normalized: AppTheme = theme === 'light' ? 'light' : 'dark';
  if (typeof document !== 'undefined') {
    if (normalized === 'light') {
      document.documentElement.dataset.theme = 'light';
    } else {
      delete document.documentElement.dataset.theme;
    }
  }
  try {
    localStorage.setItem(THEME_LOCAL_KEY, normalized);
  } catch {
    // Ignore storage quota / privacy errors
  }
}

export function applyInitialTheme(): AppTheme {
  const cached = readCachedTheme();
  applyTheme(cached);
  return cached;
}
