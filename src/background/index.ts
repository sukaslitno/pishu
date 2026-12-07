import { APP_NAME } from '../shared/brand';
import { extractCallMetadataFromPage } from '../content/callDetector';
import { selectBestMimeType } from '../shared/codecs';
import {
  cleanTabTitle,
  formatBytes,
  formatCallFilename,
  formatDuration,
  getPlatformLabel,
} from '../shared/naming';
import {
  addHistoryEntry,
  getPreferences,
  getRecordingState,
  onRecordingStateChange,
  patchRecordingState,
  removeHistoryEntry,
  savePreferences,
  setRecordingState,
  updateHistoryEntry,
} from '../shared/storage';
import {
  INITIAL_RECORDING_STATE,
  type CallPlatform,
  type ContainerFormat,
  type DetectedCallInfo,
  type RecordingHistoryEntry,
  type RecordingState,
  type RuntimeMessage,
  type SaveNotice,
} from '../shared/types';

const OFFSCREEN_PATH = 'src/offscreen/index.html';
const SETUP_PATH = 'src/setup/index.html';
const HUD_SCRIPT_FILE = 'hud-overlay.js';

const BADGE_REFRESH_MS = 5000;

const IDLE_ICONS: Record<number, string> = {
  16: '/icons/icon-16.png',
  32: '/icons/icon-32.png',
  48: '/icons/icon-48.png',
};

const REC_ICONS: Record<number, string> = {
  16: '/icons/icon-rec-16.png',
  32: '/icons/icon-rec-32.png',
  48: '/icons/icon-rec-48.png',
};

const RESTRICTED_PREFIXES = [
  'chrome://',
  'dia://',
  'chrome-extension://',
  'edge://',
  'about:',
  'devtools://',
  'view-source:',
  'chrome-search://',
];

let creatingOffscreen: Promise<void> | null = null;
const hudTabIds = new Set<number>();
let hudDismissedForSession = false;
let badgeTimer: ReturnType<typeof setInterval> | null = null;

const pendingDownloadCleanup = new Map<number, { opfsKey: string }>();

