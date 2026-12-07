import { QUALITY_PRESETS, selectBestMimeType } from '../shared/codecs';
import {
  createUniqueFileHandle,
  getSavedFolderHandle,
  queryFolderPermission,
  writeBlobToFolder,
} from '../shared/folderHandle';
import { withCollisionSuffix } from '../shared/naming';
import type {
  AudioLevels,
  ContainerFormat,
  RuntimeMessage,
  UserPreferences,
} from '../shared/types';

const TIMESLICE_MS = 2000;
const PROGRESS_INTERVAL_MS = 2000;
const METER_INTERVAL_MS = 55;
const KEEPALIVE_INTERVAL_MS = 20_000;
const RECORDER_STOP_TIMEOUT_MS = 6000;

interface FileSystemFileHandleWithMove extends FileSystemFileHandle {
  move?: (newName: string) => Promise<void>;
}

interface ActiveRecordingSession {
  recordingId: string;
  tabId: number;
  startedAt: number;
  pausedAt: number | null;
  accumulatedPausedMs: number;
  preferences: UserPreferences;
  format: ContainerFormat;
  mimeType: string;
  tabStream: MediaStream;
  micStream: MediaStream | null;
  combinedStream: MediaStream;
  audioCtx: AudioContext | null;
  tabGainNode: GainNode | null;
  micGainNode: GainNode | null;
  tabAnalyser: AnalyserNode | null;
  micAnalyser: AnalyserNode | null;
  tabMeterBuffer: Float32Array<ArrayBuffer> | null;
  micMeterBuffer: Float32Array<ArrayBuffer> | null;
  smoothedTabLevel: number;
  smoothedMicLevel: number;
  micActive: boolean;
  micMuted: boolean;
  recorder: MediaRecorder;
  storageMode: 'direct-folder' | 'opfs';
  dirHandle: FileSystemDirectoryHandle | null;
  fileHandle: FileSystemFileHandle;
  opfsDir: FileSystemDirectoryHandle | null;
  opfsKey: string | null;
  writable: FileSystemWritableFileStream;
  actualFilename: string;
  desiredFilename: string;
  folderName: string;
  fallbackReason?: string;
  bytesWritten: number;
  writeQueue: Promise<void>;
  writeError: Error | null;
  progressTimer: number | null;
  meterTimer: number | null;
  keepalivePort: chrome.runtime.Port | null;
  keepaliveTimer: number | null;
  keepaliveReconnectTimer: number | null;
  stopping: boolean;
  discardRequested: boolean;
  stopPromise: Promise<void> | null;
  cleanupTrackListeners: () => void;
}

let activeSession: ActiveRecordingSession | null = null;
const levelPorts = new Set<chrome.runtime.Port>();
const opfsBlobUrls = new Map<string, string>();

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function ensureExtension(filename: string, ext: ContainerFormat): string {
  const trimmed = filename.trim() || 'Запись';
  const withoutExt = trimmed.replace(/\.(mp4|webm)$/i, '');
  return `${withoutExt}.${ext}`;
}

function safeSendMessage(message: RuntimeMessage): void {
  chrome.runtime.sendMessage(message).catch(() => {
    // Service worker may be waking up or no receiver attached
  });
}

function broadcastLevels(levels: AudioLevels): void {
  if (levelPorts.size === 0) {
    return;
  }
  for (const port of levelPorts) {
    try {
      port.postMessage(levels);
    } catch {
      levelPorts.delete(port);
    }
  }
}

function computeNormalizedLevel(
  analyser: AnalyserNode | null,
  buffer: Float32Array<ArrayBuffer> | null,
): number {
  if (!analyser || !buffer) {
    return 0;
  }
  analyser.getFloatTimeDomainData(buffer);
  let sumSq = 0;
  let peak = 0;
  for (let i = 0; i < buffer.length; i += 1) {
    const sample = Math.abs(buffer[i]);
    sumSq += sample * sample;
    if (sample > peak) {
      peak = sample;
    }
  }
  const rms = Math.sqrt(sumSq / buffer.length);
  // Blend RMS and peak with a gentle perceptual curve for responsive call meters
  const combined = rms * 0.72 + peak * 0.28;
  if (combined < 0.0025) {
    return 0;
  }
  const db = 20 * Math.log10(combined);
  // Map -52 dB .. -4 dB to 0 .. 1
  return clamp((db + 52) / 48, 0, 1);
}

