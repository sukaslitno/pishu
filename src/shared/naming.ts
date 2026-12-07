import type { CallPlatform, ContainerFormat } from './types';

export interface FilenamePreset {
  label: string;
  template: string;
  example: string;
}

export const FILENAME_PRESETS: FilenamePreset[] = [
  {
    label: 'Название — Дата Время',
    template: '{title} — {YYYY}-{MM}-{DD} {HH}.{mm}',
    example: 'Синк по продукту — 2026-12-03 11.05',
  },
  {
    label: 'Дата Время — Название',
    template: '{YYYY}-{MM}-{DD} {HH}.{mm} — {title}',
    example: '2026-12-03 11.05 — Синк по продукту',
  },
  {
    label: 'Название (ДД.ММ.ГГГГ ЧЧ.ММ)',
    template: '{title} ({DD}.{MM}.{YYYY} {HH}.{mm})',
    example: 'Синк по продукту (03.12.2026 11.05)',
  },
];

const PLATFORM_LABELS: Record<CallPlatform, string> = {
  'google-meet': 'Google Meet',
  'kontur-tolk': 'Контур.Толк',
  'yandex-telemost': 'Яндекс.Телемост',
  zoom: 'Zoom',
  teams: 'Microsoft Teams',
  discord: 'Discord',
  jitsi: 'Jitsi Meet',
  slack: 'Slack',
  telegram: 'Telegram',
  'vk-calls': 'VK Звонки',
  'salute-jazz': 'SaluteJazz',
  web: 'Вкладка',
};

