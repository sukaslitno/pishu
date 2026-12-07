import {
  DEFAULT_PREFERENCES,
  INITIAL_RECORDING_STATE,
  type RecordingHistoryEntry,
  type RecordingState,
  type UserPreferences,
} from './types';

const PREFS_KEY = 'reel_preferences';
const RECORDING_STATE_KEY = 'reel_recording_state';
const HISTORY_KEY = 'reel_recording_history';
const MAX_HISTORY_ITEMS = 50;

function mergePreferences(raw: unknown): UserPreferences {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_PREFERENCES };
  }
  return {
    ...DEFAULT_PREFERENCES,
    ...(raw as Partial<UserPreferences>),
  };
}

function mergeRecordingState(raw: unknown): RecordingState {
  if (!raw || typeof raw !== 'object') {
    return { ...INITIAL_RECORDING_STATE };
  }
  return {
    ...INITIAL_RECORDING_STATE,
    ...(raw as Partial<RecordingState>),
  };
}

function normalizeHistory(raw: unknown): RecordingHistoryEntry[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.slice(0, MAX_HISTORY_ITEMS) as RecordingHistoryEntry[];
}

export async function getPreferences(): Promise<UserPreferences> {
  const result = await chrome.storage.local.get(PREFS_KEY);
  return mergePreferences(result[PREFS_KEY]);
}

export async function savePreferences(
  patch: Partial<UserPreferences>,
): Promise<UserPreferences> {
  const current = await getPreferences();
  const next: UserPreferences = {
    ...current,
    ...patch,
  };
  await chrome.storage.local.set({ [PREFS_KEY]: next });
  return next;
}

export function onPreferencesChange(
  cb: (prefs: UserPreferences) => void,
): () => void {
  const listener = (
    changes: Record<string, chrome.storage.StorageChange>,
    areaName: string,
  ) => {
    if (areaName !== 'local' || !(PREFS_KEY in changes)) {
      return;
    }
    cb(mergePreferences(changes[PREFS_KEY].newValue));
  };
  chrome.storage.onChanged.addListener(listener);
  return () => {
    chrome.storage.onChanged.removeListener(listener);
  };
}

export async function getRecordingState(): Promise<RecordingState> {
  const result = await chrome.storage.session.get(RECORDING_STATE_KEY);
  return mergeRecordingState(result[RECORDING_STATE_KEY]);
}

export async function setRecordingState(next: RecordingState): Promise<void> {
  await chrome.storage.session.set({ [RECORDING_STATE_KEY]: next });
}

export async function patchRecordingState(
  patch: Partial<RecordingState>,
): Promise<RecordingState> {
  const current = await getRecordingState();
  const next: RecordingState = {
    ...current,
    ...patch,
  };
  await setRecordingState(next);
  return next;
}

export function onRecordingStateChange(
  cb: (state: RecordingState) => void,
): () => void {
  const listener = (
    changes: Record<string, chrome.storage.StorageChange>,
    areaName: string,
  ) => {
    if (areaName !== 'session' || !(RECORDING_STATE_KEY in changes)) {
      return;
    }
    cb(mergeRecordingState(changes[RECORDING_STATE_KEY].newValue));
  };
  chrome.storage.onChanged.addListener(listener);
  return () => {
    chrome.storage.onChanged.removeListener(listener);
  };
}

export async function getHistory(): Promise<RecordingHistoryEntry[]> {
  const result = await chrome.storage.local.get(HISTORY_KEY);
  return normalizeHistory(result[HISTORY_KEY]);
}

export async function addHistoryEntry(
  entry: RecordingHistoryEntry,
): Promise<RecordingHistoryEntry[]> {
  const current = await getHistory();
  const deduped = current.filter((item) => item.id !== entry.id);
  const next = [entry, ...deduped].slice(0, MAX_HISTORY_ITEMS);
  await chrome.storage.local.set({ [HISTORY_KEY]: next });
  return next;
}

export async function updateHistoryEntry(
  id: string,
  patch: Partial<RecordingHistoryEntry>,
): Promise<RecordingHistoryEntry[]> {
  const current = await getHistory();
  const next = current.map((item) =>
    item.id === id ? { ...item, ...patch } : item,
  );
  await chrome.storage.local.set({ [HISTORY_KEY]: next });
  return next;
}

export async function removeHistoryEntry(
  id: string,
): Promise<RecordingHistoryEntry[]> {
  const current = await getHistory();
  const next = current.filter((item) => item.id !== id);
  await chrome.storage.local.set({ [HISTORY_KEY]: next });
  return next;
}

export async function clearHistory(): Promise<void> {
  await chrome.storage.local.set({ [HISTORY_KEY]: [] });
}

export function onHistoryChange(
  cb: (items: RecordingHistoryEntry[]) => void,
): () => void {
  const listener = (
    changes: Record<string, chrome.storage.StorageChange>,
    areaName: string,
  ) => {
    if (areaName !== 'local' || !(HISTORY_KEY in changes)) {
      return;
    }
    cb(normalizeHistory(changes[HISTORY_KEY].newValue));
  };
  chrome.storage.onChanged.addListener(listener);
  return () => {
    chrome.storage.onChanged.removeListener(listener);
  };
}
