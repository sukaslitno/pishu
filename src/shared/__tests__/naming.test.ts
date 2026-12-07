import { describe, expect, it } from 'vitest';
import {
  FILENAME_PRESETS,
  cleanTabTitle,
  detectPlatformFromUrl,
  formatBytes,
  formatCallFilename,
  formatDuration,
  getPlatformLabel,
  sanitizeFilenamePart,
  withCollisionSuffix,
} from '../naming';

describe('sanitizeFilenamePart', () => {
  it('replaces illegal filesystem characters and control chars', () => {
    expect(sanitizeFilenamePart('Call: A/B\\C * ? " < > | \u0007 test')).toBe(
      'Call A B C test',
    );
  });

  it('collapses multiple spaces and trims leading/trailing dots and spaces', () => {
    expect(sanitizeFilenamePart('  ...  Синк   по  продукту ..  ')).toBe(
      'Синк по продукту',
    );
  });

  it('truncates to maxLen without leaving trailing dots or spaces', () => {
    const input = 'Очень длинное название звонка с точками... и словами';
    const result = sanitizeFilenamePart(input, 20);
    expect(result.length).toBeLessThanOrEqual(20);
    expect(result).toBe('Очень длинное назван');

    expect(sanitizeFilenamePart('Hello... World', 8)).toBe('Hello');
  });

  it('returns empty string when input contains only illegal or dot/space chars', () => {
    expect(sanitizeFilenamePart('///...   ')).toBe('');
  });
});

describe('formatCallFilename', () => {
  const localTs = new Date(2026, 11, 3, 11, 5, 9).getTime();

  it('formats using default preset template in local timezone', () => {
    const result = formatCallFilename({
      title: 'Синк по продукту',
      startedAt: localTs,
      template: FILENAME_PRESETS[0].template,
      extension: 'mp4',
    });
    expect(result).toBe('Синк по продукту — 2026-12-03 11.05.mp4');
  });

  it('supports all date/time placeholders and webm extension', () => {
    const result = formatCallFilename({
      title: 'Retro / Q4',
      startedAt: localTs,
      template: '{YYYY}{MM}{DD}_{HH}{mm}{ss}_{title}',
      extension: 'webm',
    });
    expect(result).toBe('20261203_110509_Retro Q4.webm');
  });

  it('falls back to "Запись" when title sanitizes to empty', () => {
    const result = formatCallFilename({
      title: ':::',
      startedAt: localTs,
      template: '{title} ({DD}.{MM}.{YYYY} {HH}.{mm})',
      extension: 'mp4',
    });
    expect(result).toBe('Запись (03.12.2026 11.05).mp4');
  });

  it('avoids duplicate container extension if template already had one', () => {
    const result = formatCallFilename({
      title: 'Demo',
      startedAt: localTs,
      template: '{title}.mp4',
      extension: 'mp4',
    });
    expect(result).toBe('Demo.mp4');
  });
});

describe('withCollisionSuffix', () => {
  it('returns original filename when index <= 1', () => {
    expect(withCollisionSuffix('call.mp4', 0)).toBe('call.mp4');
    expect(withCollisionSuffix('call.mp4', 1)).toBe('call.mp4');
  });

  it('inserts suffix before extension when index >= 2', () => {
    expect(withCollisionSuffix('Синк — 2026-12-03 11.05.mp4', 2)).toBe(
      'Синк — 2026-12-03 11.05 (2).mp4',
    );
    expect(withCollisionSuffix('archive.tar.webm', 15)).toBe(
      'archive.tar (15).webm',
    );
  });

  it('appends suffix when filename has no extension', () => {
    expect(withCollisionSuffix('recording', 3)).toBe('recording (3)');
  });
});

describe('detectPlatformFromUrl & getPlatformLabel', () => {
  it('detects supported platforms accurately', () => {
    expect(detectPlatformFromUrl('https://meet.google.com/abc-defg-hij')).toBe(
      'google-meet',
    );
    expect(detectPlatformFromUrl('https://company.ktalk.ru/room123')).toBe(
      'kontur-tolk',
    );
    expect(detectPlatformFromUrl('https://talk.kontur.ru/room123')).toBe(
      'kontur-tolk',
    );
    expect(detectPlatformFromUrl('https://telemost.yandex.ru/j/123456')).toBe(
      'yandex-telemost',
    );
    expect(detectPlatformFromUrl('https://us05web.zoom.us/wc/123/join')).toBe(
      'zoom',
    );
    expect(detectPlatformFromUrl('https://teams.microsoft.com/l/meetup')).toBe(
      'teams',
    );
    expect(detectPlatformFromUrl('https://discord.com/channels/1/2')).toBe(
      'discord',
    );
    expect(detectPlatformFromUrl('https://meet.jit.si/WeeklySync')).toBe('jitsi');
    expect(detectPlatformFromUrl('https://app.slack.com/huddle/T1/C1')).toBe(
      'slack',
    );
    expect(detectPlatformFromUrl('https://web.telegram.org/a/')).toBe('telegram');
    expect(detectPlatformFromUrl('https://vk.com/call/join/abc')).toBe('vk-calls');
    expect(detectPlatformFromUrl('https://calls.vk.com/room')).toBe('vk-calls');
    expect(detectPlatformFromUrl('https://jazz.sber.ru/room1')).toBe('salute-jazz');
    expect(detectPlatformFromUrl('https://salutejazz.ru/room1')).toBe('salute-jazz');
    expect(detectPlatformFromUrl('https://example.com/article')).toBe('web');
  });

  it('returns Russian/expected platform labels', () => {
    expect(getPlatformLabel('kontur-tolk')).toBe('Контур.Толк');
    expect(getPlatformLabel('yandex-telemost')).toBe('Яндекс.Телемост');
    expect(getPlatformLabel('web')).toBe('Вкладка');
  });
});

