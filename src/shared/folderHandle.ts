import { withCollisionSuffix } from './naming';
import { savePreferences } from './storage';
import type { FolderPermissionState } from './types';

const DB_NAME = 'reel-folder-db';
const STORE_NAME = 'handles';
const FOLDER_KEY = 'save-folder';

type DirectoryPickerMode = 'read' | 'readwrite';

interface DirectoryPickerOptions {
  id?: string;
  mode?: DirectoryPickerMode;
  startIn?:
    | 'desktop'
    | 'documents'
    | 'downloads'
    | 'music'
    | 'pictures'
    | 'videos'
    | FileSystemHandle;
}

interface PermissionDescriptor {
  mode?: DirectoryPickerMode;
}

interface PermissionCapableDirectoryHandle extends FileSystemDirectoryHandle {
  queryPermission?: (descriptor?: PermissionDescriptor) => Promise<PermissionState>;
  requestPermission?: (descriptor?: PermissionDescriptor) => Promise<PermissionState>;
}

interface WindowWithDirectoryPicker extends Window {
  showDirectoryPicker?: (
    options?: DirectoryPickerOptions,
  ) => Promise<FileSystemDirectoryHandle>;
}

function openFolderDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error ?? new Error('Не удалось открыть IndexedDB для папки'));
  });
}

export async function getSavedFolderHandle(): Promise<FileSystemDirectoryHandle | null> {
  const db = await openFolderDb();
  try {
    return await new Promise<FileSystemDirectoryHandle | null>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.get(FOLDER_KEY);
      req.onsuccess = () =>
        resolve((req.result as FileSystemDirectoryHandle | undefined) ?? null);
      req.onerror = () =>
        reject(req.error ?? new Error('Не удалось прочитать папку из IndexedDB'));
    });
  } finally {
    db.close();
  }
}

export async function saveFolderHandle(
  handle: FileSystemDirectoryHandle,
): Promise<void> {
  const db = await openFolderDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.put(handle, FOLDER_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () =>
        reject(tx.error ?? new Error('Не удалось сохранить папку в IndexedDB'));
      tx.onabort = () =>
        reject(tx.error ?? new Error('Транзакция сохранения папки прервана'));
    });
  } finally {
    db.close();
  }
}

export async function clearFolderHandle(): Promise<void> {
  const db = await openFolderDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.delete(FOLDER_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () =>
        reject(tx.error ?? new Error('Не удалось удалить папку из IndexedDB'));
      tx.onabort = () =>
        reject(tx.error ?? new Error('Транзакция удаления папки прервана'));
    });
  } finally {
    db.close();
  }
}

export async function queryFolderPermission(
  handle?: FileSystemDirectoryHandle | null,
): Promise<FolderPermissionState> {
  const targetHandle = handle === undefined ? await getSavedFolderHandle() : handle;
  if (!targetHandle) {
    return 'missing';
  }

  const capable = targetHandle as PermissionCapableDirectoryHandle;
  if (typeof capable.queryPermission !== 'function') {
    return 'prompt';
  }

  try {
    const state = await capable.queryPermission({ mode: 'readwrite' });
    if (state === 'granted' || state === 'prompt' || state === 'denied') {
      return state;
    }
    return 'prompt';
  } catch {
    return 'denied';
  }
}

export async function requestFolderPermission(
  handle: FileSystemDirectoryHandle,
): Promise<FolderPermissionState> {
  const capable = handle as PermissionCapableDirectoryHandle;
  if (typeof capable.requestPermission !== 'function') {
    return 'denied';
  }

  try {
    const state = await capable.requestPermission({ mode: 'readwrite' });
    if (state === 'granted') {
      await savePreferences({
        destination: 'folder',
        folderName: handle.name,
      });
      return 'granted';
    }
    if (state === 'prompt' || state === 'denied') {
      return state;
    }
    return 'denied';
  } catch {
    return 'denied';
  }
}

export function supportsDirectoryPicker(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof (window as WindowWithDirectoryPicker).showDirectoryPicker === 'function'
  );
}

export async function pickSaveFolder(): Promise<FileSystemDirectoryHandle | null> {
  const picker = (window as WindowWithDirectoryPicker).showDirectoryPicker;
  if (typeof picker !== 'function') {
    throw new Error('Браузер не поддерживает выбор папки (showDirectoryPicker)');
  }

  try {
    const handle = await picker({
      id: 'reel-recordings',
      mode: 'readwrite',
      startIn: 'documents',
    });
    await saveFolderHandle(handle);
    await savePreferences({
      destination: 'folder',
      folderName: handle.name,
    });
    return handle;
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      return null;
    }
    throw err;
  }
}

export async function createUniqueFileHandle(
  dir: FileSystemDirectoryHandle,
  desiredFilename: string,
): Promise<{ handle: FileSystemFileHandle; filename: string }> {
  for (let index = 1; index <= 999; index += 1) {
    const candidate = withCollisionSuffix(desiredFilename, index);
    try {
      await dir.getFileHandle(candidate, { create: false });
      // File exists, try next suffix
    } catch (err) {
      if (err instanceof DOMException && err.name === 'NotFoundError') {
        const handle = await dir.getFileHandle(candidate, { create: true });
        return { handle, filename: candidate };
      }
      throw err;
    }
  }

  throw new Error(
    `Не удалось подобрать уникальное имя файла для "${desiredFilename}"`,
  );
}

export async function writeBlobToFolder(
  dir: FileSystemDirectoryHandle,
  desiredFilename: string,
  data: Blob | ReadableStream<Uint8Array>,
): Promise<string> {
  const { handle, filename } = await createUniqueFileHandle(dir, desiredFilename);
  const writable = await handle.createWritable();

  if (typeof ReadableStream !== 'undefined' && data instanceof ReadableStream) {
    try {
      await data.pipeTo(writable);
      return filename;
    } catch (err) {
      await writable.abort().catch(() => {});
      throw err;
    }
  }

  try {
    await writable.write(data as Blob);
    await writable.close();
    return filename;
  } catch (err) {
    await writable.abort().catch(() => {});
    throw err;
  }
}