function smoothLevel(prev: number, next: number): number {
  const alpha = next > prev ? 0.55 : 0.28;
  const result = prev + (next - prev) * alpha;
  return result < 0.005 ? 0 : clamp(result, 0, 1);
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'audio-levels') {
    return;
  }
  levelPorts.add(port);
  port.onDisconnect.addListener(() => {
    levelPorts.delete(port);
  });

  if (!activeSession) {
    try {
      port.postMessage({ tab: 0, mic: 0 } satisfies AudioLevels);
    } catch {
      levelPorts.delete(port);
    }
  }
});

function connectKeepalive(session: ActiveRecordingSession): void {
  if (session.stopping) {
    return;
  }

  try {
    const port = chrome.runtime.connect({ name: 'offscreen-keepalive' });
    session.keepalivePort = port;

    port.onDisconnect.addListener(() => {
      if (session.keepalivePort === port) {
        session.keepalivePort = null;
      }
      if (!session.stopping && activeSession === session) {
        if (session.keepaliveReconnectTimer !== null) {
          window.clearTimeout(session.keepaliveReconnectTimer);
        }
        session.keepaliveReconnectTimer = window.setTimeout(() => {
          session.keepaliveReconnectTimer = null;
          if (!session.stopping && activeSession === session) {
            connectKeepalive(session);
          }
        }, 500);
      }
    });

    port.postMessage({
      type: 'ping',
      recordingId: session.recordingId,
      ts: Date.now(),
    });
  } catch {
    // Ignore transient connect failures while SW restarts
  }
}

async function captureMicrophone(preferences: UserPreferences): Promise<{
  stream: MediaStream | null;
  micActive: boolean;
  micError?: string;
}> {
  if (!preferences.recordMic) {
    return { stream: null, micActive: false };
  }

  const baseConstraints: MediaTrackConstraints = {
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
  };

  try {
    if (preferences.micDeviceId) {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            ...baseConstraints,
            deviceId: { exact: preferences.micDeviceId },
          },
          video: false,
        });
        return { stream, micActive: true };
      } catch (err) {
        const name = err instanceof DOMException ? err.name : '';
        if (name === 'OverconstrainedError' || name === 'NotFoundError') {
          const fallbackStream = await navigator.mediaDevices.getUserMedia({
            audio: baseConstraints,
            video: false,
          });
          return { stream: fallbackStream, micActive: true };
        }
        throw err;
      }
    }

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: baseConstraints,
      video: false,
    });
    return { stream, micActive: true };
  } catch (err) {
    const name = err instanceof DOMException ? err.name : '';
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
      return {
        stream: null,
        micActive: false,
        micError: 'Микрофон не разрешён — запись идёт без вашего голоса. Разрешите его в настройках',
      };
    }
    if (name === 'NotFoundError') {
      return {
        stream: null,
        micActive: false,
        micError: 'Микрофон не найден — запись идёт без вашего голоса',
      };
    }
    return {
      stream: null,
      micActive: false,
      micError: 'Микрофон не подключился — запись идёт без вашего голоса',
    };
  }
}

async function openRecordingStorage(
  recordingId: string,
  desiredFilename: string,
  extension: ContainerFormat,
  preferences: UserPreferences,
): Promise<{
  storageMode: 'direct-folder' | 'opfs';
  dirHandle: FileSystemDirectoryHandle | null;
  fileHandle: FileSystemFileHandle;
  opfsDir: FileSystemDirectoryHandle | null;
  opfsKey: string | null;
  writable: FileSystemWritableFileStream;
  actualFilename: string;
  folderName: string;
  fallbackReason?: string;
}> {
  let fallbackReason: string | undefined;

  if (preferences.destination === 'folder') {
    try {
      const dirHandle = await getSavedFolderHandle();
      const permission = await queryFolderPermission(dirHandle);
      if (dirHandle && permission === 'granted') {
        const created = await createUniqueFileHandle(dirHandle, desiredFilename);
        const writable = await created.handle.createWritable();
        return {
          storageMode: 'direct-folder',
          dirHandle,
          fileHandle: created.handle,
          opfsDir: null,
          opfsKey: null,
          writable,
          actualFilename: created.filename,
          folderName: dirHandle.name || preferences.folderName || 'Выбранная папка',
        };
      }

      if (!dirHandle) {
        fallbackReason = 'Папка ещё не выбрана';
      } else if (permission === 'prompt') {
        fallbackReason = 'Нужно подтвердить доступ к папке';
      } else {
        fallbackReason = 'Нет доступа к выбранной папке';
      }
    } catch (err) {
      console.warn('[Пишу offscreen] Direct folder unavailable, using OPFS:', err);
      fallbackReason = 'Не удалось открыть выбранную папку';
    }
  }

  const opfsDir = await navigator.storage.getDirectory();
  const opfsKey = `reel-${recordingId}.${extension}`;
  const fileHandle = await opfsDir.getFileHandle(opfsKey, { create: true });
  const writable = await fileHandle.createWritable();

  return {
    storageMode: 'opfs',
    dirHandle: null,
    fileHandle,
    opfsDir,
    opfsKey,
    writable,
    actualFilename: desiredFilename,
    folderName: '',
    fallbackReason,
  };
}