function isRestrictedUrl(url?: string): boolean {
  if (!url) {
    return true;
  }
  const lower = url.toLowerCase();
  return RESTRICTED_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

function isInjectableUrl(url?: string): boolean {
  if (!url) {
    return false;
  }
  const lower = url.toLowerCase();
  return lower.startsWith('http://') || lower.startsWith('https://');
}

function sanitizeSubfolder(subfolder: string): string {
  return subfolder
    .replace(/\\/g, '/')
    .split('/')
    .map((segment) =>
      segment
        .replace(/[<>:"|?*\u0000-\u001F\u007F]/g, '')
        .replace(/^\.+|\.+$/g, '')
        .trim(),
    )
    .filter((segment) => segment.length > 0 && segment !== '.' && segment !== '..')
    .join('/');
}

function extensionFromState(
  mimeType: string,
  fallbackFormat: ContainerFormat,
): ContainerFormat {
  const lower = mimeType.toLowerCase();
  if (lower.includes('mp4')) {
    return 'mp4';
  }
  if (lower.includes('webm')) {
    return 'webm';
  }
  return fallbackFormat;
}

async function hasOffscreenDocument(): Promise<boolean> {
  const offscreenUrl = chrome.runtime.getURL(OFFSCREEN_PATH);
  const contexts = await chrome.runtime.getContexts({
    contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
    documentUrls: [offscreenUrl],
  });
  return contexts.length > 0;
}

async function ensureOffscreenDocument(): Promise<void> {
  if (await hasOffscreenDocument()) {
    return;
  }

  if (creatingOffscreen) {
    await creatingOffscreen;
    return;
  }

  creatingOffscreen = chrome.offscreen
    .createDocument({
      url: OFFSCREEN_PATH,
      reasons: [
        chrome.offscreen.Reason.USER_MEDIA,
        chrome.offscreen.Reason.BLOBS,
      ],
      justification:
        'Захват видео и звука вкладки, микширование с микрофоном и потоковая запись медиафайла на диск.',
    })
    .finally(() => {
      creatingOffscreen = null;
    });

  await creatingOffscreen;
}

function stopBadgeTimer(): void {
  if (badgeTimer !== null) {
    clearInterval(badgeTimer);
    badgeTimer = null;
  }
}

async function updateActionIndicator(state: RecordingState): Promise<void> {
  try {
    if (state.phase === 'recording') {
      await chrome.action.setIcon({ path: REC_ICONS });
      await chrome.action.setBadgeBackgroundColor({ color: '#e5484d' });
      if (typeof chrome.action.setBadgeTextColor === 'function') {
        await chrome.action.setBadgeTextColor({ color: '#ffffff' });
      }
      const elapsedSec =
        state.startedAt !== null
          ? Math.max(
              0,
              Math.floor(
                (Date.now() - state.startedAt - state.accumulatedPausedMs) / 1000,
              ),
            )
          : 0;
      const badgeText = elapsedSec < 60 ? 'REC' : `${Math.floor(elapsedSec / 60)}m`;
      await chrome.action.setBadgeText({ text: badgeText });
      await chrome.action.setTitle({
        title: `${APP_NAME} — Идёт запись: ${state.callTitle || 'Вкладка'}`,
      });
      return;
    }

    if (state.phase === 'paused') {
      await chrome.action.setIcon({ path: REC_ICONS });
      await chrome.action.setBadgeBackgroundColor({ color: '#f59e0b' });
      if (typeof chrome.action.setBadgeTextColor === 'function') {
        await chrome.action.setBadgeTextColor({ color: '#ffffff' });
      }
      await chrome.action.setBadgeText({ text: 'PAU' });
      await chrome.action.setTitle({
        title: `${APP_NAME} — Пауза: ${state.callTitle || 'Вкладка'}`,
      });
      return;
    }

    if (state.phase === 'starting' || state.phase === 'saving') {
      await chrome.action.setIcon({ path: REC_ICONS });
      await chrome.action.setBadgeBackgroundColor({ color: '#e5484d' });
      await chrome.action.setBadgeText({ text: '...' });
      return;
    }

    await chrome.action.setIcon({ path: IDLE_ICONS });
    await chrome.action.setBadgeText({ text: '' });
    await chrome.action.setTitle({ title: `${APP_NAME} — Запись звонков` });
  } catch (err) {
    console.warn('[Пишу background] Failed updating action indicator:', err);
  }
}

function startBadgeTimer(): void {
  stopBadgeTimer();
  badgeTimer = setInterval(() => {
    void getRecordingState().then((state) => {
      if (state.phase === 'recording' || state.phase === 'paused') {
        void updateActionIndicator(state);
      } else {
        stopBadgeTimer();
        void updateActionIndicator(state);
      }
    });
  }, BADGE_REFRESH_MS);
}

function showNotification(title: string, message: string): void {
  try {
    chrome.notifications.create(
      `reel-${Date.now()}`,
      {
        type: 'basic',
        iconUrl: chrome.runtime.getURL('icons/icon-128.png'),
        title,
        message,
        silent: true,
      },
      () => {
        void chrome.runtime.lastError;
      },
    );
  } catch {
    // Notifications may be disabled by OS/browser policy
  }
}

async function openSetupPage(options?: {
  section?: 'folder' | 'mic' | 'settings' | 'pending';
  welcome?: boolean;
}): Promise<void> {
  const baseUrl = chrome.runtime.getURL(SETUP_PATH);
  const params = new URLSearchParams();
  if (options?.welcome) {
    params.set('welcome', '1');
  }
  if (options?.section) {
    params.set('section', options.section);
  }
  const query = params.toString();
  const targetUrl = query ? `${baseUrl}?${query}` : baseUrl;

  const existingTabs = await chrome.tabs.query({ url: `${baseUrl}*` });
  const existing = existingTabs[0];
  if (existing?.id !== undefined) {
    await chrome.tabs.update(existing.id, { url: targetUrl, active: true });
    if (existing.windowId !== undefined) {
      await chrome.windows.update(existing.windowId, { focused: true }).catch(() => {});
    }
    return;
  }

  await chrome.tabs.create({ url: targetUrl });
}

async function pushStateToHudTabs(state: RecordingState): Promise<void> {
  if (hudTabIds.size === 0) return;
  for (const tabId of Array.from(hudTabIds)) {
    chrome.tabs
      .sendMessage(tabId, { type: 'hud:state', state })
      .catch(() => {
        hudTabIds.delete(tabId);
      });
  }
}

async function injectHudOnTab(tabId: number): Promise<boolean> {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (!isInjectableUrl(tab.url)) {
      return false;
    }
    await chrome.scripting.executeScript({
      target: { tabId },
      files: [HUD_SCRIPT_FILE],
    });
    hudTabIds.add(tabId);
    const state = await getRecordingState();
    await chrome.tabs
      .sendMessage(tabId, { type: 'hud:state', state })
      .catch(() => {});
    return true;
  } catch (err) {
    console.warn('[Пишу background] HUD inject failed on tab', tabId, err);
    return false;
  }
}

async function moveHudToTab(targetTabId: number): Promise<void> {
  // Remove pill from other tabs first (keeps recorded tab video 100% clean when user works in another tab!)
  for (const tabId of Array.from(hudTabIds)) {
    if (tabId !== targetTabId) {
      await chrome.tabs.sendMessage(tabId, { type: 'hud:remove' }).catch(() => {});
      hudTabIds.delete(tabId);
    }
  }
  await injectHudOnTab(targetTabId);
}

async function removeHudFromAllTabs(): Promise<void> {
  for (const tabId of Array.from(hudTabIds)) {
    await chrome.tabs.sendMessage(tabId, { type: 'hud:remove' }).catch(() => {});
    hudTabIds.delete(tabId);
  }
}

async function findActiveNormalTab(): Promise<chrome.tabs.Tab | undefined> {
  const inLastFocused = await chrome.tabs.query({
    active: true,
    lastFocusedWindow: true,
    windowType: 'normal',
  });
  const candidate = inLastFocused.find(
    (t) => t.id !== undefined && isInjectableUrl(t.url),
  );
  if (candidate) return candidate;

  const allNormal = await chrome.tabs.query({
    active: true,
    windowType: 'normal',
  });
  return (
    allNormal.find((t) => t.id !== undefined && isInjectableUrl(t.url)) ??
    allNormal[0]
  );
}

async function toggleFloatingHud(): Promise<{ ok: boolean; open: boolean }> {
  const state = await getRecordingState();
  const activeTab = await findActiveNormalTab();
  const targetTabId =
    activeTab?.id !== undefined && isInjectableUrl(activeTab.url)
      ? activeTab.id
      : state.tabId ?? undefined;

  if (targetTabId === undefined) {
    return { ok: false, open: false };
  }

  if (hudTabIds.has(targetTabId)) {
    const resp = (await chrome.tabs
      .sendMessage(targetTabId, { type: 'hud:toggle' })
      .catch(() => null)) as { open?: boolean } | null;
    if (resp && typeof resp.open === 'boolean') {
      hudDismissedForSession = !resp.open;
      if (!resp.open) {
        hudTabIds.delete(targetTabId);
      }
      return { ok: true, open: resp.open };
    }
    hudTabIds.delete(targetTabId);
  }

  hudDismissedForSession = false;
  const injected = await injectHudOnTab(targetTabId);
  return { ok: injected, open: injected };
}

async function detectCallForTab(tabId: number): Promise<DetectedCallInfo> {
  const tab = await chrome.tabs.get(tabId);
  const rawTitle = tab.title ?? '';
  const url = tab.url ?? '';
  const cleaned = cleanTabTitle(rawTitle, url);

  const fallback: DetectedCallInfo = {
    title: cleaned.title,
    platform: cleaned.platform,
    platformLabel: cleaned.platformLabel,
    url,
    rawTitle,
  };

  if (!isInjectableUrl(url)) {
    return fallback;
  }

  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: extractCallMetadataFromPage,
    });
    const extracted = results?.[0]?.result as DetectedCallInfo | undefined;
    if (extracted && typeof extracted.title === 'string' && extracted.title.trim()) {
      return {
        ...extracted,
        title: extracted.title.trim(),
      };
    }
  } catch {
    // Injection blocked (e.g., Chrome Web Store, PDF viewer, restricted origin)
  }

  return fallback;
}

