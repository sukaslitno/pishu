import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { APP_AVATAR_PATH, APP_NAME } from '../shared/brand';
import { getSupportedFormats } from '../shared/codecs';
import {
  getSavedFolderHandle,
  queryFolderPermission,
} from '../shared/folderHandle';
import {
  AlertCircleIcon,
  BackArrowIcon,
  CheckCircleIcon,
  CheckMiniIcon,
  ChevronRightIcon,
  ClockIcon,
  CloseIcon,
  GearIcon,
  MicIcon,
  MoonIcon,
  PauseIcon,
  PlayIcon,
  ResetIcon,
  StopIcon,
  SunIcon,
  XCircleIcon,
} from '../shared/icons';
import {
  cleanTabTitle,
  formatBytes,
  formatDuration,
  getPlatformLabel,
} from '../shared/naming';
import {
  clearHistory,
  getHistory,
  getPreferences,
  getRecordingState,
  onHistoryChange,
  onPreferencesChange,
  onRecordingStateChange,
  removeHistoryEntry,
  savePreferences,
} from '../shared/storage';
import { applyTheme } from '../shared/theme';
import {
  DEFAULT_PREFERENCES,
  INITIAL_RECORDING_STATE,
  type AppTheme,
  type AudioLevels,
  type CallPlatform,
  type DetectedCallInfo,
  type FolderPermissionState,
  type QualityPreset,
  type RecordingHistoryEntry,
  type RecordingState,
  type RuntimeMessage,
  type UserPreferences,
} from '../shared/types';

type PopupView = 'main' | 'history' | 'settings';
type MicPermissionStatus = 'granted' | 'prompt' | 'denied' | 'unknown';

interface ActiveTabMeta {
  tabId: number | null;
  url: string;
  rawTitle: string;
  platform: CallPlatform;
  platformLabel: string;
  detectedTitle: string;
  isCapturable: boolean;
}

function isCapturableUrl(url: string): boolean {
  if (!url) return false;
  return /^(https?|file):\/\//i.test(url);
}

function sendRuntimeMessage<T = unknown>(message: RuntimeMessage): Promise<T> {
  return new Promise((resolve, reject) => {
    try {
      chrome.runtime.sendMessage(message, (response: T) => {
        const lastErr = chrome.runtime.lastError;
        if (lastErr) {
          reject(new Error(lastErr.message));
          return;
        }
        resolve(response);
      });
    } catch (err) {
      reject(err);
    }
  });
}

function openSetupPage(section?: 'folder' | 'mic' | 'settings' | 'pending'): void {
  const url = chrome.runtime.getURL(
    section ? `src/setup/index.html?section=${section}` : 'src/setup/index.html',
  );
  sendRuntimeMessage({ type: 'ui:open-setup', section }).catch(() => {
    chrome.tabs.create({ url }).catch(() => {
      window.open(url, '_blank');
    });
  });
}

function computeElapsedSec(state: RecordingState, nowMs: number): number {
  if (!state.startedAt) return 0;
  const effectiveNow =
    state.phase === 'paused' && state.pausedAt ? state.pausedAt : nowMs;
  const elapsedMs = Math.max(
    0,
    effectiveNow - state.startedAt - state.accumulatedPausedMs,
  );
  return Math.floor(elapsedMs / 1000);
}

function formatHistoryDate(timestamp: number): string {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  const isToday =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();

  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');

  if (isToday) {
    return `Сегодня, ${hh}:${mm}`;
  }
  const dd = String(date.getDate()).padStart(2, '0');
  const mo = String(date.getMonth() + 1).padStart(2, '0');
  return `${dd}.${mo}, ${hh}:${mm}`;
}

function extractDetectedInfo(raw: unknown): DetectedCallInfo | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const candidate =
    obj.info && typeof obj.info === 'object'
      ? (obj.info as Record<string, unknown>)
      : obj.data && typeof obj.data === 'object'
        ? (obj.data as Record<string, unknown>)
        : obj;

  if (typeof candidate.title === 'string' && typeof candidate.platform === 'string') {
    return {
      title: candidate.title,
      platform: candidate.platform as CallPlatform,
      platformLabel:
        typeof candidate.platformLabel === 'string'
          ? candidate.platformLabel
          : getPlatformLabel(candidate.platform as CallPlatform),
      url: typeof candidate.url === 'string' ? candidate.url : '',
      rawTitle: typeof candidate.rawTitle === 'string' ? candidate.rawTitle : '',
    };
  }
  return null;
}