async function findUniqueNameInDirectory(
  dir: FileSystemDirectoryHandle,
  desiredFilename: string,
  currentFilename: string,
): Promise<string> {
  for (let index = 1; index <= 999; index += 1) {
    const candidate = withCollisionSuffix(desiredFilename, index);
    if (candidate === currentFilename) {
      return candidate;
    }
    try {
      await dir.getFileHandle(candidate, { create: false });
      // File already exists; try next suffix
    } catch (err) {
      if (err instanceof DOMException && err.name === 'NotFoundError') {
        return candidate;
      }
      throw err;
    }
  }
  return currentFilename;
}

function releaseMediaAndTimers(session: ActiveRecordingSession): void {
  if (session.progressTimer !== null) {
    window.clearInterval(session.progressTimer);
    session.progressTimer = null;
  }
  if (session.meterTimer !== null) {
    window.clearInterval(session.meterTimer);
    session.meterTimer = null;
  }
  if (session.keepaliveTimer !== null) {
    window.clearInterval(session.keepaliveTimer);
    session.keepaliveTimer = null;
  }
  if (session.keepaliveReconnectTimer !== null) {
    window.clearTimeout(session.keepaliveReconnectTimer);
    session.keepaliveReconnectTimer = null;
  }
  if (session.keepalivePort) {
    try {
      session.keepalivePort.disconnect();
    } catch {
      // Ignore
    }
    session.keepalivePort = null;
  }

  session.cleanupTrackListeners();

  for (const track of session.tabStream.getTracks()) {
    try {
      track.stop();
    } catch {
      // Ignore
    }
  }
  if (session.micStream) {
    for (const track of session.micStream.getTracks()) {
      try {
        track.stop();
      } catch {
        // Ignore
      }
    }
  }
  for (const track of session.combinedStream.getTracks()) {
    try {
      track.stop();
    } catch {
      // Ignore
    }
  }

  if (session.audioCtx && session.audioCtx.state !== 'closed') {
    void session.audioCtx.close().catch(() => {});
  }

  broadcastLevels({ tab: 0, mic: 0 });
}

function waitForRecorderStop(recorder: MediaRecorder): Promise<void> {
  if (recorder.state === 'inactive') {
    return Promise.resolve();
  }

  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timeoutId);
      recorder.removeEventListener('stop', onStop);
      resolve();
    };

    const onStop = () => finish();
    const timeoutId = window.setTimeout(finish, RECORDER_STOP_TIMEOUT_MS);
    recorder.addEventListener('stop', onStop, { once: true });

    try {
      recorder.stop();
    } catch {
      finish();
    }
  });
}