function friendlyTabCaptureError(rawMessage?: string): {
  message: string;
  needsInvocation: boolean;
} {
  const raw = (rawMessage || '').trim();
  const lower = raw.toLowerCase();

  if (
    lower.includes('has not been invoked') ||
    lower.includes('activetab')
  ) {
    return {
      message: `Нажмите на\u00A0иконку «${APP_NAME}» на\u00A0панели браузера, чтобы разрешить запись этой вкладки`,
      needsInvocation: true,
    };
  }
  if (
    lower.includes('chrome pages cannot be captured') ||
    lower.includes('cannot be captured')
  ) {
    return {
      message:
        'Эту страницу нельзя записать. Откройте вкладку со\u00A0звонком или\u00A0сайтом',
      needsInvocation: false,
    };
  }
  if (lower.includes('active stream')) {
    return {
      message: 'Эта вкладка уже записывается',
      needsInvocation: false,
    };
  }

  return {
    message:
      raw ||
      'Не\u00A0удалось записать эту вкладку. Обновите страницу и\u00A0попробуйте снова',
    needsInvocation: false,
  };
}

function getTabMediaStreamId(targetTabId: number): Promise<string> {
  return new Promise((resolve, reject) => {
    chrome.tabCapture.getMediaStreamId({ targetTabId }, (streamId) => {
      const err = chrome.runtime.lastError;
      if (err || !streamId) {
        const parsed = friendlyTabCaptureError(err?.message);
        const error = new Error(parsed.message) as Error & {
          needsInvocation?: boolean;
        };
        error.needsInvocation = parsed.needsInvocation;
        reject(error);
        return;
      }
      resolve(streamId);
    });
  });
}

function triggerDownload(url: string, filename: string): Promise<number> {
  return new Promise((resolve, reject) => {
    chrome.downloads.download(
      {
        url,
        filename,
        conflictAction: 'uniquify',
        saveAs: false,
      },
      (downloadId) => {
        const err = chrome.runtime.lastError;
        if (err || downloadId === undefined) {
          reject(new Error(err?.message || 'Не удалось запустить сохранение файла'));
          return;
        }
        resolve(downloadId);
      },
    );
  });
}

async function sendToOffscreen<T = { ok?: boolean; error?: string }>(
  message: RuntimeMessage,
): Promise<T> {
  const retryDelays = [80, 140, 220, 340, 500];
  let lastError: unknown;

  for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
    try {
      return (await chrome.runtime.sendMessage(message)) as T;
    } catch (err) {
      lastError = err;
      const msg = err instanceof Error ? err.message : String(err);
      const isNotReady =
        msg.includes('Receiving end does not exist') ||
        msg.includes('Could not establish connection');
      if (!isNotReady || attempt === retryDelays.length) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, retryDelays[attempt]));
    }
  }

  throw lastError;
}