export function Popup() {
  const [view, setView] = useState<PopupView>('main');
  const [prefs, setPrefs] = useState<UserPreferences>(DEFAULT_PREFERENCES);
  const [recState, setRecState] = useState<RecordingState>(INITIAL_RECORDING_STATE);
  const [history, setHistory] = useState<RecordingHistoryEntry[]>([]);

  const [tabMeta, setTabMeta] = useState<ActiveTabMeta>({
    tabId: null,
    url: '',
    rawTitle: '',
    platform: 'web',
    platformLabel: 'Вкладка',
    detectedTitle: '',
    isCapturable: true,
  });

  const [callTitleInput, setCallTitleInput] = useState('');
  const [titleManuallyEdited, setTitleManuallyEdited] = useState(false);

  const [activeTitleDraft, setActiveTitleDraft] = useState('');
  const [titleSavedFlash, setTitleSavedFlash] = useState(false);

  const [folderHandle, setFolderHandle] = useState<FileSystemDirectoryHandle | null>(null);
  const [folderPerm, setFolderPerm] = useState<FolderPermissionState>('missing');
  const [micPerm, setMicPerm] = useState<MicPermissionStatus>('unknown');

  const [levels, setLevels] = useState<AudioLevels>({ tab: 0, mic: 0 });
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [localError, setLocalError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [confirmClearHistory, setConfirmClearHistory] = useState(false);

  const discardTimerRef = useRef<number | null>(null);
  const clearHistTimerRef = useRef<number | null>(null);
  const titleUpdateDebounceRef = useRef<number | null>(null);
  const titleFlashTimerRef = useRef<number | null>(null);

  const supportedFormats = useMemo(() => getSupportedFormats(), []);

  const refreshFolderStatus = useCallback(async () => {
    try {
      const handle = await getSavedFolderHandle();
      setFolderHandle(handle);
      if (!handle) {
        setFolderPerm('missing');
        return;
      }
      const perm = await queryFolderPermission(handle);
      setFolderPerm(perm);
    } catch {
      setFolderHandle(null);
      setFolderPerm('missing');
    }
  }, []);

  const refreshMicPermission = useCallback(async () => {
    try {
      if (!navigator.permissions?.query) {
        setMicPerm('unknown');
        return;
      }
      const status = await navigator.permissions.query({
        name: 'microphone' as PermissionName,
      });
      setMicPerm(status.state);
    } catch {
      setMicPerm('unknown');
    }
  }, []);

  // Initial load & subscriptions
  useEffect(() => {
    let active = true;

    Promise.all([getPreferences(), getRecordingState(), getHistory()]).then(
      ([loadedPrefs, loadedState, loadedHistory]) => {
        if (!active) return;
        setPrefs(loadedPrefs);
        applyTheme(loadedPrefs.theme);
        setRecState(loadedState);
        setActiveTitleDraft(loadedState.callTitle);
        setHistory(loadedHistory);
      },
    );

    refreshFolderStatus();
    refreshMicPermission();

    const unsubPrefs = onPreferencesChange((next) => {
      setPrefs(next);
      applyTheme(next.theme);
    });
    const unsubState = onRecordingStateChange((next) => {
      setRecState(next);
      setActiveTitleDraft((prev) =>
        next.phase === 'idle' ? '' : next.callTitle || prev,
      );
      if (next.phase === 'idle') {
        setConfirmDiscard(false);
      }
    });
    const unsubHistory = onHistoryChange((next) => setHistory(next));

    return () => {
      active = false;
      unsubPrefs();
      unsubState();
      unsubHistory();
    };
  }, [refreshFolderStatus, refreshMicPermission]);

  // Escape closes subview
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && view !== 'main') {
        setView('main');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [view]);

  // Detect active tab and call title on mount
  useEffect(() => {
    let cancelled = false;

    async function detectActiveTab() {
      try {
        let tabs = await chrome.tabs.query({
          active: true,
          lastFocusedWindow: true,
          windowType: 'normal',
        });
        let activeTab = tabs.find(
          (t) =>
            typeof t.id === 'number' && !t.url?.startsWith('chrome-extension://'),
        );
        if (!activeTab) {
          tabs = await chrome.tabs.query({ active: true, windowType: 'normal' });
          activeTab =
            tabs.find(
              (t) => typeof t.id === 'number' && isCapturableUrl(t.url ?? ''),
            ) ?? tabs[0];
        }
        if (!activeTab || typeof activeTab.id !== 'number' || cancelled) {
          return;
        }
        const url = activeTab.url ?? '';
        const rawTitle = activeTab.title ?? '';
        const capturable = isCapturableUrl(url);
        const fallback = cleanTabTitle(rawTitle, url);

        if (!cancelled) {
          setTabMeta({
            tabId: activeTab.id,
            url,
            rawTitle,
            platform: fallback.platform,
            platformLabel: fallback.platformLabel,
            detectedTitle: fallback.title,
            isCapturable: capturable,
          });
          setCallTitleInput((prev) => (prev ? prev : fallback.title));
        }

        if (!capturable) return;

        try {
          const resp = await sendRuntimeMessage({
            type: 'ui:detect-tab-call',
            tabId: activeTab.id,
          });
          const detected = extractDetectedInfo(resp);
          if (detected && !cancelled) {
            setTabMeta({
              tabId: activeTab.id,
              url: detected.url || url,
              rawTitle: detected.rawTitle || rawTitle,
              platform: detected.platform,
              platformLabel: detected.platformLabel,
              detectedTitle: detected.title,
              isCapturable: true,
            });
            setTitleManuallyEdited((wasEdited) => {
              if (!wasEdited) {
                setCallTitleInput(detected.title);
              }
              return wasEdited;
            });
          }
        } catch {
          // Fallback already populated via cleanTabTitle
        }
      } catch {
        // Ignore tab query errors
      }
    }

    detectActiveTab();
    return () => {
      cancelled = true;
    };
  }, []);

  const isActiveRecording =
    recState.phase === 'recording' || recState.phase === 'paused';

  useEffect(() => {
    if (!isActiveRecording) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 250);
    return () => window.clearInterval(id);
  }, [isActiveRecording]);

  // Connect live audio-levels port while recording
  useEffect(() => {
    if (!isActiveRecording) {
      setLevels({ tab: 0, mic: 0 });
      return;
    }

    let port: chrome.runtime.Port | null = null;
    try {
      port = chrome.runtime.connect({ name: 'audio-levels' });
      port.onMessage.addListener((msg: unknown) => {
        if (!msg || typeof msg !== 'object') return;
        const m = msg as Partial<AudioLevels> & { levels?: AudioLevels };
        const src = m.levels ?? m;
        if (typeof src.tab === 'number' && typeof src.mic === 'number') {
          setLevels({
            tab: Math.max(0, Math.min(1, src.tab)),
            mic: Math.max(0, Math.min(1, src.mic)),
          });
        }
      });
    } catch {
      // Offscreen document may not be connected yet
    }

    return () => {
      try {
        port?.disconnect();
      } catch {
        // Ignore
      }
    };
  }, [isActiveRecording]);

  useEffect(() => {
    return () => {
      if (discardTimerRef.current) window.clearTimeout(discardTimerRef.current);
      if (clearHistTimerRef.current) window.clearTimeout(clearHistTimerRef.current);
      if (titleUpdateDebounceRef.current)
        window.clearTimeout(titleUpdateDebounceRef.current);
      if (titleFlashTimerRef.current) window.clearTimeout(titleFlashTimerRef.current);
    };
  }, []);

  const updatePrefs = useCallback(async (patch: Partial<UserPreferences>) => {
    if (patch.theme) {
      applyTheme(patch.theme);
    }
    setPrefs((prev) => ({ ...prev, ...patch }));
    await savePreferences(patch);
  }, []);

  const handleStartRecording = async () => {
    if (!tabMeta.tabId || !tabMeta.isCapturable) return;
    setLocalError(null);
    setBusyAction('start');

    try {
      const finalTitle =
        callTitleInput.trim() || tabMeta.detectedTitle || tabMeta.platformLabel;

      const resp = (await sendRuntimeMessage({
        type: 'ui:start-recording',
        tabId: tabMeta.tabId,
        callTitle: finalTitle,
        platform: tabMeta.platform,
        tabUrl: tabMeta.url,
        tabTitle: tabMeta.rawTitle,
      })) as { ok?: boolean; error?: string } | undefined;

      if (resp && resp.ok === false && resp.error) {
        setLocalError(resp.error);
      }
    } catch (err) {
      setLocalError(
        err instanceof Error ? err.message : 'Не удалось начать запись вкладки',
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleStopRecording = async (discard = false) => {
    setLocalError(null);
    setBusyAction(discard ? 'discard' : 'stop');
    try {
      await sendRuntimeMessage({ type: 'ui:stop-recording', discard });
    } catch (err) {
      setLocalError(
        err instanceof Error ? err.message : 'Не удалось остановить запись',
      );
    } finally {
      setBusyAction(null);
      setConfirmDiscard(false);
    }
  };

  const handleDiscardClick = () => {
    if (!confirmDiscard) {
      setConfirmDiscard(true);
      if (discardTimerRef.current) window.clearTimeout(discardTimerRef.current);
      discardTimerRef.current = window.setTimeout(() => {
        setConfirmDiscard(false);
      }, 4000);
      return;
    }
    if (discardTimerRef.current) window.clearTimeout(discardTimerRef.current);
    handleStopRecording(true);
  };

  const handleTogglePause = () => {
    sendRuntimeMessage({ type: 'ui:toggle-pause' }).catch(() => {});
  };

  const handleToggleMicMute = () => {
    sendRuntimeMessage({ type: 'ui:toggle-mic-mute' }).catch(() => {});
  };

  const handleToggleHud = () => {
    sendRuntimeMessage({ type: 'ui:toggle-hud' }).catch(() => {});
  };

  const commitActiveTitle = useCallback((value: string) => {
    const trimmed = value.trim();
    if (!trimmed) return;
    sendRuntimeMessage({
      type: 'ui:update-call-title',
      callTitle: trimmed,
    })
      .then(() => {
        setTitleSavedFlash(true);
        if (titleFlashTimerRef.current) {
          window.clearTimeout(titleFlashTimerRef.current);
        }
        titleFlashTimerRef.current = window.setTimeout(() => {
          setTitleSavedFlash(false);
        }, 1400);
      })
      .catch(() => {});
  }, []);

  const handleActiveTitleChange = (value: string) => {
    setActiveTitleDraft(value);
    if (titleUpdateDebounceRef.current) {
      window.clearTimeout(titleUpdateDebounceRef.current);
    }
    titleUpdateDebounceRef.current = window.setTimeout(() => {
      commitActiveTitle(value);
    }, 550);
  };

  const handleFlushOpfs = async (
    opfsKey: string,
    filename: string,
    entryId?: string,
  ) => {
    setLocalError(null);
    setBusyAction(`flush-${opfsKey}`);
    try {
      if (!folderHandle) {
        openSetupPage('pending');
        return;
      }
      const perm = await queryFolderPermission(folderHandle);
      setFolderPerm(perm);
      if (perm !== 'granted') {
        openSetupPage('pending');
        return;
      }

      const resp = (await sendRuntimeMessage({
        type: 'ui:flush-opfs-item',
        opfsKey,
        filename,
        entryId,
      })) as { ok?: boolean; error?: string } | undefined;

      if (resp && resp.ok === false && resp.error) {
        setLocalError(resp.error);
      }
    } catch {
      openSetupPage('pending');
    } finally {
      setBusyAction(null);
    }
  };

  const handleDownloadOpfs = async (
    opfsKey: string,
    filename: string,
    entryId?: string,
  ) => {
    setLocalError(null);
    setBusyAction(`dl-${opfsKey}`);
    try {
      await sendRuntimeMessage({
        type: 'ui:download-opfs-item',
        opfsKey,
        filename,
        entryId,
      });
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : 'Не удалось скачать запись');
    } finally {
      setBusyAction(null);
    }
  };

  const handleDeleteOpfs = async (opfsKey: string, entryId?: string) => {
    setBusyAction(`del-${opfsKey}`);
    try {
      await sendRuntimeMessage({
        type: 'ui:delete-opfs-item',
        opfsKey,
        entryId,
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleQualityChip = (preset: QualityPreset, fps: 15 | 24 | 30 | 60) => {
    updatePrefs({ quality: preset, fps });
  };

  const handleClearHistory = async () => {
    if (!confirmClearHistory) {
      setConfirmClearHistory(true);
      if (clearHistTimerRef.current) window.clearTimeout(clearHistTimerRef.current);
      clearHistTimerRef.current = window.setTimeout(() => {
        setConfirmClearHistory(false);
      }, 3500);
      return;
    }
    if (clearHistTimerRef.current) window.clearTimeout(clearHistTimerRef.current);
    setConfirmClearHistory(false);
    await clearHistory();
  };

  const pendingOpfsCount = useMemo(
    () => history.filter((item) => item.status === 'pending-opfs').length,
    [history],
  );

  const activeQualityKey =
    prefs.quality === 'compact'
      ? '720p'
      : prefs.quality === 'high'
        ? '1080pHigh'
        : '1080p';

  const elapsedSec = computeElapsedSec(recState, nowMs);
  const effectiveError = localError || recState.error;

  const folderDisplayName =
    prefs.destination === 'downloads'
      ? `Загрузки / ${prefs.downloadsSubfolder || APP_NAME}`
      : prefs.folderName || folderHandle?.name || 'Выбрать папку';

  const folderNeedsConfirm =
    prefs.destination === 'folder' &&
    Boolean(folderHandle) &&
    folderPerm === 'prompt';

  const folderUnset =
    prefs.destination === 'folder' && !folderHandle && !prefs.folderName;

  // Live combined audio energy drives the 4-bar wave inside the avatar orb
  const combinedEnergy = Math.max(
    recState.tabAudioEnabled ? levels.tab : 0,
    recState.micEnabled && !recState.micMuted ? levels.mic : 0,
  );
  const orbLive = recState.phase === 'recording';

  // Status dot & short status label
  const platformLabel = isActiveRecording
    ? getPlatformLabel(recState.platform)
    : tabMeta.platform !== 'web'
      ? tabMeta.platformLabel
      : null;

  let statusDotClass = '';
  let statusText = platformLabel ? `Готов · ${platformLabel}` : 'Готов к\u00A0записи';
  if (recState.phase === 'recording') {
    statusDotClass = 'is-rec';
    statusText = platformLabel ? `Запись · ${platformLabel}` : 'Идёт запись';
  } else if (recState.phase === 'paused') {
    statusDotClass = 'is-paused';
    statusText = 'На паузе';
  } else if (recState.phase === 'starting') {
    statusText = 'Запускаем…';
  } else if (recState.phase === 'saving') {
    statusText = 'Сохраняем…';
  } else if (!tabMeta.isCapturable) {
    statusText = 'Откройте вкладку';
  }

  const waveScale = (factor: number) =>
    Math.max(0.28, Math.min(1.25, 0.34 + combinedEnergy * factor));

  // HISTORY VIEW
  if (view === 'history') {
    return (
      <div className="popup-frame app-fade-in">
        <header className="subview-header">
          <div className="subview-header-left">
            <button
              type="button"
              className="circle-icon-btn"
              title="Назад (Esc)"
              aria-label="Вернуться"
              onClick={() => setView('main')}
            >
              <BackArrowIcon />
            </button>
            <h2 className="subview-title">История</h2>
          </div>

          {history.length > 0 && (
            <button
              type="button"
              className={`text-action-btn ${confirmClearHistory ? 'is-danger' : ''}`}
              onClick={handleClearHistory}
            >
              {confirmClearHistory ? 'Очистить всё?' : 'Очистить'}
            </button>
          )}
        </header>

        {history.length === 0 ? (
          <div className="empty-card">
            <div className="empty-title">Записей пока нет</div>
            <div className="empty-sub">
              Откройте звонок и{'\u00A0'}нажмите «Записать»{'\u00A0'}— файлы появятся здесь
            </div>
          </div>
        ) : (
          <div className="history-list">
            {history.map((item) => {
              const isPending = item.status === 'pending-opfs';
              return (
                <article key={item.id} className="history-item">
                  <div className="history-item-top">
                    <div className="history-title" title={item.filename}>
                      {item.title || item.filename}
                    </div>
                    <button
                      type="button"
                      className="banner-close"
                      title="Удалить из истории"
                      aria-label="Удалить из истории"
                      onClick={() => {
                        if (isPending && item.opfsKey) {
                          handleDeleteOpfs(item.opfsKey, item.id);
                        } else {
                          removeHistoryEntry(item.id);
                        }
                      }}
                    >
                      <CloseIcon />
                    </button>
                  </div>

                  <div className="history-meta app-tabular">
                    <span>{item.platformLabel}</span>
                    <span>·</span>
                    <span>{formatHistoryDate(item.startedAt)}</span>
                    <span>·</span>
                    <span>{formatDuration(item.durationSec)}</span>
                    <span>·</span>
                    <span>{formatBytes(item.bytes)}</span>
                  </div>

                  <div className="history-status">
                    <span
                      className={`status-icon ${isPending ? 'is-warn' : 'is-ok'}`}
                    >
                      {isPending ? <AlertCircleIcon /> : <CheckCircleIcon />}
                    </span>
                    <span>
                      {isPending
                        ? 'Ждёт сохранения'
                        : item.locationLabel || 'Сохранено'}
                    </span>
                  </div>

                  {isPending && item.opfsKey && (
                    <div className="history-actions">
                      <button
                        type="button"
                        className="pill-btn pill-btn-accent is-sm"
                        disabled={busyAction === `flush-${item.opfsKey}`}
                        onClick={() =>
                          handleFlushOpfs(item.opfsKey!, item.filename, item.id)
                        }
                      >
                        В папку
                      </button>
                      <button
                        type="button"
                        className="pill-btn is-sm"
                        disabled={busyAction === `dl-${item.opfsKey}`}
                        onClick={() =>
                          handleDownloadOpfs(item.opfsKey!, item.filename, item.id)
                        }
                      >
                        Скачать
                      </button>
                      <button
                        type="button"
                        className="pill-btn pill-btn-danger is-sm"
                        disabled={busyAction === `del-${item.opfsKey}`}
                        onClick={() => handleDeleteOpfs(item.opfsKey!, item.id)}
                      >
                        Удалить
                      </button>
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </div>
    );
  }

  // QUICK SETTINGS VIEW
  if (view === 'settings') {
    const handleThemeSelect = (nextTheme: AppTheme) => {
      updatePrefs({ theme: nextTheme });
    };

    return (
      <div className="popup-frame app-fade-in">
        <header className="subview-header">
          <div className="subview-header-left">
            <button
              type="button"
              className="circle-icon-btn"
              title="Назад (Esc)"
              aria-label="Вернуться"
              onClick={() => setView('main')}
            >
              <BackArrowIcon />
            </button>
            <h2 className="subview-title">Настройки</h2>
          </div>
        </header>

        <div className="settings-stack">
          <section className="settings-group">
            <div className="group-title">Запись</div>

            <div className="toggle-item">
              <div>
                <span className="toggle-label">Звук вкладки</span>
                <span className="toggle-label-sub">Собеседники со{'\u00A0'}страницы</span>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={prefs.recordTabAudio}
                aria-label="Записывать звук вкладки"
                className="app-switch"
                onClick={() =>
                  updatePrefs({ recordTabAudio: !prefs.recordTabAudio })
                }
              />
            </div>

            <div className="toggle-item">
              <div>
                <span className="toggle-label">Микрофон</span>
                <span className="toggle-label-sub">
                  {prefs.micDeviceLabel || 'Системный по умолчанию'}
                </span>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={prefs.recordMic}
                aria-label="Записывать микрофон"
                className="app-switch"
                onClick={() => updatePrefs({ recordMic: !prefs.recordMic })}
              />
            </div>

            <div className="toggle-item">
              <span className="toggle-label">Плавающая пилюля</span>
              <button
                type="button"
                role="switch"
                aria-checked={prefs.openFloatingHud}
                aria-label="Показывать плавающую пилюлю"
                className="app-switch"
                onClick={() =>
                  updatePrefs({ openFloatingHud: !prefs.openFloatingHud })
                }
              />
            </div>

            <div className="toggle-item">
              <span className="toggle-label">Формат</span>
              <div className="compact-segmented" role="group" aria-label="Формат">
                <button
                  type="button"
                  className="compact-segment-btn"
                  disabled={!supportedFormats.mp4}
                  aria-pressed={prefs.format === 'mp4'}
                  onClick={() => updatePrefs({ format: 'mp4' })}
                >
                  MP4
                </button>
                <button
                  type="button"
                  className="compact-segment-btn"
                  disabled={!supportedFormats.webm}
                  aria-pressed={prefs.format === 'webm'}
                  onClick={() => updatePrefs({ format: 'webm' })}
                >
                  WebM
                </button>
              </div>
            </div>
          </section>

          <section className="settings-group">
            <div className="group-title">Интерфейс</div>

            <div className="toggle-item">
              <span className="toggle-label">Тема</span>
              <div className="compact-segmented" role="group" aria-label="Тема">
                <button
                  type="button"
                  className="compact-segment-btn is-icon"
                  aria-pressed={prefs.theme !== 'light'}
                  aria-label="Тёмная тема"
                  title="Тёмная тема"
                  onClick={() => handleThemeSelect('dark')}
                >
                  <MoonIcon />
                </button>
                <button
                  type="button"
                  className="compact-segment-btn is-icon"
                  aria-pressed={prefs.theme === 'light'}
                  aria-label="Светлая тема"
                  title="Светлая тема"
                  onClick={() => handleThemeSelect('light')}
                >
                  <SunIcon />
                </button>
              </div>
            </div>
          </section>

          <button
            type="button"
            className="select-row is-clickable"
            onClick={() => openSetupPage('settings')}
          >
            <span className="select-row-value">Все настройки</span>
            <span className="select-row-value-wrap">
              <span className="select-row-label">Папка, микрофон, имя</span>
              <span className="select-row-chevron">
                <ChevronRightIcon />
              </span>
            </span>
          </button>
        </div>
      </div>
    );
  }

  // MAIN VIEW
  return (
    <main className="popup-frame">
      {/* 1. Header with avatar orb & live speech wave */}
      <header className="main-header">
        <div className="brand-group">
          <div
            className={`app-orb ${orbLive ? 'is-live' : ''} ${
              recState.phase === 'paused' ? 'is-paused-orb' : ''
            }`}
          >
            <img src={APP_AVATAR_PATH} alt="" draggable={false} />
            <div className="hdl-wave" aria-hidden="true">
              <i style={{ transform: `scaleY(${waveScale(0.9)})` }} />
              <i style={{ transform: `scaleY(${waveScale(1.35)})` }} />
              <i style={{ transform: `scaleY(${waveScale(1.15)})` }} />
              <i style={{ transform: `scaleY(${waveScale(0.8)})` }} />
            </div>
          </div>

          <div className="brand-titles">
            <h1 className="app-title">{APP_NAME}</h1>
            <div className="status-row">
              <span className={`status-dot ${statusDotClass}`} aria-hidden="true" />
              <span className={`status-label ${orbLive ? 'is-rec' : ''}`}>
                {statusText}
              </span>
            </div>
          </div>
        </div>

        <div className="header-actions">
          <div className="icon-btn-wrap">
            <button
              type="button"
              className="circle-icon-btn"
              title="История записей"
              aria-label="История записей"
              onClick={() => setView('history')}
            >
              <ClockIcon />
            </button>
            {pendingOpfsCount > 0 && <span className="badge-dot" />}
          </div>

          <button
            type="button"
            className="circle-icon-btn"
            title="Настройки"
            aria-label="Настройки"
            onClick={() => setView('settings')}
          >
            <GearIcon />
          </button>
        </div>
      </header>

      {/* Error Banner (hidden in normal state) */}
      {effectiveError && (
        <section className="banner app-fade-in" role="alert">
          <div className="banner-left">
            <span className="status-icon is-danger banner-icon" aria-hidden="true">
              <XCircleIcon />
            </span>
            <div className="banner-body">
              <div className="banner-title">
                {isActiveRecording ? 'Обратите внимание' : 'Не вышло'}
              </div>
              <p className="banner-desc">{effectiveError}</p>
            </div>
          </div>
          <button
            type="button"
            className="banner-close"
            aria-label="Закрыть ошибку"
            onClick={() => {
              setLocalError(null);
              if (recState.error) {
                sendRuntimeMessage({ type: 'ui:clear-error' }).catch(() => {});
              }
            }}
          >
            <CloseIcon />
          </button>
        </section>
      )}

      {/* TRANSITION: Starting / Saving */}
      {recState.phase === 'starting' || recState.phase === 'saving' ? (
        <section className="transition-card app-fade-in">
          <div className="spinner" />
          <div className="transition-title">
            {recState.phase === 'starting'
              ? 'Запускаем запись…'
              : 'Сохраняем файл…'}
          </div>
          <div className="transition-sub">
            {recState.filename || 'Не закрывайте браузер'}
          </div>
        </section>
      ) : isActiveRecording ? (
        /* ACTIVE RECORDING / PAUSED */
        <>
          <section className="rec-telemetry app-fade-in">
            <div className="rec-metrics-row">
              <div
                className={`rec-timer app-tabular ${
                  recState.phase === 'paused' ? 'is-paused' : ''
                }`}
              >
                {formatDuration(elapsedSec)}
              </div>
              <div className="rec-meta-col">
                <span className="rec-size app-tabular">
                  {formatBytes(recState.bytesWritten)}
                </span>
                <span className="rec-storage-hint">
                  {recState.storageMode === 'direct-folder'
                    ? 'Сразу в папку'
                    : 'Буфер браузера'}
                </span>
              </div>
            </div>

            <div className="rec-meters">
              <div className="rec-meter-row">
                <span
                  className={`rec-meter-label ${
                    !recState.tabAudioEnabled ? 'is-muted' : ''
                  }`}
                >
                  Вкладка
                </span>
                <div className="rec-meter-track">
                  <div
                    className={`rec-meter-fill ${
                      !recState.tabAudioEnabled ? 'is-muted' : ''
                    }`}
                    style={{
                      transform: `scaleX(${
                        recState.tabAudioEnabled ? Math.max(0.02, levels.tab) : 0
                      })`,
                    }}
                  />
                </div>
              </div>

              <div className="rec-meter-row">
                <span
                  className={`rec-meter-label ${
                    !recState.micEnabled || recState.micMuted ? 'is-muted' : ''
                  }`}
                >
                  Микрофон
                </span>
                <div className="rec-meter-track">
                  <div
                    className={`rec-meter-fill ${
                      !recState.micEnabled || recState.micMuted ? 'is-muted' : ''
                    }`}
                    style={{
                      transform: `scaleX(${
                        recState.micEnabled && !recState.micMuted
                          ? Math.max(0.02, levels.mic)
                          : 0
                      })`,
                    }}
                  />
                </div>
              </div>
            </div>
          </section>

          {/* Hero Row: Stop + Mic Mute */}
          <section className="hero-row" aria-label="Управление записью">
            <button
              type="button"
              className="power-btn is-recording"
              disabled={busyAction === 'stop'}
              onClick={() => handleStopRecording(false)}
            >
              <StopIcon />
              <span>Остановить</span>
            </button>

            <button
              type="button"
              className={`mute-btn ${
                !recState.micEnabled || recState.micMuted ? 'is-muted' : ''
              }`}
              disabled={!recState.micEnabled}
              title={
                !recState.micEnabled
                  ? 'Микрофон отключён'
                  : recState.micMuted
                    ? 'Включить микрофон'
                    : 'Выключить микрофон'
              }
              aria-label="Микрофон"
              aria-pressed={recState.micMuted}
              onClick={handleToggleMicMute}
            >
              <MicIcon muted={!recState.micEnabled || recState.micMuted} />
            </button>
          </section>

          {/* Secondary 3-pill strip: Pause · Pill · Discard */}
          <div className="segmented-track rec-secondary-bar" role="group">
            <button
              type="button"
              className="segment-btn"
              aria-pressed={recState.phase === 'paused'}
              onClick={handleTogglePause}
            >
              {recState.phase === 'paused' ? <PlayIcon /> : <PauseIcon />}
              <span>{recState.phase === 'paused' ? 'Дальше' : 'Пауза'}</span>
            </button>

            <button
              type="button"
              className="segment-btn"
              onClick={handleToggleHud}
            >
              <span>Пилюля</span>
            </button>

            <button
              type="button"
              className={`segment-btn ${confirmDiscard ? 'is-danger' : ''}`}
              disabled={busyAction === 'discard'}
              onClick={handleDiscardClick}
            >
              <span>{confirmDiscard ? 'Удалить?' : 'Отмена'}</span>
            </button>
          </div>

          {/* Live Editable Title Row */}
          <div className="select-row">
            <label htmlFor="active-call-title" className="select-row-label">
              Звонок
            </label>
            <div className="select-row-value-wrap">
              <input
                id="active-call-title"
                type="text"
                className="inline-title-input"
                value={activeTitleDraft}
                placeholder="Название звонка"
                onInput={(e) => handleActiveTitleChange(e.currentTarget.value)}
                onBlur={() => commitActiveTitle(activeTitleDraft)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') e.currentTarget.blur();
                }}
              />
              {titleSavedFlash && (
                <span className="saved-tick" aria-label="Сохранено">
                  <CheckMiniIcon />
                </span>
              )}
            </div>
          </div>
        </>
      ) : (
        /* IDLE VIEW — exact 4-block calm silhouette of «Босс Пиздит» */
        <>
          {/* Last Save Notice Banner (only when present) */}
          {recState.lastNotice && (
            <section className="banner app-fade-in" role="status">
              <div className="banner-left">
                <span
                  className={`status-icon banner-icon ${
                    recState.lastNotice.kind === 'pending-opfs'
                      ? 'is-warn'
                      : recState.lastNotice.kind === 'error'
                        ? 'is-danger'
                        : 'is-ok'
                  }`}
                  aria-hidden="true"
                >
                  {recState.lastNotice.kind === 'pending-opfs' ? (
                    <AlertCircleIcon />
                  ) : recState.lastNotice.kind === 'error' ? (
                    <XCircleIcon />
                  ) : (
                    <CheckCircleIcon />
                  )}
                </span>
                <div className="banner-body">
                  <div
                    className="banner-title"
                    title={recState.lastNotice.filename}
                  >
                    {recState.lastNotice.kind === 'discarded'
                      ? 'Запись удалена'
                      : recState.lastNotice.filename}
                  </div>
                  <p className="banner-desc app-tabular">
                    {recState.lastNotice.kind === 'discarded'
                      ? recState.lastNotice.message
                      : `${formatDuration(recState.lastNotice.durationSec)} · ${formatBytes(recState.lastNotice.bytes)} · ${recState.lastNotice.locationLabel}`}
                  </p>

                  {recState.lastNotice.kind === 'pending-opfs' &&
                    recState.lastNotice.opfsKey && (
                      <div className="banner-actions">
                        <button
                          type="button"
                          className="pill-btn pill-btn-accent is-sm"
                          disabled={
                            busyAction === `flush-${recState.lastNotice.opfsKey}`
                          }
                          onClick={() =>
                            handleFlushOpfs(
                              recState.lastNotice!.opfsKey!,
                              recState.lastNotice!.filename,
                              recState.lastNotice!.id,
                            )
                          }
                        >
                          В папку
                        </button>
                        <button
                          type="button"
                          className="pill-btn is-sm"
                          disabled={
                            busyAction === `dl-${recState.lastNotice.opfsKey}`
                          }
                          onClick={() =>
                            handleDownloadOpfs(
                              recState.lastNotice!.opfsKey!,
                              recState.lastNotice!.filename,
                              recState.lastNotice!.id,
                            )
                          }
                        >
                          Скачать
                        </button>
                      </div>
                    )}
                </div>
              </div>

              <button
                type="button"
                className="banner-close"
                aria-label="Скрыть уведомление"
                onClick={() =>
                  sendRuntimeMessage({ type: 'ui:clear-notice' }).catch(() => {})
                }
              >
                <CloseIcon />
              </button>
            </section>
          )}

          {/* Mic permission blocked notice (only if mic enabled & denied) */}
          {prefs.recordMic && micPerm === 'denied' && (
            <section className="banner app-fade-in" role="alert">
              <div className="banner-left">
                <span className="status-icon is-warn banner-icon" aria-hidden="true">
                  <AlertCircleIcon />
                </span>
                <div className="banner-body">
                  <div className="banner-title">Нет доступа к{'\u00A0'}микрофону</div>
                  <p className="banner-desc">
                    Разрешите доступ, чтобы записать ваш голос
                  </p>
                  <div className="banner-actions">
                    <button
                      type="button"
                      className="pill-btn pill-btn-accent is-sm"
                      onClick={() => openSetupPage('mic')}
                    >
                      Разрешить
                    </button>
                  </div>
                </div>
              </div>
            </section>
          )}

          {/* 2. Hero Action Row: Record + Mic Circle Toggle */}
          <section className="hero-row" aria-label="Управление">
            <button
              type="button"
              className="power-btn"
              disabled={
                !tabMeta.isCapturable || !tabMeta.tabId || busyAction === 'start'
              }
              onClick={handleStartRecording}
            >
              <span className="rec-aperture" aria-hidden="true" />
              <span>Записать</span>
            </button>

            <button
              type="button"
              className={`mute-btn ${!prefs.recordMic ? 'is-muted' : ''}`}
              aria-pressed={!prefs.recordMic}
              title={
                prefs.recordMic
                  ? 'Микрофон включён — нажмите, чтобы выключить'
                  : 'Микрофон выключен — нажмите, чтобы включить'
              }
              aria-label={
                prefs.recordMic ? 'Выключить микрофон' : 'Включить микрофон'
              }
              onClick={() => updatePrefs({ recordMic: !prefs.recordMic })}
            >
              <MicIcon muted={!prefs.recordMic} />
            </button>
          </section>

          {/* 3. Quality — 3 clean pill segments */}
          <section className="section-block" aria-label="Качество записи">
            <div className="section-caption">Качество</div>
            <div className="segmented-track" role="group" aria-label="Качество">
              <button
                type="button"
                className="segment-btn"
                aria-pressed={activeQualityKey === '720p'}
                title="Лёгкий файл · ~5 МБ/мин"
                onClick={() => handleQualityChip('compact', 24)}
              >
                720p
              </button>
              <button
                type="button"
                className="segment-btn"
                aria-pressed={activeQualityKey === '1080p'}
                title="Чёткий текст · ~10 МБ/мин"
                onClick={() => handleQualityChip('standard', 24)}
              >
                1080p
              </button>
              <button
                type="button"
                className="segment-btn"
                aria-pressed={activeQualityKey === '1080pHigh'}
                title="Высокая чёткость · ~19 МБ/мин"
                onClick={() => handleQualityChip('high', 30)}
              >
                Чётко
              </button>
            </div>
          </section>

          {/* 4. Two clean 52px rows: Call Title + Save Folder */}
          <section className="selectors-block" aria-label="Звонок и папка">
            <div className="select-row">
              <label htmlFor="call-title-input" className="select-row-label">
                Звонок
              </label>
              <div className="select-row-value-wrap">
                <input
                  id="call-title-input"
                  type="text"
                  className="inline-title-input"
                  value={callTitleInput}
                  placeholder="Название звонка"
                  onInput={(e) => {
                    setCallTitleInput(e.currentTarget.value);
                    setTitleManuallyEdited(true);
                  }}
                />
                {titleManuallyEdited &&
                  tabMeta.detectedTitle &&
                  callTitleInput !== tabMeta.detectedTitle && (
                    <button
                      type="button"
                      className="inline-reset-btn"
                      title="Вернуть автоназвание"
                      aria-label="Вернуть автоназвание"
                      onClick={() => {
                        setCallTitleInput(tabMeta.detectedTitle);
                        setTitleManuallyEdited(false);
                      }}
                    >
                      <ResetIcon />
                    </button>
                  )}
              </div>
            </div>

            <button
              type="button"
              className="select-row is-clickable"
              onClick={() => openSetupPage('folder')}
            >
              <span className="select-row-label">Папка</span>
              <span className="select-row-value-wrap">
                {folderNeedsConfirm && (
                  <span className="status-icon is-warn" aria-hidden="true">
                    <AlertCircleIcon />
                  </span>
                )}
                <span
                  className={`select-row-value ${folderUnset ? 'is-muted' : ''}`}
                  title={folderDisplayName}
                >
                  {folderNeedsConfirm ? 'Подтвердить доступ' : folderDisplayName}
                </span>
                <span className="select-row-chevron">
                  <ChevronRightIcon />
                </span>
              </span>
            </button>
          </section>

          {!tabMeta.isCapturable && (
            <div className="restricted-hint">
              Откройте вкладку со{'\u00A0'}звонком или{'\u00A0'}сайтом
            </div>
          )}
        </>
      )}
    </main>
  );
}