const ILLEGAL_FILENAME_CHARS_RE = /[\\/:*?"<>|\u0000-\u001F\u007F]+/g;

export function sanitizeFilenamePart(input: string, maxLen = 80): string {
  const cleaned = input
    .replace(ILLEGAL_FILENAME_CHARS_RE, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '');

  if (!cleaned) {
    return '';
  }

  if (maxLen <= 0) {
    return '';
  }

  if (cleaned.length <= maxLen) {
    return cleaned;
  }

  return cleaned.slice(0, maxLen).replace(/[.\s]+$/g, '');
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

export function formatCallFilename(options: {
  title: string;
  startedAt: number;
  template: string;
  extension: ContainerFormat;
}): string {
  const date = new Date(options.startedAt);
  const safeDate = Number.isNaN(date.getTime()) ? new Date() : date;

  const year = String(safeDate.getFullYear());
  const month = pad2(safeDate.getMonth() + 1);
  const day = pad2(safeDate.getDate());
  const hours = pad2(safeDate.getHours());
  const minutes = pad2(safeDate.getMinutes());
  const seconds = pad2(safeDate.getSeconds());

  const safeTitle = sanitizeFilenamePart(options.title, 80) || 'Запись';
  const template = options.template.trim() || FILENAME_PRESETS[0].template;

  const replaced = template
    .replace(/\{title\}/g, safeTitle)
    .replace(/\{YYYY\}/g, year)
    .replace(/\{MM\}/g, month)
    .replace(/\{DD\}/g, day)
    .replace(/\{HH\}/g, hours)
    .replace(/\{mm\}/g, minutes)
    .replace(/\{ss\}/g, seconds);

  const withoutExt = replaced.replace(/\.(mp4|webm)$/i, '');
  const baseName = sanitizeFilenamePart(withoutExt, 180) || 'Запись';
  const ext: ContainerFormat = options.extension === 'webm' ? 'webm' : 'mp4';

  return `${baseName}.${ext}`;
}

export function withCollisionSuffix(filename: string, index: number): string {
  if (index <= 1) {
    return filename;
  }

  const lastDot = filename.lastIndexOf('.');
  if (lastDot <= 0) {
    return `${filename} (${index})`;
  }

  const stem = filename.slice(0, lastDot);
  const ext = filename.slice(lastDot);
  return `${stem} (${index})${ext}`;
}

export function formatDuration(seconds: number): string {
  const totalSec = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;

  if (hrs > 0) {
    return `${hrs}:${pad2(mins)}:${pad2(secs)}`;
  }

  return `${pad2(mins)}:${pad2(secs)}`;
}

export function formatBytes(bytes: number): string {
  const safeBytes = Math.max(0, Number.isFinite(bytes) ? bytes : 0);

  if (safeBytes < 1024) {
    return `${Math.round(safeBytes)} Б`;
  }

  const kb = safeBytes / 1024;
  if (kb < 1024) {
    const formatted = kb >= 100 ? kb.toFixed(0) : kb.toFixed(1).replace(/\.0$/, '');
    return `${formatted} КБ`;
  }

  const mb = kb / 1024;
  if (mb < 1024) {
    const formatted = mb >= 100 ? mb.toFixed(0) : mb.toFixed(1).replace(/\.0$/, '');
    return `${formatted} МБ`;
  }

  const gb = mb / 1024;
  const formatted = gb.toFixed(2).replace(/\.?0+$/, '');
  return `${formatted} ГБ`;
}

export function getPlatformLabel(platform: CallPlatform): string {
  return PLATFORM_LABELS[platform] ?? 'Вкладка';
}

export function detectPlatformFromUrl(url: string): CallPlatform {
  if (!url) {
    return 'web';
  }

  let hostname = '';
  let pathname = '';

  try {
    const parsed = new URL(url);
    hostname = parsed.hostname.toLowerCase();
    pathname = parsed.pathname.toLowerCase();
  } catch {
    const lower = url.toLowerCase();
    hostname = lower.replace(/^https?:\/\//, '').split(/[/?#]/)[0] ?? '';
    pathname = lower;
  }

  if (hostname === 'meet.google.com') {
    return 'google-meet';
  }
  if (
    hostname === 'ktalk.ru' ||
    hostname.endsWith('.ktalk.ru') ||
    hostname === 'talk.kontur.ru'
  ) {
    return 'kontur-tolk';
  }
  if (/^telemost\.yandex\.[a-z.]+$/.test(hostname)) {
    return 'yandex-telemost';
  }
  if (hostname === 'zoom.us' || hostname.endsWith('.zoom.us')) {
    return 'zoom';
  }
  if (hostname === 'teams.microsoft.com' || hostname === 'teams.live.com') {
    return 'teams';
  }
  if (hostname === 'discord.com' || hostname.endsWith('.discord.com')) {
    return 'discord';
  }
  if (hostname === 'meet.jit.si' || hostname.includes('jitsi')) {
    return 'jitsi';
  }
  if (hostname === 'app.slack.com' || hostname.endsWith('.slack.com')) {
    return 'slack';
  }
  if (hostname === 'web.telegram.org') {
    return 'telegram';
  }
  if (
    hostname === 'calls.vk.com' ||
    ((hostname === 'vk.com' || hostname.endsWith('.vk.com')) &&
      pathname.startsWith('/call'))
  ) {
    return 'vk-calls';
  }
  if (
    hostname === 'jazz.sber.ru' ||
    hostname === 'salutejazz.ru' ||
    hostname.endsWith('.salutejazz.ru')
  ) {
    return 'salute-jazz';
  }

  return 'web';
}

const PLATFORM_TITLE_PATTERNS: RegExp[] = [
  /^Meet\s*[–—-]\s*/i,
  /^Google Meet\s*[–—-]\s*/i,
  /\s*[–—|-]\s*Google Meet$/i,
  /^Контур\.?\s*Толк\s*[–—-]\s*/i,
  /\s*[–—|-]\s*Контур\.?\s*Толк$/i,
  /\s*[–—|-]\s*Толк$/i,
  /^Яндекс\.?\s*Телемост\s*[–—-]\s*/i,
  /\s*[–—|-]\s*Яндекс\.?\s*Телемост$/i,
  /\s*[–—|-]\s*Телемост$/i,
  /\s*[–—|-]\s*Zoom Workplace$/i,
  /\s*[–—|-]\s*Zoom$/i,
  /\s*[–—|-]\s*Microsoft Teams$/i,
  /^Discord\s*\|\s*/i,
  /\s*[–—|-]\s*Discord$/i,
  /\s*[–—|-]\s*Jitsi Meet$/i,
  /\s*[–—|-]\s*Slack$/i,
  /\s*[–—|-]\s*Telegram Web$/i,
  /\s*[–—|-]\s*Telegram$/i,
  /\s*[–—|-]\s*VK Звонки$/i,
  /\s*[–—|-]\s*ВКонтакте$/i,
  /\s*[–—|-]\s*SaluteJazz$/i,
  /\s*[–—|-]\s*СалютДжаз$/i,
];

const GENERIC_PLATFORM_NAMES = new Set([
  'google meet',
  'meet',
  'контур.толк',
  'контур толк',
  'толк',
  'яндекс.телемост',
  'яндекс телемост',
  'телемост',
  'zoom',
  'zoom workplace',
  'microsoft teams',
  'discord',
  'jitsi meet',
  'slack',
  'telegram',
  'telegram web',
  'vk звонки',
  'salutejazz',
  'салютджаз',
]);

export function cleanTabTitle(
  rawTitle: string,
  url: string,
): { title: string; platform: CallPlatform; platformLabel: string } {
  const platform = detectPlatformFromUrl(url);
  const platformLabel = getPlatformLabel(platform);

  let title = (rawTitle ?? '').trim();

  // Strip leading unread counters like "(2) ", "[3] ", "(99+) " and notification dots
  let previous = '';
  while (title !== previous) {
    previous = title;
    title = title
      .replace(/^(?:\(\d+\+?\)|\[\d+\+?\])\s*/u, '')
      .replace(/^[●•🔴🟢🟠🔵⚪⚫🟡🟣🎙️🔊]+\s*/u, '')
      .trim();
  }

  // Strip platform prefixes and suffixes
  let prevPlatformPass = '';
  while (title !== prevPlatformPass) {
    prevPlatformPass = title;
    for (const pattern of PLATFORM_TITLE_PATTERNS) {
      title = title.replace(pattern, '').trim();
    }
  }

  title = title.replace(/\s+/g, ' ').trim();

  if (!title || GENERIC_PLATFORM_NAMES.has(title.toLowerCase())) {
    if (platform !== 'web') {
      title = platformLabel;
    } else {
      let hostFallback = '';
      try {
        hostFallback = new URL(url).hostname.replace(/^www\./i, '');
      } catch {
        hostFallback = '';
      }
      title = hostFallback || platformLabel;
    }
  }

  return {
    title,
    platform,
    platformLabel,
  };
}