async function startRecording(options: {
  tabId: number;
  callTitle?: string;
  platform?: CallPlatform;
  tabUrl?: string;
  tabTitle?: string;
}): Promise<{
  ok: boolean;
  recordingId?: string;
  error?: string;
  needsInvocation?: boolean;
}> {
  const current = await getRecordingState();
  if (current.phase !== 'idle') {
    return { ok: false, error: 'Запись уже идёт' };
  }

  let tab: chrome.tabs.Tab;
  try {
    tab = await chrome.tabs.get(options.tabId);
  } catch {
    const error = 'Выбранная вкладка недоступна или уже закрыта';
    await patchRecordingState({ error });
    return { ok: false, error };
  }

  const tabUrl = options.tabUrl ?? tab.url ?? '';
  if (isRestrictedUrl(tabUrl)) {
    const error =
      'Эту страницу нельзя записать. Откройте вкладку со звонком или сайтом';
    await patchRecordingState({ error });
    return { ok: false, error };
  }

  // Acquire tabCapture streamId IMMEDIATELY to preserve any short-lived activeTab gesture
  let streamId: string;
  try {
    streamId = await getTabMediaStreamId(options.tabId);
  } catch (err) {
    const typedErr = err as Error & { needsInvocation?: boolean };
    const message =
      typedErr instanceof Error
        ? typedErr.message
        : 'Не удалось записать эту вкладку';
    await patchRecordingState({ error: message });
    return {
      ok: false,
      error: message,
      needsInvocation: Boolean(typedErr?.needsInvocation),
    };
  }

  const prefs = await getPreferences();

  let callTitle = options.callTitle?.trim() || '';
  let platform: CallPlatform | undefined = options.platform;
  const tabTitle = options.tabTitle ?? tab.title ?? '';

  if (!callTitle || !platform) {
    const detected = await detectCallForTab(options.tabId);
    if (!callTitle) {
      callTitle = detected.title;
    }
    if (!platform) {
      platform = detected.platform;
    }
  }

  const startedAt = Date.now();
  const recordingId = crypto.randomUUID();
  const initialExtension: ContainerFormat =
    typeof MediaRecorder !== 'undefined'
      ? selectBestMimeType(prefs.format).extension
      : prefs.format;

  const filename = formatCallFilename({
    title: callTitle,
    startedAt,
    template: prefs.filenameTemplate,
    extension: initialExtension,
  });

  hudDismissedForSession = false;

  const startingState: RecordingState = {
    ...INITIAL_RECORDING_STATE,
    phase: 'starting',
    recordingId,
    tabId: options.tabId,
    tabTitle,
    tabUrl,
    platform: platform ?? 'web',
    callTitle,
    filename,
    startedAt,
    micEnabled: prefs.recordMic,
    micMuted: false,
    tabAudioEnabled: prefs.recordTabAudio,
    lastNotice: current.lastNotice,
  };

  await setRecordingState(startingState);
  await updateActionIndicator(startingState);

  try {
    await ensureOffscreenDocument();
    const response = await sendToOffscreen<{ ok?: boolean; error?: string }>({
      type: 'offscreen:start',
      recordingId,
      streamId,
      tabId: options.tabId,
      callTitle,
      filename,
      startedAt,
      preferences: prefs,
    });

    if (response && response.ok === false) {
      const error = response.error || 'Не удалось запустить запись';
      const resetState: RecordingState = {
        ...INITIAL_RECORDING_STATE,
        error,
        lastNotice: current.lastNotice,
      };
      await setRecordingState(resetState);
      await updateActionIndicator(resetState);
      return { ok: false, error };
    }

    if (prefs.openFloatingHud && !hudDismissedForSession) {
      void moveHudToTab(options.tabId);
    }

    return { ok: true, recordingId };
  } catch (err) {
    const error =
      err instanceof Error ? err.message : 'Не удалось запустить запись вкладки';
    const resetState: RecordingState = {
      ...INITIAL_RECORDING_STATE,
      error,
      lastNotice: current.lastNotice,
    };
    await setRecordingState(resetState);
    await updateActionIndicator(resetState);
    return { ok: false, error };
  }
}

async function stopRecording(discard = false): Promise<{ ok: boolean; error?: string }> {
  const state = await getRecordingState();
  if (state.phase === 'idle') {
    return { ok: true };
  }

  if (!(await hasOffscreenDocument())) {
    stopBadgeTimer();
    const resetState: RecordingState = {
      ...INITIAL_RECORDING_STATE,
      lastNotice: state.lastNotice,
    };
    await setRecordingState(resetState);
    await updateActionIndicator(resetState);
    return { ok: true };
  }

  const savingState = await patchRecordingState({ phase: 'saving' });
  await updateActionIndicator(savingState);

  try {
    await sendToOffscreen({ type: 'offscreen:stop', discard });
    return { ok: true };
  } catch (err) {
    const error =
      err instanceof Error ? err.message : 'Не удалось остановить запись';
    return { ok: false, error };
  }
}

async function togglePause(): Promise<{ ok: boolean; error?: string }> {
  const state = await getRecordingState();
  if (state.phase !== 'recording' && state.phase !== 'paused') {
    return { ok: false, error: 'Нет активной записи' };
  }
  if (!(await hasOffscreenDocument())) {
    return { ok: false, error: 'Движок записи не запущен' };
  }
  const resp = await sendToOffscreen<{ ok?: boolean; error?: string }>({
    type: 'offscreen:toggle-pause',
  });
  return { ok: Boolean(resp?.ok), error: resp?.error };
}

async function toggleMicMute(): Promise<{ ok: boolean; muted?: boolean; error?: string }> {
  const state = await getRecordingState();
  if (state.phase !== 'recording' && state.phase !== 'paused') {
    return { ok: false, error: 'Нет активной записи' };
  }
  if (!state.micEnabled) {
    return { ok: false, error: 'Микрофон не активен в этой записи' };
  }
  const nextMuted = !state.micMuted;
  await patchRecordingState({ micMuted: nextMuted });
  if (await hasOffscreenDocument()) {
    await sendToOffscreen({
      type: 'offscreen:set-mic-muted',
      muted: nextMuted,
    }).catch(() => {});
  }
  return { ok: true, muted: nextMuted };
}