async function stopActiveSession(
  discard: boolean,
  fatalErrorMessage?: string,
): Promise<void> {
  const session = activeSession;
  if (!session) {
    return;
  }

  if (discard) {
    session.discardRequested = true;
  }

  if (session.stopPromise) {
    return session.stopPromise;
  }

  session.stopping = true;

  session.stopPromise = (async () => {
    const now = Date.now();
    const extraPausedMs = session.pausedAt !== null ? Math.max(0, now - session.pausedAt) : 0;
    const totalPausedMs = session.accumulatedPausedMs + extraPausedMs;
    const durationSec = Math.max(0, Math.round((now - session.startedAt - totalPausedMs) / 1000));

    await waitForRecorderStop(session.recorder);

    // Wait for all pending sequential chunk writes to complete
    try {
      await session.writeQueue;
    } catch {
      // Captured in session.writeError
    }

    releaseMediaAndTimers(session);

    if (activeSession === session) {
      activeSession = null;
    }

    const shouldDiscard = session.discardRequested;

    if (shouldDiscard) {
      try {
        await session.writable.abort();
      } catch {
        // Ignore abort errors
      }

      try {
        if (session.storageMode === 'direct-folder' && session.dirHandle) {
          await session.dirHandle.removeEntry(session.actualFilename);
        } else if (session.storageMode === 'opfs' && session.opfsDir && session.opfsKey) {
          await session.opfsDir.removeEntry(session.opfsKey);
        }
      } catch {
        // File might not exist or already removed
      }

      safeSendMessage({
        type: 'offscreen:finished',
        recordingId: session.recordingId,
        discarded: true,
        filename: session.desiredFilename,
        bytes: 0,
        durationSec: 0,
        format: session.format,
        savedTo: 'none',
      });
      return;
    }

    // Normal save finalization
    let closeError: Error | null = null;
    try {
      await session.writable.close();
    } catch (err) {
      closeError = err instanceof Error ? err : new Error(String(err));
    }

    if (fatalErrorMessage && session.bytesWritten === 0) {
      safeSendMessage({
        type: 'offscreen:error',
        recordingId: session.recordingId,
        error: fatalErrorMessage,
      });
      return;
    }

    if (closeError && session.bytesWritten === 0) {
      safeSendMessage({
        type: 'offscreen:error',
        recordingId: session.recordingId,
        error: `Не удалось завершить запись файла: ${closeError.message}`,
      });
      return;
    }

    if (session.storageMode === 'direct-folder') {
      let finalFilename = session.actualFilename;

      if (
        session.dirHandle &&
        session.desiredFilename !== session.actualFilename
      ) {
        const movable = session.fileHandle as FileSystemFileHandleWithMove;
        if (typeof movable.move === 'function') {
          try {
            const targetName = await findUniqueNameInDirectory(
              session.dirHandle,
              session.desiredFilename,
              session.actualFilename,
            );
            if (targetName !== session.actualFilename) {
              await movable.move(targetName);
              finalFilename = targetName;
            }
          } catch (renameErr) {
            console.warn('[Пишу offscreen] Rename on stop skipped:', renameErr);
          }
        }
      }

      let finalBytes = session.bytesWritten;
      try {
        const savedFile = await session.fileHandle.getFile();
        if (savedFile.size > 0) {
          finalBytes = savedFile.size;
        }
      } catch {
        // Use tracked bytesWritten
      }

      safeSendMessage({
        type: 'offscreen:finished',
        recordingId: session.recordingId,
        discarded: false,
        filename: finalFilename,
        bytes: finalBytes,
        durationSec,
        format: session.format,
        savedTo: 'folder',
        folderName: session.folderName,
      });
      return;
    }

    // OPFS storage finalization
    let finalBytes = session.bytesWritten;
    let blobUrl: string | undefined;

    try {
      const opfsFile = await session.fileHandle.getFile();
      if (opfsFile.size > 0) {
        finalBytes = opfsFile.size;
      }

      if (session.preferences.destination === 'downloads' && session.opfsKey) {
        const prevUrl = opfsBlobUrls.get(session.opfsKey);
        if (prevUrl) {
          URL.revokeObjectURL(prevUrl);
        }
        blobUrl = URL.createObjectURL(opfsFile);
        opfsBlobUrls.set(session.opfsKey, blobUrl);
      }
    } catch (err) {
      console.error('[Пишу offscreen] Failed reading OPFS file on finish:', err);
    }

    safeSendMessage({
      type: 'offscreen:finished',
      recordingId: session.recordingId,
      discarded: false,
      filename: session.desiredFilename,
      bytes: finalBytes,
      durationSec,
      format: session.format,
      savedTo: 'opfs',
      opfsKey: session.opfsKey ?? undefined,
      blobUrl,
      fallbackReason: session.fallbackReason,
    });
  })();

  return session.stopPromise;
}