describe('cleanTabTitle', () => {
  it('cleans Google Meet titles and notification prefixes', () => {
    expect(
      cleanTabTitle('Meet – Дизайн-ревью', 'https://meet.google.com/abc-defg-hij'),
    ).toEqual({
      title: 'Дизайн-ревью',
      platform: 'google-meet',
      platformLabel: 'Google Meet',
    });

    expect(
      cleanTabTitle(
        '(2) 🔴 Weekly Sync - Google Meet',
        'https://meet.google.com/abc-defg-hij',
      ),
    ).toEqual({
      title: 'Weekly Sync',
      platform: 'google-meet',
      platformLabel: 'Google Meet',
    });
  });

  it('cleans Контур.Толк titles', () => {
    expect(
      cleanTabTitle(
        '● Планирование спринта — Контур.Толк',
        'https://team.ktalk.ru/12345',
      ),
    ).toEqual({
      title: 'Планирование спринта',
      platform: 'kontur-tolk',
      platformLabel: 'Контур.Толк',
    });

    expect(
      cleanTabTitle('Дейли | Толк', 'https://talk.kontur.ru/daily'),
    ).toEqual({
      title: 'Дейли',
      platform: 'kontur-tolk',
      platformLabel: 'Контур.Толк',
    });
  });

  it('cleans Яндекс.Телемост titles', () => {
    expect(
      cleanTabTitle(
        '[3] Созвон с командой — Яндекс Телемост',
        'https://telemost.yandex.ru/j/999',
      ),
    ).toEqual({
      title: 'Созвон с командой',
      platform: 'yandex-telemost',
      platformLabel: 'Яндекс.Телемост',
    });

    expect(
      cleanTabTitle('Яндекс.Телемост', 'https://telemost.yandex.ru/'),
    ).toEqual({
      title: 'Яндекс.Телемост',
      platform: 'yandex-telemost',
      platformLabel: 'Яндекс.Телемост',
    });
  });

  it('cleans Zoom and Microsoft Teams titles', () => {
    expect(
      cleanTabTitle('All Hands - Zoom', 'https://us02web.zoom.us/wc/999/join'),
    ).toEqual({
      title: 'All Hands',
      platform: 'zoom',
      platformLabel: 'Zoom',
    });

    expect(
      cleanTabTitle(
        '(1) Architecture Review | Microsoft Teams',
        'https://teams.microsoft.com/l/meetup-join/1',
      ),
    ).toEqual({
      title: 'Architecture Review',
      platform: 'teams',
      platformLabel: 'Microsoft Teams',
    });
  });

  it('handles generic sites and empty title fallbacks gracefully', () => {
    expect(
      cleanTabTitle('(4) • Figma Design System', 'https://www.figma.com/file/123'),
    ).toEqual({
      title: 'Figma Design System',
      platform: 'web',
      platformLabel: 'Вкладка',
    });

    expect(cleanTabTitle('   ', 'https://www.notion.so/roadmap')).toEqual({
      title: 'notion.so',
      platform: 'web',
      platformLabel: 'Вкладка',
    });

    expect(cleanTabTitle('', '')).toEqual({
      title: 'Вкладка',
      platform: 'web',
      platformLabel: 'Вкладка',
    });
  });
});

describe('formatDuration', () => {
  it('formats durations under one hour as MM:SS', () => {
    expect(formatDuration(0)).toBe('00:00');
    expect(formatDuration(9)).toBe('00:09');
    expect(formatDuration(65)).toBe('01:05');
    expect(formatDuration(3599)).toBe('59:59');
  });

  it('formats durations of one hour or more as H:MM:SS', () => {
    expect(formatDuration(3600)).toBe('1:00:00');
    expect(formatDuration(3665)).toBe('1:01:05');
    expect(formatDuration(36000)).toBe('10:00:00');
  });

  it('handles negative and non-finite inputs safely', () => {
    expect(formatDuration(-10)).toBe('00:00');
    expect(formatDuration(Number.NaN)).toBe('00:00');
  });
});

describe('formatBytes', () => {
  it('formats bytes in Russian units', () => {
    expect(formatBytes(0)).toBe('0 Б');
    expect(formatBytes(512)).toBe('512 Б');
    expect(formatBytes(1024)).toBe('1 КБ');
    expect(formatBytes(1536)).toBe('1.5 КБ');
    expect(formatBytes(5 * 1024 * 1024)).toBe('5 МБ');
    expect(formatBytes(27.4 * 1024 * 1024)).toBe('27.4 МБ');
    expect(formatBytes(1.25 * 1024 * 1024 * 1024)).toBe('1.25 ГБ');
  });
});
