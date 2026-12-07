import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { APP_AVATAR_PATH, APP_NAME } from '../shared/brand';
import { getSupportedFormats, QUALITY_PRESETS } from '../shared/codecs';
import {
  clearFolderHandle,
  getSavedFolderHandle,
  pickSaveFolder,
  queryFolderPermission,
  requestFolderPermission,
  supportsDirectoryPicker,
} from '../shared/folderHandle';
import {
  AlertCircleIcon,
  CheckCircleIcon,
  CheckMiniIcon,
  ChevronDownIcon,
  FileVideoIcon,
  MicIcon,
  MoonIcon,
  StopIcon,
  SunIcon,
  XCircleIcon,
} from '../shared/icons';
import {
  FILENAME_PRESETS,
  formatBytes,
  formatCallFilename,
  formatDuration,
} from '../shared/naming';
import {
  getHistory,
  getPreferences,
  onHistoryChange,
  onPreferencesChange,
  savePreferences,
} from '../shared/storage';
import { applyTheme } from '../shared/theme';
import {
  DEFAULT_PREFERENCES,
  type AppTheme,
  type ContainerFormat,
  type FolderPermissionState,
  type QualityPreset,
  type RecordingHistoryEntry,
  type RuntimeMessage,
  type UserPreferences,
} from '../shared/types';

type MicPermissionStatus = 'granted' | 'prompt' | 'denied' | 'unknown';

interface AudioDeviceOption {
  deviceId: string;
  label: string;
}

const TEMPLATE_TOKENS = [
  '{title}',
  '{YYYY}',
  '{MM}',
  '{DD}',
  '{HH}',
  '{mm}',
  '{ss}',
] as const;

const QUALITY_OPTIONS: Array<{ key: QualityPreset; label: string; fps: 15 | 24 | 30 | 60 }> = [
  { key: 'compact', label: '720p', fps: 24 },
  { key: 'standard', label: '1080p', fps: 24 },
  { key: 'high', label: 'Чётко', fps: 30 },
];

const FPS_OPTIONS: Array<15 | 24 | 30 | 60> = [15, 24, 30, 60];

const isMac =
  typeof navigator !== 'undefined' &&
  /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);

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

