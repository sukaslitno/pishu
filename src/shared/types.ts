export type QualityPreset = 'compact' | 'standard' | 'high';
export type ContainerFormat = 'mp4' | 'webm';
export type SaveDestination = 'folder' | 'downloads';
export type FolderPermissionState = 'granted' | 'prompt' | 'denied' | 'missing';
export type AppTheme = 'dark' | 'light';

export interface UserPreferences {
  // Capture sources
  recordTabAudio: boolean;
  recordMic: boolean;
  micDeviceId: string; // '' means system default
  micDeviceLabel: string;
  micGain: number; // 0.5 - 2.0, default 1.0
  tabGain: number; // 0.5 - 1.5, default 1.0

  // Video settings
  quality: QualityPreset;
  fps: 15 | 24 | 30 | 60;
  format: ContainerFormat;

  // Saving & naming
  destination: SaveDestination;
  folderName: string;
  downloadsSubfolder: string; // fallback subfolder inside Downloads, e.g. 'Пишу'
  filenameTemplate: string; // e.g. '{title} — {YYYY}-{MM}-{DD} {HH}.{mm}'

  // UX
  openFloatingHud: boolean;
  hudAutoEnabledV2?: boolean;
  showSaveNotifications: boolean;
  onboardingCompleted: boolean;
  theme: AppTheme;
}

export const DEFAULT_PREFERENCES: UserPreferences = {
  recordTabAudio: true,
  recordMic: true,
  micDeviceId: '',
  micDeviceLabel: 'Системный по умолчанию',
  micGain: 1.0,
  tabGain: 1.0,

  quality: 'standard',
  fps: 24,
  format: 'mp4',

  destination: 'folder',
  folderName: '',
  downloadsSubfolder: 'Пишу',
  filenameTemplate: '{title} — {YYYY}-{MM}-{DD} {HH}.{mm}',

  openFloatingHud: true,
  showSaveNotifications: true,
  onboardingCompleted: false,
  theme: 'dark',
};

export type RecordingPhase = 'idle' | 'starting' | 'recording' | 'paused' | 'saving';

export interface RecordingState {
  phase: RecordingPhase;
  recordingId: string | null;
  tabId: number | null;
  tabTitle: string;
  tabUrl: string;
  platform: CallPlatform;
  callTitle: string;
  filename: string;
  startedAt: number | null;
  pausedAt: number | null;
  accumulatedPausedMs: number;
  bytesWritten: number;
  storageMode: 'direct-folder' | 'opfs' | null;
  micEnabled: boolean;
  micMuted: boolean;
  tabAudioEnabled: boolean;
  mimeType: string;
  error: string | null;
  lastNotice: SaveNotice | null;
}

export const INITIAL_RECORDING_STATE: RecordingState = {
  phase: 'idle',
  recordingId: null,
  tabId: null,
  tabTitle: '',
  tabUrl: '',
  platform: 'web',
  callTitle: '',
  filename: '',
  startedAt: null,
  pausedAt: null,
  accumulatedPausedMs: 0,
  bytesWritten: 0,
  storageMode: null,
  micEnabled: true,
  micMuted: false,
  tabAudioEnabled: true,
  mimeType: '',
  error: null,
  lastNotice: null,
};

export type CallPlatform =
  | 'google-meet'
  | 'kontur-tolk'
  | 'yandex-telemost'
  | 'zoom'
  | 'teams'
  | 'discord'
  | 'jitsi'
  | 'slack'
  | 'telegram'
  | 'vk-calls'
  | 'salute-jazz'
  | 'web';

export interface DetectedCallInfo {
  title: string;
  platform: CallPlatform;
  platformLabel: string;
  url: string;
  rawTitle: string;
}

export interface SaveNotice {
  id: string;
  kind: 'saved' | 'saved-downloads' | 'pending-opfs' | 'discarded' | 'error';
  filename: string;
  locationLabel: string;
  bytes: number;
  durationSec: number;
  message: string;
  opfsKey?: string;
  createdAt: number;
}

export interface RecordingHistoryEntry {
  id: string;
  title: string;
  filename: string;
  platform: CallPlatform;
  platformLabel: string;
  url: string;
  startedAt: number;
  durationSec: number;
  bytes: number;
  format: ContainerFormat;
  locationLabel: string;
  status: 'saved-folder' | 'saved-downloads' | 'pending-opfs';
  opfsKey?: string;
}

export interface AudioLevels {
  tab: number; // 0..1
  mic: number; // 0..1
}

// Messages exchanged between UI <-> Background <-> Offscreen
export type RuntimeMessage =
  | {
      type: 'ui:start-recording';
      tabId: number;
      callTitle?: string;
      platform?: CallPlatform;
      tabUrl?: string;
      tabTitle?: string;
    }
  | { type: 'ui:stop-recording'; discard?: boolean }
  | { type: 'ui:toggle-pause' }
  | { type: 'ui:toggle-mic-mute' }
  | { type: 'ui:update-call-title'; callTitle: string }
  | { type: 'ui:detect-tab-call'; tabId: number }
  | { type: 'ui:open-setup'; section?: 'folder' | 'mic' | 'settings' | 'pending' }
  | { type: 'ui:toggle-hud' }
  | { type: 'ui:flush-opfs-item'; opfsKey: string; filename: string; entryId?: string }
  | { type: 'ui:download-opfs-item'; opfsKey: string; filename: string; entryId?: string }
  | { type: 'ui:delete-opfs-item'; opfsKey: string; entryId?: string }
  | { type: 'ui:clear-error' }
  | { type: 'ui:clear-notice' }
  | { type: 'hud:get-state' }
  | { type: 'hud:dismissed' }
  // Background -> Offscreen
  | {
      type: 'offscreen:start';
      recordingId: string;
      streamId: string;
      tabId: number;
      callTitle: string;
      filename: string;
      startedAt: number;
      preferences: UserPreferences;
    }
  | { type: 'offscreen:stop'; discard?: boolean }
  | { type: 'offscreen:toggle-pause' }
  | { type: 'offscreen:set-mic-muted'; muted: boolean }
  | { type: 'offscreen:update-filename'; filename: string; callTitle: string }
  | {
      type: 'offscreen:flush-opfs';
      opfsKey: string;
      filename: string;
      mode: 'folder' | 'downloads';
      downloadsSubfolder: string;
    }
  | { type: 'offscreen:delete-opfs'; opfsKey: string }
  // Offscreen -> Background
  | {
      type: 'offscreen:started';
      recordingId: string;
      mimeType: string;
      storageMode: 'direct-folder' | 'opfs';
      actualFilename: string;
      micActive: boolean;
      micError?: string;
    }
  | {
      type: 'offscreen:progress';
      recordingId: string;
      bytesWritten: number;
    }
  | {
      type: 'offscreen:paused';
      recordingId: string;
      paused: boolean;
    }
  | {
      type: 'offscreen:finished';
      recordingId: string;
      discarded: boolean;
      filename: string;
      bytes: number;
      durationSec: number;
      format: ContainerFormat;
      savedTo: 'folder' | 'opfs' | 'none';
      folderName?: string;
      opfsKey?: string;
      blobUrl?: string;
      fallbackReason?: string;
    }
  | {
      type: 'offscreen:error';
      recordingId?: string;
      error: string;
    };
