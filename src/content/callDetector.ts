import type { CallPlatform, DetectedCallInfo } from '../shared/types';

export function extractCallMetadataFromPage(): DetectedCallInfo {
  const url = window.location.href || '';
  const hostname = (window.location.hostname || '').toLowerCase();
  const pathname = (window.location.pathname || '').toLowerCase();
  const rawTitle = document.title || '';

  const platformLabels: Record<CallPlatform, string> = {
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

  let platform: CallPlatform = 'web';
  if (hostname === 'meet.google.com') {
    platform = 'google-meet';
  } else if (
    hostname === 'ktalk.ru' ||
    hostname.endsWith('.ktalk.ru') ||
    hostname === 'talk.kontur.ru'
  ) {
    platform = 'kontur-tolk';
  } else if (/^telemost\.yandex\.[a-z.]+$/.test(hostname)) {
    platform = 'yandex-telemost';
  } else if (hostname === 'zoom.us' || hostname.endsWith('.zoom.us')) {
    platform = 'zoom';
  } else if (hostname === 'teams.microsoft.com' || hostname === 'teams.live.com') {
    platform = 'teams';
  } else if (hostname === 'discord.com' || hostname.endsWith('.discord.com')) {
    platform = 'discord';
  } else if (hostname === 'meet.jit.si' || hostname.includes('jitsi')) {
    platform = 'jitsi';
  } else if (hostname === 'app.slack.com' || hostname.endsWith('.slack.com')) {
    platform = 'slack';
  } else if (hostname === 'web.telegram.org') {
    platform = 'telegram';
  } else if (
    hostname === 'calls.vk.com' ||
    ((hostname === 'vk.com' || hostname.endsWith('.vk.com')) &&
      pathname.startsWith('/call'))
  ) {
    platform = 'vk-calls';
  } else if (
    hostname === 'jazz.sber.ru' ||
    hostname === 'salutejazz.ru' ||
    hostname.endsWith('.salutejazz.ru')
  ) {
    platform = 'salute-jazz';
  }

  const platformLabel = platformLabels[platform];

  const stripPlatformNoise = (input: string): string => {
    let text = (input || '').trim();
    const patterns: RegExp[] = [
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

    let prev = '';
    while (text !== prev) {
      prev = text;
      text = text
        .replace(/^(?:\(\d+\+?\)|\[\d+\+?\])\s*/u, '')
        .replace(/^[●•🔴🟢🟠🔵⚪⚫🟡🟣🎙️🔊]+\s*/u, '')
        .trim();
      for (const pattern of patterns) {
        text = text.replace(pattern, '').trim();
      }
    }

    text = text.replace(/\s+/g, ' ').trim();

    const genericNames = [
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
    ];
    if (genericNames.includes(text.toLowerCase())) {
      return '';
    }
    return text;
  };

  const queryFirstText = (selectors: string[]): string => {
    for (const selector of selectors) {
      try {
        const el = document.querySelector(selector);
        if (!el) continue;
        const attrVal =
          el.getAttribute('data-meeting-title') ||
          el.getAttribute('data-call-title') ||
          el.getAttribute('content') ||
          '';
        const candidate = stripPlatformNoise(attrVal || el.textContent || '');
        if (candidate && candidate.length >= 2) {
          return candidate;
        }
      } catch {
        // Ignore invalid selector or DOM access error
      }
    }
    return '';
  };

  let domTitle = '';
  if (platform === 'google-meet') {
    domTitle = queryFirstText([
      '[data-meeting-title]',
      '.u6vdEc',
      'div[data-call-title]',
      '[jsname="r4nke"]',
    ]);
  } else if (platform === 'kontur-tolk') {
    domTitle = queryFirstText([
      '[data-tid*="RoomName"]',
      '[data-tid*="room-name"]',
      '[data-tid*="MeetingTitle"]',
      'header h1',
      '[class*="RoomTitle"]',
    ]);
  } else if (platform === 'yandex-telemost') {
    domTitle = queryFirstText([
      '[class*="MeetingTitle"]',
      '[class*="ConferenceTitle"]',
      '[data-testid*="title"]',
      'h1',
    ]);
  } else if (platform === 'zoom') {
    domTitle = queryFirstText([
      '[class*="meeting-topic"]',
      '.zm-modal-body-title',
      'h1',
    ]);
  } else if (platform === 'teams') {
    domTitle = queryFirstText([
      '[data-tid="call-title"]',
      '[data-tid="meeting-title"]',
      'h1',
    ]);
  } else if (platform === 'discord') {
    domTitle = queryFirstText([
      '[class*="titleWrapper"] h1',
      '[data-list-item-id*="channels"] [aria-current="page"]',
      'h1',
    ]);
  } else if (platform === 'jitsi') {
    domTitle = queryFirstText([
      '[class*="subject-text"]',
      '[class*="subject"]',
      'h1',
    ]);
  } else if (platform === 'slack') {
    domTitle = queryFirstText([
      '[data-qa="channel_name"]',
      '.p-view_header__channel_title',
      'h1',
    ]);
  } else if (platform === 'telegram') {
    domTitle = queryFirstText([
      '.chat-info .peer-title',
      '.TopBar .peer-title',
      'h1',
    ]);
  } else if (platform === 'vk-calls') {
    domTitle = queryFirstText([
      '[class*="CallTitle"]',
      '[class*="callTitle"]',
      'h1',
    ]);
  } else if (platform === 'salute-jazz') {
    domTitle = queryFirstText([
      '[class*="MeetingTitle"]',
      '[class*="RoomTitle"]',
      'h1',
    ]);
  }

  const cleanedRawTitle = stripPlatformNoise(rawTitle);

  let title = domTitle || cleanedRawTitle;

  if (!title && platform === 'web') {
    title = queryFirstText(['h1', 'meta[property="og:title"]']);
  }

  if (!title) {
    if (platform !== 'web') {
      title = platformLabel;
    } else {
      const cleanHost = hostname.replace(/^www\./, '');
      title = cleanHost || platformLabel;
    }
  }

  return {
    title,
    platform,
    platformLabel,
    url,
    rawTitle,
  };
}