export function Setup() {
  const [prefs, setPrefs] = useState<UserPreferences>(DEFAULT_PREFERENCES);
  const [history, setHistory] = useState<RecordingHistoryEntry[]>([]);

  const [folderHandle, setFolderHandle] = useState<FileSystemDirectoryHandle | null>(null);
  const [folderPerm, setFolderPerm] = useState<FolderPermissionState>('missing');
  const [folderError, setFolderError] = useState<string | null>(null);

  const [micPerm, setMicPerm] = useState<MicPermissionStatus>('unknown');
  const [micDevices, setMicDevices] = useState<AudioDeviceOption[]>([]);
  const [micError, setMicError] = useState<string | null>(null);
  const [micTesting, setMicTesting] = useState(false);
  const [micLevel, setMicLevel] = useState(0);

  const [opfsBusyKey, setOpfsBusyKey] = useState<string | null>(null);
  const [opfsMessage, setOpfsMessage] = useState<{
    type: 'error' | 'success';
    text: string;
  } | null>(null);

  const [onboardingDoneAck, setOnboardingDoneAck] = useState(false);

  const folderSectionRef = useRef<HTMLElement | null>(null);
  const micSectionRef = useRef<HTMLElement | null>(null);
  const settingsSectionRef = useRef<HTMLElement | null>(null);
  const pendingSectionRef = useRef<HTMLElement | null>(null);
  const templateInputRef = useRef<HTMLInputElement | null>(null);

  const testStreamRef = useRef<MediaStream | null>(null);
  const testAudioCtxRef = useRef<AudioContext | null>(null);
  const testRafRef = useRef<number | null>(null);

  const queryParams = useMemo(() => {
    const params = new URLSearchParams(window.location.search);
    return {
      welcome: params.get('welcome') === '1',
      section: params.get('section') as
        | 'folder'
        | 'mic'
        | 'settings'
        | 'pending'
        | null,
    };
  }, []);

  const supportedFormats = useMemo(() => getSupportedFormats(), []);
  const dirPickerSupported = useMemo(() => supportsDirectoryPicker(), []);

  const refreshFolder = useCallback(async () => {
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

  const refreshMicDevices = useCallback(async () => {
    try {
      if (!navigator.mediaDevices?.enumerateDevices) return;
      const devices = await navigator.mediaDevices.enumerateDevices();
      const inputs = devices
        .filter((d) => d.kind === 'audioinput')
        .map((d, index) => ({
          deviceId: d.deviceId,
          label: d.label || `Микрофон ${index + 1}`,
        }));
      setMicDevices(inputs);
    } catch {
      // Ignore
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
      if (status.state === 'granted') {
        refreshMicDevices();
      }
    } catch {
      setMicPerm('unknown');
    }
  }, [refreshMicDevices]);

  const stopMicTest = useCallback(() => {
    if (testRafRef.current !== null) {
      window.cancelAnimationFrame(testRafRef.current);
      testRafRef.current = null;
    }
    if (testStreamRef.current) {
      for (const track of testStreamRef.current.getTracks()) {
        track.stop();
      }
      testStreamRef.current = null;
    }
    if (testAudioCtxRef.current) {
      testAudioCtxRef.current.close().catch(() => {});
      testAudioCtxRef.current = null;
    }
    setMicTesting(false);
    setMicLevel(0);
  }, []);

  useEffect(() => {
    let active = true;

    Promise.all([getPreferences(), getHistory()]).then(
      ([loadedPrefs, loadedHistory]) => {
        if (!active) return;
        setPrefs(loadedPrefs);
        applyTheme(loadedPrefs.theme);
        setHistory(loadedHistory);
      },
    );

    refreshFolder();
    refreshMicPermission();
    refreshMicDevices();

    const unsubPrefs = onPreferencesChange((next) => {
      setPrefs(next);
      applyTheme(next.theme);
    });
    const unsubHistory = onHistoryChange((next) => setHistory(next));

    const handleDeviceChange = () => {
      refreshMicDevices();
    };
    navigator.mediaDevices?.addEventListener?.('devicechange', handleDeviceChange);

    return () => {
      active = false;
      unsubPrefs();
      unsubHistory();
      navigator.mediaDevices?.removeEventListener?.(
        'devicechange',
        handleDeviceChange,
      );
      stopMicTest();
    };
  }, [refreshFolder, refreshMicPermission, refreshMicDevices, stopMicTest]);

  useEffect(() => {
    if (!queryParams.section) return;
    const map: Record<string, HTMLElement | null> = {
      folder: folderSectionRef.current,
      mic: micSectionRef.current,
      settings: settingsSectionRef.current,
      pending: pendingSectionRef.current,
    };
    const target = map[queryParams.section];
    if (target) {
      window.setTimeout(() => {
        target.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }, 120);
    }
  }, [queryParams.section]);

  const updatePrefs = useCallback(async (patch: Partial<UserPreferences>) => {
    if (patch.theme) {
      applyTheme(patch.theme);
    }
    setPrefs((prev) => ({ ...prev, ...patch }));
    await savePreferences(patch);
  }, []);

  const handleThemeSelect = (nextTheme: AppTheme) => {
    updatePrefs({ theme: nextTheme });
  };

  const handlePickFolder = async () => {
    setFolderError(null);
    try {
      const handle = await pickSaveFolder();
      if (!handle) return;
      setFolderHandle(handle);
      setFolderPerm('granted');
    } catch (err) {
      setFolderError(
        err instanceof Error
          ? err.message
          : 'Не\u00A0удалось выбрать папку. Попробуйте снова',
      );
    }
  };

  const handleRequestFolderPerm = async () => {
    if (!folderHandle) {
      await handlePickFolder();
      return;
    }
    setFolderError(null);
    const next = await requestFolderPermission(folderHandle);
    setFolderPerm(next);
    if (next !== 'granted') {
      setFolderError('Доступ не\u00A0выдан. Выберите папку заново');
    }
  };

  const handleClearFolder = async () => {
    setFolderError(null);
    await clearFolderHandle();
    await updatePrefs({ folderName: '' });
    setFolderHandle(null);
    setFolderPerm('missing');
  };

  const handleRequestMic = async () => {
    setMicError(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      for (const track of stream.getTracks()) {
        track.stop();
      }
      setMicPerm('granted');
      await refreshMicDevices();
    } catch (err) {
      setMicPerm('denied');
      setMicError(
        err instanceof Error && err.name === 'NotAllowedError'
          ? 'Доступ к\u00A0микрофону закрыт. Разрешите его через иконку в\u00A0адресной строке'
          : 'Микрофон не\u00A0найден. Проверьте подключение и\u00A0попробуйте снова',
      );
    }
  };

  const handleToggleMicTest = async () => {
    if (micTesting) {
      stopMicTest();
      return;
    }

    setMicError(null);
    try {
      const audioConstraint: MediaTrackConstraints = prefs.micDeviceId
        ? {
            deviceId: { exact: prefs.micDeviceId },
            echoCancellation: true,
            noiseSuppression: true,
          }
        : {
            echoCancellation: true,
            noiseSuppression: true,
          };

      const stream = await navigator.mediaDevices.getUserMedia({
        audio: audioConstraint,
      });
      setMicPerm('granted');
      refreshMicDevices();

      const audioCtx = new AudioContext();
      const source = audioCtx.createMediaStreamSource(stream);
      const gainNode = audioCtx.createGain();
      gainNode.gain.value = prefs.micGain;
      const analyser = audioCtx.createAnalyser();
      analyser.fftSize = 512;
      analyser.smoothingTimeConstant = 0.72;

      source.connect(gainNode);
      gainNode.connect(analyser);

      testStreamRef.current = stream;
      testAudioCtxRef.current = audioCtx;
      setMicTesting(true);

      const data = new Uint8Array(analyser.fftSize);
      let smoothed = 0;

      const tick = () => {
        analyser.getByteTimeDomainData(data);
        let sumSq = 0;
        for (let i = 0; i < data.length; i += 1) {
          const norm = (data[i] - 128) / 128;
          sumSq += norm * norm;
        }
        const rms = Math.sqrt(sumSq / data.length);
        const scaled = Math.min(1, rms * 3.8);
        smoothed = smoothed * 0.65 + scaled * 0.35;
        setMicLevel(smoothed < 0.01 ? 0 : smoothed);
        testRafRef.current = window.requestAnimationFrame(tick);
      };

      testRafRef.current = window.requestAnimationFrame(tick);
    } catch (err) {
      stopMicTest();
      setMicError(
        err instanceof Error
          ? `Не\u00A0удалось запустить тест: ${err.message}`
          : 'Не\u00A0удалось запустить тест микрофона',
      );
    }
  };

  const handleInsertToken = (token: string) => {
    const input = templateInputRef.current;
    const current = prefs.filenameTemplate;
    if (!input) {
      updatePrefs({ filenameTemplate: `${current}${token}` });
      return;
    }
    const start = input.selectionStart ?? current.length;
    const end = input.selectionEnd ?? current.length;
    const next = `${current.slice(0, start)}${token}${current.slice(end)}`;
    updatePrefs({ filenameTemplate: next });
    window.requestAnimationFrame(() => {
      input.focus();
      const pos = start + token.length;
      input.setSelectionRange(pos, pos);
    });
  };

  const handleFlushOpfs = async (item: RecordingHistoryEntry) => {
    if (!item.opfsKey) return;
    setOpfsMessage(null);
    setOpfsBusyKey(item.opfsKey);
    try {
      let handle = folderHandle;
      if (!handle) {
        handle = await pickSaveFolder();
        if (!handle) return;
        setFolderHandle(handle);
        setFolderPerm('granted');
      } else {
        const perm = await queryFolderPermission(handle);
        if (perm !== 'granted') {
          const requested = await requestFolderPermission(handle);
          setFolderPerm(requested);
          if (requested !== 'granted') {
            setOpfsMessage({
              type: 'error',
              text: 'Нужно подтвердить доступ к\u00A0папке, чтобы перенести файл',
            });
            return;
          }
        }
      }

      const resp = (await sendRuntimeMessage({
        type: 'ui:flush-opfs-item',
        opfsKey: item.opfsKey,
        filename: item.filename,
        entryId: item.id,
      })) as { ok?: boolean; error?: string } | undefined;

      if (resp && resp.ok === false && resp.error) {
        setOpfsMessage({ type: 'error', text: resp.error });
      } else {
        setOpfsMessage({
          type: 'success',
          text: `Файл «${item.filename}» сохранён в\u00A0«${handle.name}»`,
        });
      }
    } catch (err) {
      setOpfsMessage({
        type: 'error',
        text: err instanceof Error ? err.message : 'Не\u00A0удалось перенести запись',
      });
    } finally {
      setOpfsBusyKey(null);
    }
  };

  const handleDownloadOpfs = async (item: RecordingHistoryEntry) => {
    if (!item.opfsKey) return;
    setOpfsMessage(null);
    setOpfsBusyKey(item.opfsKey);
    try {
      await sendRuntimeMessage({
        type: 'ui:download-opfs-item',
        opfsKey: item.opfsKey,
        filename: item.filename,
        entryId: item.id,
      });
      setOpfsMessage({
        type: 'success',
        text: `Файл «${item.filename}» отправлен в\u00A0«Загрузки»`,
      });
    } catch (err) {
      setOpfsMessage({
        type: 'error',
        text: err instanceof Error ? err.message : 'Не\u00A0удалось скачать запись',
      });
    } finally {
      setOpfsBusyKey(null);
    }
  };

  const handleDeleteOpfs = async (item: RecordingHistoryEntry) => {
    if (!item.opfsKey) return;
    setOpfsBusyKey(item.opfsKey);
    try {
      await sendRuntimeMessage({
        type: 'ui:delete-opfs-item',
        opfsKey: item.opfsKey,
        entryId: item.id,
      });
    } finally {
      setOpfsBusyKey(null);
    }
  };

  const handleFinishOnboarding = async () => {
    await updatePrefs({ onboardingCompleted: true });
    setOnboardingDoneAck(true);
  };

  const pendingItems = useMemo(
    () => history.filter((entry) => entry.status === 'pending-opfs'),
    [history],
  );

  const liveFilenamePreview = useMemo(() => {
    const ext: ContainerFormat =
      prefs.format === 'mp4' && !supportedFormats.mp4 ? 'webm' : prefs.format;
    return formatCallFilename({
      title: 'Синк по продукту',
      startedAt: Date.now(),
      template: prefs.filenameTemplate,
      extension: ext,
    });
  }, [prefs.filenameTemplate, prefs.format, supportedFormats.mp4]);

  const showOnboardingFooter =
    queryParams.welcome || !prefs.onboardingCompleted || onboardingDoneAck;

  const activeQualityCfg = QUALITY_PRESETS[prefs.quality] ?? QUALITY_PRESETS.standard;

  const folderStatus =
    folderPerm === 'granted'
      ? { kind: 'ok' as const, text: 'Доступ активен' }
      : folderPerm === 'prompt'
        ? { kind: 'warn' as const, text: 'Нужно подтвердить доступ' }
        : { kind: 'danger' as const, text: 'Доступ запрещён' };

  const micBadge =
    micPerm === 'granted'
      ? { cls: 'is-ok', text: 'Разрешён' }
      : micPerm === 'denied'
        ? { cls: 'is-danger', text: 'Заблокирован' }
        : { cls: 'is-warn', text: 'Не\u00A0настроен' };

  return (
    <main className="setup-page">
      {/* Hero Header */}
      <header className="setup-hero">
        <div className="setup-hero-brand">
          <div className="app-orb">
            <img src={APP_AVATAR_PATH} alt="" draggable={false} />
          </div>
          <h1 className="setup-hero-title">{APP_NAME}</h1>
        </div>

        <div className="compact-segmented" role="group" aria-label="Тема оформления">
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
      </header>

      {/* Pending Recordings Card */}
      {(pendingItems.length > 0 || queryParams.section === 'pending') && (
        <section
          ref={pendingSectionRef}
          className={`setup-card ${
            queryParams.section === 'pending' ? 'is-highlighted' : ''
          }`}
        >
          <div className="setup-card-header">
            <div>
              <h2 className="setup-card-title">
                Несохранённые записи ({pendingItems.length})
              </h2>
              <p className="setup-card-desc">
                Файлы лежат в{'\u00A0'}буфере браузера{'\u00A0'}— перенесите их в{'\u00A0'}папку или{'\u00A0'}скачайте
              </p>
            </div>
            <span className="status-icon is-warn" aria-hidden="true">
              <AlertCircleIcon />
            </span>
          </div>

          {opfsMessage && (
            <div className="setup-inline-alert">
              <span
                className={`status-icon ${
                  opfsMessage.type === 'error' ? 'is-danger' : 'is-ok'
                }`}
              >
                {opfsMessage.type === 'error' ? <XCircleIcon /> : <CheckCircleIcon />}
              </span>
              <span>{opfsMessage.text}</span>
            </div>
          )}

          {pendingItems.length === 0 ? (
            <div className="setup-hint">Все записи уже на{'\u00A0'}компьютере</div>
          ) : (
            <div className="setup-pending-list">
              {pendingItems.map((item) => {
                const isBusy = opfsBusyKey === item.opfsKey;
                const folderTargetLabel =
                  prefs.folderName || folderHandle?.name
                    ? `В\u00A0«${prefs.folderName || folderHandle?.name}»`
                    : 'Выбрать папку';

                return (
                  <div key={item.id} className="setup-pending-item">
                    <div className="setup-pending-meta">
                      <span className="setup-pending-name" title={item.filename}>
                        {item.filename}
                      </span>
                      <span className="setup-pending-sub app-tabular">
                        {item.platformLabel} · {formatDuration(item.durationSec)} ·{' '}
                        {formatBytes(item.bytes)}
                      </span>
                    </div>
                    <div className="setup-pending-actions">
                      <button
                        type="button"
                        className="pill-btn pill-btn-accent is-sm"
                        disabled={isBusy}
                        onClick={() => handleFlushOpfs(item)}
                      >
                        {folderTargetLabel}
                      </button>
                      <button
                        type="button"
                        className="pill-btn is-sm"
                        disabled={isBusy}
                        onClick={() => handleDownloadOpfs(item)}
                      >
                        Скачать
                      </button>
                      <button
                        type="button"
                        className="pill-btn pill-btn-danger is-sm"
                        disabled={isBusy}
                        onClick={() => handleDeleteOpfs(item)}
                      >
                        Удалить
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      )}

      {/* Save Folder */}
      <section
        ref={folderSectionRef}
        className={`setup-card ${
          queryParams.section === 'folder' ? 'is-highlighted' : ''
        }`}
      >
        <div className="setup-card-header">
          <div>
            <h2 className="setup-card-title">Куда сохранять</h2>
            <p className="setup-card-desc">
              Выберите папку один раз{'\u00A0'}— записи будут сохраняться туда без{'\u00A0'}лишних окон
            </p>
          </div>
        </div>

        <div className="segmented-track" role="group" aria-label="Куда сохранять записи">
          <button
            type="button"
            className="segment-btn"
            aria-pressed={prefs.destination === 'folder'}
            onClick={() => updatePrefs({ destination: 'folder' })}
          >
            Своя папка
          </button>
          <button
            type="button"
            className="segment-btn"
            aria-pressed={prefs.destination === 'downloads'}
            onClick={() => updatePrefs({ destination: 'downloads' })}
          >
            Загрузки
          </button>
        </div>

        {prefs.destination === 'folder' ? (
          folderHandle || prefs.folderName ? (
            <div className="setup-folder-box">
              <div className="setup-folder-info">
                <div className="setup-folder-name">
                  {folderHandle?.name || prefs.folderName}
                </div>
                <div className="setup-folder-status">
                  <span className={`status-icon is-${folderStatus.kind}`}>
                    {folderStatus.kind === 'ok' ? (
                      <CheckCircleIcon />
                    ) : folderStatus.kind === 'warn' ? (
                      <AlertCircleIcon />
                    ) : (
                      <XCircleIcon />
                    )}
                  </span>
                  <span>{folderStatus.text}</span>
                </div>
              </div>

              <div className="setup-folder-actions">
                {folderPerm !== 'granted' && (
                  <button
                    type="button"
                    className="pill-btn pill-btn-accent is-sm"
                    onClick={handleRequestFolderPerm}
                  >
                    Подтвердить
                  </button>
                )}
                <button
                  type="button"
                  className="pill-btn is-sm"
                  disabled={!dirPickerSupported}
                  onClick={handlePickFolder}
                >
                  Изменить
                </button>
                <button
                  type="button"
                  className="pill-btn is-sm"
                  onClick={handleClearFolder}
                >
                  Сбросить
                </button>
              </div>
            </div>
          ) : (
            <div className="setup-folder-box">
              <div className="setup-folder-info">
                <div className="setup-folder-name">Папка не{'\u00A0'}выбрана</div>
                <div className="setup-hint">
                  {dirPickerSupported
                    ? 'Например, «Записи звонков» в\u00A0Документах'
                    : 'Этот браузер не\u00A0даёт выбрать папку\u00A0— используйте «Загрузки»'}
                </div>
              </div>
              <button
                type="button"
                className="pill-btn pill-btn-accent"
                disabled={!dirPickerSupported}
                onClick={handlePickFolder}
              >
                Выбрать папку
              </button>
            </div>
          )
        ) : (
          <div className="setup-field">
            <label htmlFor="downloads-subfolder" className="setup-label">
              Подпапка внутри «Загрузки»
            </label>
            <input
              id="downloads-subfolder"
              type="text"
              className="setup-input"
              value={prefs.downloadsSubfolder}
              placeholder={APP_NAME}
              onInput={(e) =>
                updatePrefs({ downloadsSubfolder: e.currentTarget.value })
              }
            />
            <span className="setup-hint">
              Загрузки / {prefs.downloadsSubfolder.trim() || APP_NAME} /{' '}
              {liveFilenamePreview}
            </span>
          </div>
        )}

        {folderError && (
          <div className="setup-inline-alert">
            <span className="status-icon is-danger">
              <XCircleIcon />
            </span>
            <span>{folderError}</span>
          </div>
        )}
      </section>

      {/* Microphone — stacked cleanly vertically */}
      <section
        ref={micSectionRef}
        className={`setup-card ${
          queryParams.section === 'mic' ? 'is-highlighted' : ''
        }`}
      >
        <div className="setup-card-header">
          <div>
            <h2 className="setup-card-title">Микрофон</h2>
            <p className="setup-card-desc">
              Разрешите доступ один раз, чтобы в{'\u00A0'}запись попадал ваш голос
            </p>
          </div>
          <span className={`app-badge ${micBadge.cls}`}>{micBadge.text}</span>
        </div>

        {micPerm !== 'granted' && (
          <div>
            <button
              type="button"
              className="pill-btn pill-btn-accent"
              onClick={handleRequestMic}
            >
              Разрешить микрофон
            </button>
          </div>
        )}

        <div className="setup-stack">
          <div className="setup-field">
            <label htmlFor="mic-device-select" className="setup-label">
              Устройство
            </label>
            <div className="setup-select-wrap">
              <select
                id="mic-device-select"
                className="setup-select"
                value={prefs.micDeviceId}
                onChange={(e) => {
                  const selectedId = e.currentTarget.value;
                  const found = micDevices.find((d) => d.deviceId === selectedId);
                  updatePrefs({
                    micDeviceId: selectedId,
                    micDeviceLabel: selectedId
                      ? found?.label || 'Выбранный микрофон'
                      : 'Системный по умолчанию',
                  });
                  if (micTesting) stopMicTest();
                }}
              >
                <option value="">Системный по умолчанию</option>
                {micDevices
                  .filter((d) => d.deviceId && d.deviceId !== 'default')
                  .map((device) => (
                    <option key={device.deviceId} value={device.deviceId}>
                      {device.label}
                    </option>
                  ))}
              </select>
              <span className="setup-select-chevron">
                <ChevronDownIcon />
              </span>
            </div>
          </div>

          <div className="setup-field">
            <div className="setup-slider-head">
              <label htmlFor="mic-gain-slider" className="setup-label">
                Громкость микрофона
              </label>
              <span className="setup-slider-val app-tabular">
                {Math.round(prefs.micGain * 100)}%
              </span>
            </div>
            <input
              id="mic-gain-slider"
              type="range"
              className="app-range"
              min={0.5}
              max={1.8}
              step={0.05}
              value={Math.min(1.8, Math.max(0.5, prefs.micGain))}
              onInput={(e) => updatePrefs({ micGain: Number(e.currentTarget.value) })}
            />
            <span className="setup-hint">
              100% подходит в{'\u00A0'}большинстве случаев
            </span>
          </div>
        </div>

        {/* Live Monochrome Mic Test — info left, button right, full-width bar below */}
        <div className="setup-mic-test">
          <div className="setup-mic-test-head">
            <div className="setup-mic-test-info">
              <div className="setup-mic-test-title">Проверка микрофона</div>
              <div className="setup-mic-test-sub app-tabular">
                {micTesting
                  ? `Скажите что-нибудь · ${Math.round(micLevel * 100)}%`
                  : 'Без\u00A0эха\u00A0— только шкала уровня'}
              </div>
            </div>
            <button
              type="button"
              className={`pill-btn is-sm ${
                micTesting ? 'pill-btn-danger' : 'pill-btn-accent'
              }`}
              onClick={handleToggleMicTest}
            >
              {micTesting ? <StopIcon size={10} /> : <MicIcon size={11} />}
              <span>{micTesting ? 'Стоп' : 'Проверить'}</span>
            </button>
          </div>

          <div
            className={`setup-mic-meter-track ${micTesting ? 'is-live' : ''}`}
            aria-hidden="true"
          >
            <div
              className="setup-mic-meter-fill"
              style={{
                transform: `scaleX(${micTesting ? Math.max(0.02, micLevel) : 0})`,
              }}
            />
          </div>
        </div>

        {micError && (
          <div className="setup-inline-alert">
            <span className="status-icon is-danger">
              <XCircleIcon />
            </span>
            <span>{micError}</span>
          </div>
        )}
      </section>

      {/* Video & File Naming */}
      <section
        ref={settingsSectionRef}
        className={`setup-card ${
          queryParams.section === 'settings' ? 'is-highlighted' : ''
        }`}
      >
        <div className="setup-card-header">
          <div>
            <h2 className="setup-card-title">Запись и{'\u00A0'}имя файла</h2>
            <p className="setup-card-desc">
              Название берётся из{'\u00A0'}вкладки, дата и{'\u00A0'}время добавляются сами
            </p>
          </div>
        </div>

        {/* Filename Presets */}
        <div className="setup-field">
          <span className="setup-label">Шаблон названия</span>
          <div className="setup-preset-list">
            {FILENAME_PRESETS.map((preset) => (
              <button
                key={preset.template}
                type="button"
                className="setup-choice-card"
                aria-pressed={prefs.filenameTemplate === preset.template}
                onClick={() =>
                  updatePrefs({ filenameTemplate: preset.template })
                }
              >
                <span className="setup-choice-title">{preset.label}</span>
                <span className="setup-choice-sub">{preset.example}</span>
              </button>
            ))}
          </div>
        </div>

        <div className="setup-field">
          <label htmlFor="filename-template-input" className="setup-label">
            Свой шаблон
          </label>
          <input
            ref={templateInputRef}
            id="filename-template-input"
            type="text"
            className="setup-input"
            value={prefs.filenameTemplate}
            onInput={(e) => updatePrefs({ filenameTemplate: e.currentTarget.value })}
          />
          <div className="setup-token-row">
            {TEMPLATE_TOKENS.map((token) => (
              <button
                key={token}
                type="button"
                className="setup-token-chip"
                onClick={() => handleInsertToken(token)}
              >
                {token}
              </button>
            ))}
          </div>
          <div className="setup-preview-pill" title={liveFilenamePreview}>
            <FileVideoIcon />
            <span>{liveFilenamePreview}</span>
          </div>
        </div>

        <div className="app-sep" />

        {/* Video Quality — compact 3-segment pill matching popup micro-variant */}
        <div className="setup-field">
          <span className="setup-label">Качество видео</span>
          <div className="segmented-track" role="group" aria-label="Качество видео">
            {QUALITY_OPTIONS.map((opt) => (
              <button
                key={opt.key}
                type="button"
                className="segment-btn"
                aria-pressed={prefs.quality === opt.key}
                onClick={() => updatePrefs({ quality: opt.key, fps: opt.fps })}
              >
                {opt.label}
              </button>
            ))}
          </div>
          <span className="setup-hint app-tabular">
            {activeQualityCfg.description} · ~{activeQualityCfg.approxMbPerMin} МБ/мин
          </span>
        </div>

        {/* FPS + Format */}
        <div className="setup-grid-2">
          <div className="setup-field">
            <span className="setup-label">Кадры в{'\u00A0'}секунду</span>
            <div className="segmented-track" role="group" aria-label="Кадры в секунду">
              {FPS_OPTIONS.map((fpsVal) => (
                <button
                  key={fpsVal}
                  type="button"
                  className="segment-btn app-tabular"
                  aria-pressed={prefs.fps === fpsVal}
                  onClick={() => updatePrefs({ fps: fpsVal })}
                >
                  {fpsVal}
                </button>
              ))}
            </div>
            <span className="setup-hint">
              24 хватает для{'\u00A0'}звонков и{'\u00A0'}экономит место
            </span>
          </div>

          <div className="setup-field">
            <span className="setup-label">Формат файла</span>
            <div className="segmented-track" role="group" aria-label="Формат файла">
              <button
                type="button"
                className="segment-btn"
                disabled={!supportedFormats.mp4}
                aria-pressed={prefs.format === 'mp4'}
                onClick={() => updatePrefs({ format: 'mp4' })}
              >
                MP4
              </button>
              <button
                type="button"
                className="segment-btn"
                disabled={!supportedFormats.webm}
                aria-pressed={prefs.format === 'webm'}
                onClick={() => updatePrefs({ format: 'webm' })}
              >
                WebM
              </button>
            </div>
            <span className="setup-hint">
              {!supportedFormats.mp4
                ? 'MP4 не\u00A0поддерживается\u00A0— используется WebM'
                : prefs.format === 'webm'
                  ? 'WebM весит меньше, открывается в\u00A0браузере и\u00A0VLC'
                  : 'Открывается везде: QuickTime, Telegram, Slack'}
            </span>
          </div>
        </div>

        {/* Tab Audio Gain */}
        <div className="setup-field">
          <div className="setup-slider-head">
            <label htmlFor="tab-gain-slider" className="setup-label">
              Громкость звука вкладки
            </label>
            <span className="setup-slider-val app-tabular">
              {Math.round(prefs.tabGain * 100)}%
            </span>
          </div>
          <input
            id="tab-gain-slider"
            type="range"
            className="app-range"
            min={0.5}
            max={1.5}
            step={0.05}
            value={Math.min(1.5, Math.max(0.5, prefs.tabGain))}
            onInput={(e) => updatePrefs({ tabGain: Number(e.currentTarget.value) })}
          />
        </div>

        <div className="app-sep" />

        {/* Toggles */}
        <div className="setup-toggle-row">
          <div>
            <div className="setup-toggle-label">Плавающая пилюля</div>
            <div className="setup-toggle-sub">
              Полупрозрачная капсула сверху или{'\u00A0'}снизу страницы{'\u00A0'}— можно двигать, свернуть или{'\u00A0'}скрыть
            </div>
          </div>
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

        <div className="setup-toggle-row">
          <div>
            <div className="setup-toggle-label">Уведомления после записи</div>
            <div className="setup-toggle-sub">
              Имя файла и{'\u00A0'}размер после остановки
            </div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={prefs.showSaveNotifications}
            aria-label="Показывать уведомления о сохранении"
            className="app-switch"
            onClick={() =>
              updatePrefs({
                showSaveNotifications: !prefs.showSaveNotifications,
              })
            }
          />
        </div>
      </section>

      {/* Keyboard Shortcuts */}
      <section className="setup-card">
        <div className="setup-card-header">
          <div>
            <h2 className="setup-card-title">Горячие клавиши</h2>
            <p className="setup-card-desc">
              Управляйте записью с{'\u00A0'}любой вкладки
            </p>
          </div>
          <button
            type="button"
            className="pill-btn is-sm"
            onClick={() => {
              chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
            }}
          >
            Изменить
          </button>
        </div>

        <div className="setup-shortcut-list">
          <div className="setup-shortcut-row">
            <span>Начать или{'\u00A0'}остановить запись</span>
            <span className="setup-kbd-group">
              {isMac ? (
                <>
                  <kbd className="app-kbd">⌥</kbd>
                  <kbd className="app-kbd">⇧</kbd>
                  <kbd className="app-kbd">R</kbd>
                </>
              ) : (
                <>
                  <kbd className="app-kbd">Alt</kbd>
                  <kbd className="app-kbd">Shift</kbd>
                  <kbd className="app-kbd">R</kbd>
                </>
              )}
            </span>
          </div>
          <div className="setup-shortcut-row">
            <span>Пауза / продолжить</span>
            <span className="setup-kbd-group">
              {isMac ? (
                <>
                  <kbd className="app-kbd">⌥</kbd>
                  <kbd className="app-kbd">⇧</kbd>
                  <kbd className="app-kbd">P</kbd>
                </>
              ) : (
                <>
                  <kbd className="app-kbd">Alt</kbd>
                  <kbd className="app-kbd">Shift</kbd>
                  <kbd className="app-kbd">P</kbd>
                </>
              )}
            </span>
          </div>
          <div className="setup-shortcut-row">
            <span>Микрофон вкл / выкл</span>
            <span className="setup-kbd-group">
              {isMac ? (
                <>
                  <kbd className="app-kbd">⌥</kbd>
                  <kbd className="app-kbd">⇧</kbd>
                  <kbd className="app-kbd">M</kbd>
                </>
              ) : (
                <>
                  <kbd className="app-kbd">Alt</kbd>
                  <kbd className="app-kbd">Shift</kbd>
                  <kbd className="app-kbd">M</kbd>
                </>
              )}
            </span>
          </div>
        </div>
      </section>

      {/* Onboarding Footer */}
      {showOnboardingFooter && (
        <section className="setup-card setup-footer-cta app-fade-in">
          {onboardingDoneAck ? (
            <>
              <div className="setup-footer-copy">
                <span className="setup-footer-title">Всё готово</span>
                <span className="setup-footer-sub">
                  Откройте звонок и{'\u00A0'}нажмите иконку «{APP_NAME}» или{'\u00A0'}
                  {isMac ? '⌥⇧R' : 'Alt+Shift+R'}
                </span>
              </div>
              <span className="app-badge is-ok">
                <CheckMiniIcon />
                <span>Готово</span>
              </span>
            </>
          ) : (
            <>
              <div className="setup-footer-copy">
                <span className="setup-footer-title">Можно начинать</span>
                <span className="setup-footer-sub">
                  Настройки сохраняются сами{'\u00A0'}— их всегда можно изменить
                </span>
              </div>
              <button
                type="button"
                className="pill-btn pill-btn-accent"
                onClick={handleFinishOnboarding}
              >
                Готово
              </button>
            </>
          )}
        </section>
      )}
    </main>
  );
}