async function updateActiveCallTitle(
  newCallTitle: string,
): Promise<{ ok: boolean; filename?: string }> {
  const trimmed = newCallTitle.trim();
  if (!trimmed) {
    return { ok: false };
  }

  const [state, prefs] = await Promise.all([getRecordingState(), getPreferences()]);
  if (state.phase === 'idle') {
    return { ok: false };
  }

  const ext = extensionFromState(state.mimeType, prefs.format);
  const newFilename = formatCallFilename({
    title: trimmed,
    startedAt: state.startedAt ?? Date.now(),
    template: prefs.filenameTemplate,
    extension: ext,
  });

  await patchRecordingState({
    callTitle: trimmed,
    filename: newFilename,
  });

  if (await hasOffscreenDocument()) {
    await sendToOffscreen({
      type: 'offscreen:update-filename',
      filename: newFilename,
      callTitle: trimmed,
    }).catch(() => {});
  }

  const updated = await getRecordingState();
  await updateActionIndicator(updated);

  return { ok: true, filename: newFilename };
}

async function handleOffscreenFinished(
  msg: Extract<RuntimeMessage, { type: 'offscreen:finished' }>,
): Promise<void> {
  const prevState = await getRecordingState();
  const prefs = await getPreferences();

  stopBadgeTimer();

  const platform = prevState.platform;
  const platformLabel = getPlatformLabel(platform);
  const callTitle = prevState.callTitle || msg.filename.replace(/\.(mp4|webm)$/i, '');
  const startedAt = prevState.startedAt ?? Date.now();
  const tabUrl = prevState.tabUrl;

  if (msg.discarded) {
    const notice: SaveNotice = {
      id: crypto.randomUUID(),
      kind: 'discarded',
      filename: msg.filename,
      locationLabel: '',
      bytes: 0,
      durationSec: 0,
      message: 'Запись отменена и удалена',
      createdAt: Date.now(),
    };
    const nextState: RecordingState = {
      ...INITIAL_RECORDING_STATE,
      lastNotice: notice,
    };
    await setRecordingState(nextState);
    await updateActionIndicator(nextState);
    return;
  }

  if (msg.savedTo === 'folder') {
    const folderLabel = msg.folderName || prefs.folderName || 'Выбранная папка';

    const entry: RecordingHistoryEntry = {
      id: msg.recordingId,
      title: callTitle,
      filename: msg.filename,
      platform,
      platformLabel,
      url: tabUrl,
      startedAt,
      durationSec: msg.durationSec,
      bytes: msg.bytes,
      format: msg.format,
      locationLabel: folderLabel,
      status: 'saved-folder',
    };
    await addHistoryEntry(entry);

    const notice: SaveNotice = {
      id: crypto.randomUUID(),
      kind: 'saved',
      filename: msg.filename,
      locationLabel: folderLabel,
      bytes: msg.bytes,
      durationSec: msg.durationSec,
      message: `Запись сохранена в «${folderLabel}»`,
      createdAt: Date.now(),
    };

    const nextState: RecordingState = {
      ...INITIAL_RECORDING_STATE,
      lastNotice: notice,
    };
    await setRecordingState(nextState);
    await updateActionIndicator(nextState);

    if (prefs.showSaveNotifications) {
      showNotification(
        `Запись сохранена в «${folderLabel}»`,
        `${msg.filename} · ${formatDuration(msg.durationSec)} · ${formatBytes(msg.bytes)}`,
      );
    }
    return;
  }

  // OPFS with blobUrl -> automatic chrome.downloads.download
  if (msg.savedTo === 'opfs' && msg.blobUrl) {
    const cleanSub = sanitizeSubfolder(prefs.downloadsSubfolder);
    const downloadPath = cleanSub ? `${cleanSub}/${msg.filename}` : msg.filename;
    const locationLabel = cleanSub ? `Загрузки/${cleanSub}` : 'Загрузки';

    try {
      const downloadId = await triggerDownload(msg.blobUrl, downloadPath);
      if (msg.opfsKey) {
        pendingDownloadCleanup.set(downloadId, { opfsKey: msg.opfsKey });
      }

      const entry: RecordingHistoryEntry = {
        id: msg.recordingId,
        title: callTitle,
        filename: msg.filename,
        platform,
        platformLabel,
        url: tabUrl,
        startedAt,
        durationSec: msg.durationSec,
        bytes: msg.bytes,
        format: msg.format,
        locationLabel,
        status: 'saved-downloads',
      };
      await addHistoryEntry(entry);

      const notice: SaveNotice = {
        id: crypto.randomUUID(),
        kind: 'saved-downloads',
        filename: msg.filename,
        locationLabel,
        bytes: msg.bytes,
        durationSec: msg.durationSec,
        message: `Запись сохранена в «${locationLabel}»`,
        createdAt: Date.now(),
      };

      const nextState: RecordingState = {
        ...INITIAL_RECORDING_STATE,
        lastNotice: notice,
      };
      await setRecordingState(nextState);
      await updateActionIndicator(nextState);

      if (prefs.showSaveNotifications) {
        showNotification(
          `Запись сохранена в «${locationLabel}»`,
          `${msg.filename} · ${formatDuration(msg.durationSec)} · ${formatBytes(msg.bytes)}`,
        );
      }
      return;
    } catch (downloadErr) {
      console.error('[Пишу background] Auto-download failed, keeping in OPFS:', downloadErr);
      // Fall through to pending-opfs so the recording is never lost!
    }
  }

    const entry: RecordingHistoryEntry = {
      id: msg.recordingId,
      title: callTitle,
      filename: msg.filename,
      platform,
      platformLabel,
      url: tabUrl,
      startedAt,
      durationSec: msg.durationSec,
      bytes: msg.bytes,
      format: msg.format,
      locationLabel: 'Ждёт сохранения',
      status: 'pending-opfs',
      opfsKey: msg.opfsKey,
    };
    await addHistoryEntry(entry);

    const notice: SaveNotice = {
      id: crypto.randomUUID(),
      kind: 'pending-opfs',
      filename: msg.filename,
      locationLabel: 'Ждёт сохранения',
      bytes: msg.bytes,
      durationSec: msg.durationSec,
      opfsKey: msg.opfsKey,
      message: msg.fallbackReason
        ? `${msg.fallbackReason}. Сохраните файл в один клик`
        : 'Запись готова — выберите папку или скачайте файл',
      createdAt: Date.now(),
    };

  const nextState: RecordingState = {
    ...INITIAL_RECORDING_STATE,
    lastNotice: notice,
  };
  await setRecordingState(nextState);
  await updateActionIndicator(nextState);

  if (prefs.showSaveNotifications) {
    showNotification(
      'Запись готова',
      `${msg.filename} · ${formatDuration(msg.durationSec)} · сохраните в папку`,
    );
  }

  await openSetupPage({ section: 'pending' });
}