async function startRecordingSession(
  msg: Extract<RuntimeMessage, { type: 'offscreen:start' }>,
): Promise<{ ok: boolean; error?: string }> {
  if (activeSession) {
    return { ok: false, error: 'Запись уже идёт' };
  }

  const { recordingId, streamId, tabId, startedAt, preferences } = msg;
  const preset = QUALITY_PRESETS[preferences.quality] ?? QUALITY_PRESETS.standard;
  const codec = selectBestMimeType(preferences.format);
  const desiredFilename = ensureExtension(msg.filename, codec.extension);

  let tabStream: MediaStream | null = null;
  let micStream: MediaStream | null = null;
  let audioCtx: AudioContext | null = null;
  let writable: FileSystemWritableFileStream | null = null;
  let createdStorage: Awaited<ReturnType<typeof openRecordingStorage>> | null = null;

  try {
    // 1. Capture tab video (+ audio only when recordTabAudio is true so Chromium never mutes tab unnecessarily)
    const tabConstraints: MediaStreamConstraints = {
      video: {
        mandatory: {
          chromeMediaSource: 'tab',
          chromeMediaSourceId: streamId,
          minWidth: 640,
          minHeight: 360,
          maxWidth: preset.maxWidth,
          maxHeight: preset.maxHeight,
          maxFrameRate: preferences.fps,
        },
      } as unknown as MediaTrackConstraints,
      audio: preferences.recordTabAudio
        ? ({
            mandatory: {
              chromeMediaSource: 'tab',
              chromeMediaSourceId: streamId,
            },
          } as unknown as MediaTrackConstraints)
        : false,
    };

    tabStream = await navigator.mediaDevices.getUserMedia(tabConstraints);
    const tabVideoTrack = tabStream.getVideoTracks()[0];
    if (!tabVideoTrack) {
      throw new Error('Не удалось получить видео с этой вкладки');
    }
    // Optimize encoder for crisp screen text & slides at lower bitrates
    if ('contentHint' in tabVideoTrack) {
      try {
        tabVideoTrack.contentHint = 'detail';
      } catch {
        // Ignore if unsupported
      }
    }

    // 2. Capture microphone (gracefully degrades if mic permission missing)
    const micResult = await captureMicrophone(preferences);
    micStream = micResult.stream;
    const micActive = micResult.micActive;
    const micError = micResult.micError;

    // 3. Build Web Audio graph with mandatory tab passthrough and zero mic echo
    const tabAudioTracks = preferences.recordTabAudio ? tabStream.getAudioTracks() : [];
    const micAudioTracks = micStream ? micStream.getAudioTracks() : [];
    const hasTabAudio = tabAudioTracks.length > 0;
    const hasMicAudio = micAudioTracks.length > 0;

    let tabGainNode: GainNode | null = null;
    let micGainNode: GainNode | null = null;
    let tabAnalyser: AnalyserNode | null = null;
    let micAnalyser: AnalyserNode | null = null;
    let tabMeterBuffer: Float32Array<ArrayBuffer> | null = null;
    let micMeterBuffer: Float32Array<ArrayBuffer> | null = null;
    let combinedStream: MediaStream;

    if (hasTabAudio || hasMicAudio) {
      audioCtx = new AudioContext({ latencyHint: 'interactive' });
      if (audioCtx.state === 'suspended') {
        await audioCtx.resume();
      }

      const compressor = audioCtx.createDynamicsCompressor();
      compressor.threshold.value = -14;
      compressor.knee.value = 18;
      compressor.ratio.value = 3;
      compressor.attack.value = 0.005;
      compressor.release.value = 0.15;

      const mixDestination = audioCtx.createMediaStreamDestination();
      compressor.connect(mixDestination);

      if (hasTabAudio) {
        const tabAudioOnlyStream = new MediaStream(tabAudioTracks);
        const tabSource = audioCtx.createMediaStreamSource(tabAudioOnlyStream);

        // CRITICAL: Route tab audio back to speakers so user hears the call
        tabSource.connect(audioCtx.destination);

        tabAnalyser = audioCtx.createAnalyser();
        tabAnalyser.fftSize = 1024;
        tabAnalyser.smoothingTimeConstant = 0.65;
        tabMeterBuffer = new Float32Array(tabAnalyser.fftSize);
        tabSource.connect(tabAnalyser);

        tabGainNode = audioCtx.createGain();
        tabGainNode.gain.value = clamp(preferences.tabGain, 0.2, 2.0);
        tabSource.connect(tabGainNode);
        tabGainNode.connect(compressor);
      }

      if (hasMicAudio && micStream) {
        const micSource = audioCtx.createMediaStreamSource(micStream);
        // NEVER connect micSource to audioCtx.destination (zero echo)
        micAnalyser = audioCtx.createAnalyser();
        micAnalyser.fftSize = 1024;
        micAnalyser.smoothingTimeConstant = 0.65;
        micMeterBuffer = new Float32Array(micAnalyser.fftSize);
        micSource.connect(micAnalyser);

        micGainNode = audioCtx.createGain();
        micGainNode.gain.value = clamp(preferences.micGain, 0.2, 2.5);
        micSource.connect(micGainNode);
        micGainNode.connect(compressor);
      }

      const mixedTracks: MediaStreamTrack[] = [
        tabVideoTrack,
        ...mixDestination.stream.getAudioTracks(),
      ];
      combinedStream = new MediaStream(mixedTracks);
    } else {
      combinedStream = new MediaStream([tabVideoTrack]);
    }

    // 4. Open zero-OOM streaming destination (Direct Folder or OPFS)
    createdStorage = await openRecordingStorage(
      recordingId,
      desiredFilename,
      codec.extension,
      preferences,
    );
    writable = createdStorage.writable;

    // 5. Create MediaRecorder
    const recorderOptions: MediaRecorderOptions = {
      videoBitsPerSecond: preset.videoBitsPerSecond,
      audioBitsPerSecond: preset.audioBitsPerSecond,
    };
    if (codec.mimeType && MediaRecorder.isTypeSupported(codec.mimeType)) {
      recorderOptions.mimeType = codec.mimeType;
    }

    const recorder = new MediaRecorder(combinedStream, recorderOptions);
    const activeMimeType = recorder.mimeType || codec.mimeType || 'video/webm';

    const onTabVideoEnded = () => {
      if (activeSession?.recordingId === recordingId && !activeSession.stopping) {
        void stopActiveSession(false);
      }
    };

    const onMicTrackEnded = () => {
      if (activeSession?.recordingId === recordingId) {
        activeSession.micActive = false;
      }
    };

    tabVideoTrack.addEventListener('ended', onTabVideoEnded);
    const firstMicTrack = micAudioTracks[0] ?? null;
    if (firstMicTrack) {
      firstMicTrack.addEventListener('ended', onMicTrackEnded);
    }

    const session: ActiveRecordingSession = {
      recordingId,
      tabId,
      startedAt,
      pausedAt: null,
      accumulatedPausedMs: 0,
      preferences,
      format: codec.extension,
      mimeType: activeMimeType,
      tabStream,
      micStream,
      combinedStream,
      audioCtx,
      tabGainNode,
      micGainNode,
      tabAnalyser,
      micAnalyser,
      tabMeterBuffer,
      micMeterBuffer,
      smoothedTabLevel: 0,
      smoothedMicLevel: 0,
      micActive,
      micMuted: false,
      recorder,
      storageMode: createdStorage.storageMode,
      dirHandle: createdStorage.dirHandle,
      fileHandle: createdStorage.fileHandle,
      opfsDir: createdStorage.opfsDir,
      opfsKey: createdStorage.opfsKey,
      writable,
      actualFilename: createdStorage.actualFilename,
      desiredFilename,
      folderName: createdStorage.folderName,
      fallbackReason: createdStorage.fallbackReason,
      bytesWritten: 0,
      writeQueue: Promise.resolve(),
      writeError: null,
      progressTimer: null,
      meterTimer: null,
      keepalivePort: null,
      keepaliveTimer: null,
      keepaliveReconnectTimer: null,
      stopping: false,
      discardRequested: false,
      stopPromise: null,
      cleanupTrackListeners: () => {
        tabVideoTrack.removeEventListener('ended', onTabVideoEnded);
        if (firstMicTrack) {
          firstMicTrack.removeEventListener('ended', onMicTrackEnded);
        }
      },
    };

    recorder.ondataavailable = (event: BlobEvent) => {
      const chunk = event.data;
      if (!chunk || chunk.size === 0) {
        return;
      }
      session.writeQueue = session.writeQueue.then(async () => {
        if (session.discardRequested || session.writeError) {
          return;
        }
        try {
          await session.writable.write(chunk);
          session.bytesWritten += chunk.size;
        } catch (err) {
          session.writeError = err instanceof Error ? err : new Error(String(err));
          console.error('[Пишу offscreen] Chunk write failed:', err);
          void stopActiveSession(
            false,
            `Ошибка записи на диск: ${session.writeError.message}`,
          );
        }
      });
    };

    recorder.onerror = (event: Event) => {
      const mediaErr = (event as Event & { error?: DOMException }).error;
      const errMsg = mediaErr?.message || 'Непредвиденная ошибка кодировщика';
      console.error('[Пишу offscreen] MediaRecorder error:', mediaErr ?? event);
      void stopActiveSession(false, `Ошибка записи видео: ${errMsg}`);
    };

    activeSession = session;

    // 6. Start recording with 2s timeslice for steady streaming to disk
    recorder.start(TIMESLICE_MS);

    // 7. Start live audio level metering
    session.meterTimer = window.setInterval(() => {
      if (levelPorts.size === 0) {
        return;
      }
      const isPaused = session.recorder.state === 'paused';
      const rawTab = isPaused
        ? 0
        : computeNormalizedLevel(session.tabAnalyser, session.tabMeterBuffer);
      const rawMic =
        isPaused || session.micMuted || !session.micActive
          ? 0
          : computeNormalizedLevel(session.micAnalyser, session.micMeterBuffer);

      session.smoothedTabLevel = smoothLevel(session.smoothedTabLevel, rawTab);
      session.smoothedMicLevel = smoothLevel(session.smoothedMicLevel, rawMic);

      broadcastLevels({
        tab: session.smoothedTabLevel,
        mic: session.smoothedMicLevel,
      });
    }, METER_INTERVAL_MS);

    // 8. Start periodic progress reporting to background
    session.progressTimer = window.setInterval(() => {
      if (session.stopping) {
        return;
      }
      safeSendMessage({
        type: 'offscreen:progress',
        recordingId: session.recordingId,
        bytesWritten: session.bytesWritten,
      });
    }, PROGRESS_INTERVAL_MS);

    // 9. Keep MV3 Service Worker alive while recording
    connectKeepalive(session);
    session.keepaliveTimer = window.setInterval(() => {
      if (session.stopping) {
        return;
      }
      if (!session.keepalivePort) {
        connectKeepalive(session);
        return;
      }
      try {
        session.keepalivePort.postMessage({
          type: 'ping',
          recordingId: session.recordingId,
          ts: Date.now(),
        });
      } catch {
        session.keepalivePort = null;
        connectKeepalive(session);
      }
    }, KEEPALIVE_INTERVAL_MS);

    safeSendMessage({
      type: 'offscreen:started',
      recordingId,
      mimeType: activeMimeType,
      storageMode: session.storageMode,
      actualFilename: session.actualFilename,
      micActive,
      micError,
    });

    return { ok: true };
  } catch (err) {
    // Cleanup any partial resources allocated before failure
    if (writable) {
      await writable.abort().catch(() => {});
    }
    if (createdStorage) {
      try {
        if (createdStorage.storageMode === 'direct-folder' && createdStorage.dirHandle) {
          await createdStorage.dirHandle.removeEntry(createdStorage.actualFilename);
        } else if (
          createdStorage.storageMode === 'opfs' &&
          createdStorage.opfsDir &&
          createdStorage.opfsKey
        ) {
          await createdStorage.opfsDir.removeEntry(createdStorage.opfsKey);
        }
      } catch {
        // Ignore cleanup errors
      }
    }
    if (tabStream) {
      for (const track of tabStream.getTracks()) track.stop();
    }
    if (micStream) {
      for (const track of micStream.getTracks()) track.stop();
    }
    if (audioCtx && audioCtx.state !== 'closed') {
      await audioCtx.close().catch(() => {});
    }

    const message =
      err instanceof Error
        ? err.message
        : 'Не удалось запустить запись вкладки';
    console.error('[Пишу offscreen] Start recording failed:', err);

    safeSendMessage({
      type: 'offscreen:error',
      recordingId,
      error: message,
    });

    return { ok: false, error: message };
  }
}