async function handleFlushOpfsItem(msg: {
  opfsKey: string;
  filename: string;
  entryId?: string;
}): Promise<{ ok: boolean; filename?: string; folderName?: string; error?: string }> {
  await ensureOffscreenDocument();
  const prefs = await getPreferences();

  const resp = await sendToOffscreen<{
    ok: boolean;
    filename?: string;
    folderName?: string;
    error?: string;
  }>({
    type: 'offscreen:flush-opfs',
    opfsKey: msg.opfsKey,
    filename: msg.filename,
    mode: 'folder',
    downloadsSubfolder: prefs.downloadsSubfolder,
  });

  if (!resp?.ok) {
    return {
      ok: false,
      error: resp?.error || 'Не удалось сохранить запись в папку',
    };
  }

  const savedFilename = resp.filename || msg.filename;
  const folderName = resp.folderName || prefs.folderName || 'Выбранная папка';

  if (msg.entryId) {
    await updateHistoryEntry(msg.entryId, {
      status: 'saved-folder',
      filename: savedFilename,
      locationLabel: folderName,
      opfsKey: undefined,
    });
  }

  const state = await getRecordingState();
  if (state.lastNotice?.opfsKey === msg.opfsKey) {
    await patchRecordingState({
      lastNotice: {
        ...state.lastNotice,
        kind: 'saved',
        filename: savedFilename,
        locationLabel: folderName,
        opfsKey: undefined,
        message: `Запись сохранена в «${folderName}»`,
      },
    });
  }

  return { ok: true, filename: savedFilename, folderName };
}

async function handleDownloadOpfsItem(msg: {
  opfsKey: string;
  filename: string;
  entryId?: string;
}): Promise<{ ok: boolean; locationLabel?: string; error?: string }> {
  await ensureOffscreenDocument();
  const prefs = await getPreferences();

  const resp = await sendToOffscreen<{
    ok: boolean;
    blobUrl?: string;
    error?: string;
  }>({
    type: 'offscreen:flush-opfs',
    opfsKey: msg.opfsKey,
    filename: msg.filename,
    mode: 'downloads',
    downloadsSubfolder: prefs.downloadsSubfolder,
  });

  if (!resp?.ok || !resp.blobUrl) {
    return {
      ok: false,
      error: resp?.error || 'Не удалось подготовить файл к загрузке',
    };
  }

  const cleanSub = sanitizeSubfolder(prefs.downloadsSubfolder);
  const downloadPath = cleanSub ? `${cleanSub}/${msg.filename}` : msg.filename;
  const locationLabel = cleanSub ? `Загрузки/${cleanSub}` : 'Загрузки';

  try {
    const downloadId = await triggerDownload(resp.blobUrl, downloadPath);
    pendingDownloadCleanup.set(downloadId, { opfsKey: msg.opfsKey });
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Ошибка загрузки файла',
    };
  }

  if (msg.entryId) {
    await updateHistoryEntry(msg.entryId, {
      status: 'saved-downloads',
      locationLabel,
      opfsKey: undefined,
    });
  }

  const state = await getRecordingState();
  if (state.lastNotice?.opfsKey === msg.opfsKey) {
    await patchRecordingState({
      lastNotice: {
        ...state.lastNotice,
        kind: 'saved-downloads',
        locationLabel,
        opfsKey: undefined,
        message: `Запись сохранена в «${locationLabel}»`,
      },
    });
  }

  return { ok: true, locationLabel };
}

async function handleDeleteOpfsItem(msg: {
  opfsKey: string;
  entryId?: string;
}): Promise<{ ok: boolean }> {
  await ensureOffscreenDocument();
  await sendToOffscreen({
    type: 'offscreen:delete-opfs',
    opfsKey: msg.opfsKey,
  }).catch(() => {});

  if (msg.entryId) {
    await removeHistoryEntry(msg.entryId);
  }

  const state = await getRecordingState();
  if (state.lastNotice?.opfsKey === msg.opfsKey) {
    await patchRecordingState({ lastNotice: null });
  }

  return { ok: true };
}

async function ensurePrefsMigrated(): Promise<void> {
  try {
    const rawWrap = await chrome.storage.local.get('reel_preferences');
    const raw = rawWrap['reel_preferences'] as
      | Partial<{ openFloatingHud: boolean; hudAutoEnabledV2: boolean }>
      | undefined;
    if (!raw || raw.hudAutoEnabledV2 !== true) {
      await savePreferences({
        openFloatingHud: true,
        hudAutoEnabledV2: true,
      });
    }
  } catch {
    // Ignore storage migration errors
  }
}