async function handleFlushOpfs(
  msg: Extract<RuntimeMessage, { type: 'offscreen:flush-opfs' }>,
): Promise<
  | { ok: true; filename: string; folderName?: string; blobUrl?: string }
  | { ok: false; error: string }
> {
  try {
    const opfsDir = await navigator.storage.getDirectory();
    const opfsFileHandle = await opfsDir.getFileHandle(msg.opfsKey);
    const file = await opfsFileHandle.getFile();

    if (msg.mode === 'folder') {
      const dirHandle = await getSavedFolderHandle();
      const permission = await queryFolderPermission(dirHandle);
      if (!dirHandle || permission !== 'granted') {
        return {
          ok: false,
          error: 'Нет доступа к папке сохранения. Подтвердите доступ в настройках.',
        };
      }

      const savedFilename = await writeBlobToFolder(
        dirHandle,
        msg.filename,
        file.stream(),
      );

      // Clean up temporary OPFS file after successful copy to folder
      await opfsDir.removeEntry(msg.opfsKey).catch(() => {});
      const prevUrl = opfsBlobUrls.get(msg.opfsKey);
      if (prevUrl) {
        URL.revokeObjectURL(prevUrl);
        opfsBlobUrls.delete(msg.opfsKey);
      }

      return {
        ok: true,
        filename: savedFilename,
        folderName: dirHandle.name,
      };
    }

    // Downloads mode: return ObjectURL for background chrome.downloads.download
    const prevUrl = opfsBlobUrls.get(msg.opfsKey);
    if (prevUrl) {
      URL.revokeObjectURL(prevUrl);
    }
    const blobUrl = URL.createObjectURL(file);
    opfsBlobUrls.set(msg.opfsKey, blobUrl);

    return {
      ok: true,
      filename: msg.filename,
      blobUrl,
    };
  } catch (err) {
    const error =
      err instanceof DOMException && err.name === 'NotFoundError'
        ? 'Временный файл записи уже удалён или перенесён'
        : err instanceof Error
          ? err.message
          : 'Не удалось экспортировать запись из временного хранилища';
    return { ok: false, error };
  }
}