// First install onboarding & update migrations
chrome.runtime.onInstalled.addListener((details) => {
  void ensurePrefsMigrated();
  if (details.reason === 'install') {
    void openSetupPage({ welcome: true });
  }
});

// Reconcile state & one-time default migrations when Service Worker boots
void (async () => {
  await ensurePrefsMigrated();

  const state = await getRecordingState();
  if (state.phase !== 'idle') {
    const alive = await hasOffscreenDocument();
    if (!alive) {
      const resetState: RecordingState = {
        ...INITIAL_RECORDING_STATE,
        lastNotice: state.lastNotice,
      };
      await setRecordingState(resetState);
      await updateActionIndicator(resetState);
    } else {
      await updateActionIndicator(state);
      if (state.phase === 'recording' || state.phase === 'paused') {
        startBadgeTimer();
      }
    }
  } else {
    await updateActionIndicator(state);
  }
})();

// Keepalive port from offscreen document
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'offscreen-keepalive') {
    return;
  }
  port.onMessage.addListener(() => {
    // Heartbeat keeps Service Worker active during long calls
  });
});

// Broadcast state updates to any active in-page HUD pills
onRecordingStateChange((nextState) => {
  void pushStateToHudTabs(nextState);
  if (nextState.phase === 'idle') {
    hudDismissedForSession = false;
    // Give the pill ~2s to show "Сохранено", then clear tracking set
    setTimeout(() => {
      void getRecordingState().then((cur) => {
        if (cur.phase === 'idle') {
          void removeHudFromAllTabs();
        }
      });
    }, 2200);
  }
});

// Keep the floating capsule following the active tab while recording (and keep background recorded video clean!)
chrome.tabs.onActivated.addListener(({ tabId }) => {
  void (async () => {
    if (hudDismissedForSession) return;
    const [state, prefs] = await Promise.all([getRecordingState(), getPreferences()]);
    if (
      prefs.openFloatingHud &&
      (state.phase === 'recording' || state.phase === 'paused')
    ) {
      await moveHudToTab(tabId);
    }
  })();
});

// Re-inject the capsule if the active tab reloads or navigates during recording
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status !== 'complete' || !tab.active) return;
  void (async () => {
    if (hudDismissedForSession) return;
    const [state, prefs] = await Promise.all([getRecordingState(), getPreferences()]);
    if (
      prefs.openFloatingHud &&
      (state.phase === 'recording' || state.phase === 'paused')
    ) {
      await moveHudToTab(tabId);
    }
  })();
});

// Auto-save recording if recorded tab is closed
chrome.tabs.onRemoved.addListener((tabId) => {
  hudTabIds.delete(tabId);
  void getRecordingState().then((state) => {
    if (
      state.tabId === tabId &&
      (state.phase === 'recording' ||
        state.phase === 'paused' ||
        state.phase === 'starting')
    ) {
      void stopRecording(false);
    }
  });
});

// Clean up OPFS temporary files after chrome.downloads completes
chrome.downloads.onChanged.addListener((delta) => {
  const tracked = pendingDownloadCleanup.get(delta.id);
  if (!tracked) {
    return;
  }
  const currentState = delta.state?.current;
  if (currentState === 'complete' || currentState === 'interrupted') {
    pendingDownloadCleanup.delete(delta.id);
    void hasOffscreenDocument().then((exists) => {
      if (exists) {
        void sendToOffscreen({
          type: 'offscreen:delete-opfs',
          opfsKey: tracked.opfsKey,
        }).catch(() => {});
      }
    });
  }
});

// Keyboard shortcuts
chrome.commands.onCommand.addListener((command, commandTab) => {
  void (async () => {
    const state = await getRecordingState();

    if (command === 'toggle-recording') {
      if (state.phase === 'idle') {
        const targetTab =
          commandTab?.id !== undefined && isInjectableUrl(commandTab.url)
            ? commandTab
            : await findActiveNormalTab();

        if (targetTab?.id !== undefined) {
          const res = await startRecording({ tabId: targetTab.id });
          if (!res.ok && res.needsInvocation) {
            // In Dia/Chromium, some custom shortcuts don't grant activeTab before first icon click — open popup so user can start in 1 click
            try {
              await chrome.action.openPopup(
                targetTab.windowId !== undefined
                  ? { windowId: targetTab.windowId }
                  : undefined,
              );
            } catch {
              // Ignore if browser blocks programmatic openPopup
            }
          }
        }
      } else if (state.phase === 'recording' || state.phase === 'paused') {
        await stopRecording(false);
      }
      return;
    }

    if (command === 'toggle-pause') {
      if (state.phase === 'recording' || state.phase === 'paused') {
        await togglePause();
      }
      return;
    }

    if (command === 'toggle-mic') {
      if (state.phase === 'recording' || state.phase === 'paused') {
        await toggleMicMute();
      }
    }
  })();
});