async function handleDeleteOpfs(opfsKey: string): Promise<{ ok: boolean }> {
  const prevUrl = opfsBlobUrls.get(opfsKey);
  if (prevUrl) {
    URL.revokeObjectURL(prevUrl);
    opfsBlobUrls.delete(opfsKey);
  }
  try {
    const opfsDir = await navigator.storage.getDirectory();
    await opfsDir.removeEntry(opfsKey);
  } catch (err) {
    if (!(err instanceof DOMException && err.name === 'NotFoundError')) {
      console.warn('[Пишу offscreen] Failed deleting OPFS entry:', err);
    }
  }
  return { ok: true };
}

chrome.runtime.onMessage.addListener(
  (message: RuntimeMessage, _sender, sendResponse) => {
    if (!message || typeof message.type !== 'string' || !message.type.startsWith('offscreen:')) {
      return false;
    }

    switch (message.type) {
      case 'offscreen:start': {
        void startRecordingSession(message).then(sendResponse);
        return true;
      }

      case 'offscreen:stop': {
        void stopActiveSession(Boolean(message.discard)).then(() => {
          sendResponse({ ok: true });
        });
        return true;
      }

      case 'offscreen:toggle-pause': {
        if (!activeSession || activeSession.stopping) {
          sendResponse({ ok: false, error: 'Нет активной записи' });
          return false;
        }
        const { recorder } = activeSession;
        if (recorder.state === 'recording') {
          recorder.pause();
          activeSession.pausedAt = Date.now();
          safeSendMessage({
            type: 'offscreen:paused',
            recordingId: activeSession.recordingId,
            paused: true,
          });
          sendResponse({ ok: true, paused: true });
        } else if (recorder.state === 'paused') {
          recorder.resume();
          if (activeSession.pausedAt !== null) {
            activeSession.accumulatedPausedMs += Math.max(
              0,
              Date.now() - activeSession.pausedAt,
            );
            activeSession.pausedAt = null;
          }
          safeSendMessage({
            type: 'offscreen:paused',
            recordingId: activeSession.recordingId,
            paused: false,
          });
          sendResponse({ ok: true, paused: false });
        } else {
          sendResponse({ ok: false, error: 'Запись не готова к паузе' });
        }
        return false;
      }

      case 'offscreen:set-mic-muted': {
        if (!activeSession || activeSession.stopping) {
          sendResponse({ ok: false, error: 'Нет активной записи' });
          return false;
        }
        activeSession.micMuted = message.muted;
        if (activeSession.micGainNode && activeSession.audioCtx) {
          const targetGain = message.muted
            ? 0
            : clamp(activeSession.preferences.micGain, 0.2, 2.5);
          activeSession.micGainNode.gain.setTargetAtTime(
            targetGain,
            activeSession.audioCtx.currentTime,
            0.015,
          );
        }
        sendResponse({ ok: true, muted: message.muted });
        return false;
      }

      case 'offscreen:update-filename': {
        if (!activeSession || activeSession.stopping) {
          sendResponse({ ok: false });
          return false;
        }
        activeSession.desiredFilename = ensureExtension(
          message.filename,
          activeSession.format,
        );
        sendResponse({ ok: true, filename: activeSession.desiredFilename });
        return false;
      }

      case 'offscreen:flush-opfs': {
        void handleFlushOpfs(message).then(sendResponse);
        return true;
      }

      case 'offscreen:delete-opfs': {
        void handleDeleteOpfs(message.opfsKey).then(sendResponse);
        return true;
      }

      default:
        return false;
    }
  },
);