// Central message router (UI <-> Background <-> Offscreen)
chrome.runtime.onMessage.addListener(
  (message: RuntimeMessage, _sender, sendResponse) => {
    if (!message || typeof message.type !== 'string') {
      return false;
    }

    // Do not intercept messages destined for offscreen
    if (
      message.type === 'offscreen:start' ||
      message.type === 'offscreen:stop' ||
      message.type === 'offscreen:toggle-pause' ||
      message.type === 'offscreen:set-mic-muted' ||
      message.type === 'offscreen:update-filename' ||
      message.type === 'offscreen:flush-opfs' ||
      message.type === 'offscreen:delete-opfs'
    ) {
      return false;
    }

    switch (message.type) {
      // --- UI -> Background ---
      case 'ui:start-recording': {
        void startRecording({
          tabId: message.tabId,
          callTitle: message.callTitle,
          platform: message.platform,
          tabUrl: message.tabUrl,
          tabTitle: message.tabTitle,
        }).then(sendResponse);
        return true;
      }

      case 'ui:stop-recording': {
        void stopRecording(Boolean(message.discard)).then(sendResponse);
        return true;
      }

      case 'ui:toggle-pause': {
        void togglePause().then(sendResponse);
        return true;
      }

      case 'ui:toggle-mic-mute': {
        void toggleMicMute().then(sendResponse);
        return true;
      }

      case 'ui:update-call-title': {
        void updateActiveCallTitle(message.callTitle).then(sendResponse);
        return true;
      }

      case 'ui:detect-tab-call': {
        void detectCallForTab(message.tabId)
          .then((info) => sendResponse({ ok: true, info }))
          .catch((err) =>
            sendResponse({
              ok: false,
              error: err instanceof Error ? err.message : 'Ошибка определения вкладки',
            }),
          );
        return true;
      }

      case 'ui:open-setup': {
        void openSetupPage({ section: message.section }).then(() =>
          sendResponse({ ok: true }),
        );
        return true;
      }

      case 'ui:toggle-hud': {
        void toggleFloatingHud().then(sendResponse);
        return true;
      }

      case 'ui:flush-opfs-item': {
        void handleFlushOpfsItem({
          opfsKey: message.opfsKey,
          filename: message.filename,
          entryId: message.entryId,
        }).then(sendResponse);
        return true;
      }

      case 'ui:download-opfs-item': {
        void handleDownloadOpfsItem({
          opfsKey: message.opfsKey,
          filename: message.filename,
          entryId: message.entryId,
        }).then(sendResponse);
        return true;
      }

      case 'ui:delete-opfs-item': {
        void handleDeleteOpfsItem({
          opfsKey: message.opfsKey,
          entryId: message.entryId,
        }).then(sendResponse);
        return true;
      }

      case 'ui:clear-error': {
        void patchRecordingState({ error: null }).then(() =>
          sendResponse({ ok: true }),
        );
        return true;
      }

      case 'ui:clear-notice': {
        void patchRecordingState({ lastNotice: null }).then(() =>
          sendResponse({ ok: true }),
        );
        return true;
      }

      case 'hud:get-state': {
        void getRecordingState().then((state) => sendResponse({ state }));
        return true;
      }

      case 'hud:dismissed': {
        hudDismissedForSession = true;
        void removeHudFromAllTabs().then(() => sendResponse({ ok: true }));
        return true;
      }

      // --- Offscreen -> Background ---
      case 'offscreen:started': {
        void (async () => {
          const next = await patchRecordingState({
            phase: 'recording',
            mimeType: message.mimeType,
            storageMode: message.storageMode,
            filename: message.actualFilename,
            micEnabled: message.micActive,
            error: message.micError ?? null,
          });
          await updateActionIndicator(next);
          startBadgeTimer();
          const prefs = await getPreferences();
          if (prefs.openFloatingHud && !hudDismissedForSession) {
            const hudTarget = next.tabId ?? (await findActiveNormalTab())?.id;
            if (hudTarget !== null && hudTarget !== undefined) {
              void moveHudToTab(hudTarget);
            }
          }
          sendResponse({ ok: true });
        })();
        return true;
      }

      case 'offscreen:progress': {
        void (async () => {
          const current = await getRecordingState();
          if (
            current.recordingId === message.recordingId &&
            (current.phase === 'recording' || current.phase === 'paused')
          ) {
            await patchRecordingState({ bytesWritten: message.bytesWritten });
          }
          sendResponse({ ok: true });
        })();
        return true;
      }

      case 'offscreen:paused': {
        void (async () => {
          const current = await getRecordingState();
          if (current.recordingId !== message.recordingId) {
            sendResponse({ ok: true });
            return;
          }
          if (message.paused) {
            const next = await patchRecordingState({
              phase: 'paused',
              pausedAt: current.pausedAt ?? Date.now(),
            });
            await updateActionIndicator(next);
          } else {
            const addedPause =
              current.pausedAt !== null
                ? Math.max(0, Date.now() - current.pausedAt)
                : 0;
            const next = await patchRecordingState({
              phase: 'recording',
              pausedAt: null,
              accumulatedPausedMs: current.accumulatedPausedMs + addedPause,
            });
            await updateActionIndicator(next);
          }
          sendResponse({ ok: true });
        })();
        return true;
      }

      case 'offscreen:finished': {
        void handleOffscreenFinished(message).then(() =>
          sendResponse({ ok: true }),
        );
        return true;
      }

      case 'offscreen:error': {
        void (async () => {
          const current = await getRecordingState();
          stopBadgeTimer();
          const resetState: RecordingState = {
            ...INITIAL_RECORDING_STATE,
            error: message.error,
            lastNotice: current.lastNotice,
          };
          await setRecordingState(resetState);
          await updateActionIndicator(resetState);
          sendResponse({ ok: true });
        })();
        return true;
      }

      default:
        return false;
    }
  },
);
