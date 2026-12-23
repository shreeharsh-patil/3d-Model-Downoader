import { browser } from '#imports';
import { getProviderById } from './providers/registry';
import type { DownloaderSettings, DownloadHistoryItem, ExportFormat, TextureFormat, WebsiteId } from './types';

const SETTINGS_KEY = 'model-downloader-settings';
const LEGACY_SETTINGS_KEY = 'meshy-downloader-settings';
const MAX_HISTORY_ITEMS = 20;
const VALID_TEXTURE_FORMATS = new Set<TextureFormat>(['default', 'webp', 'png', 'jpg']);
const VALID_EXPORT_FORMATS = new Set<ExportFormat>(['glb', 'fbx', 'stl', 'obj', 'usdz', 'textures']);

export const DEFAULT_SETTINGS: DownloaderSettings = {
  autoAskToDownload: true,
  textureFormat: 'default',
  textureQuality: 0.92,
  exportFormat: 'glb',
  showCompletionNotification: false,
  debugLogging: false,
  downloadHistory: [],
};

let writeQueue: Promise<unknown> = Promise.resolve();

function serializeWrite<T>(operation: () => Promise<T>): Promise<T> {
  const result = writeQueue.then(operation, operation);
  writeQueue = result.then(() => undefined, () => undefined);
  return result;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cloneDefaultSettings(): DownloaderSettings {
  return { ...DEFAULT_SETTINGS, downloadHistory: [] };
}

function normalizeTextureQuality(rawQuality: unknown, fallback = DEFAULT_SETTINGS.textureQuality): number {
  if (typeof rawQuality !== 'number' || !Number.isFinite(rawQuality)) {
    return fallback;
  }
  return Math.min(1, Math.max(0.1, rawQuality > 1 ? rawQuality / 100 : rawQuality));
}

function normalizeHistoryItem(entry: unknown): DownloadHistoryItem | undefined {
  if (!isPlainObject(entry)) return undefined;
  if (
    typeof entry.id !== 'string' ||
    entry.id.trim().length === 0 ||
    typeof entry.modelName !== 'string' ||
    typeof entry.filename !== 'string' ||
    entry.filename.trim().length === 0 ||
    typeof entry.provider !== 'string' ||
    getProviderById(entry.provider) === undefined ||
    typeof entry.timestamp !== 'number' ||
    !Number.isFinite(entry.timestamp)
  ) {
    return undefined;
  }
  const normalized: DownloadHistoryItem = {
    id: entry.id,
    modelName: entry.modelName,
    provider: entry.provider as WebsiteId,
    filename: entry.filename,
    timestamp: entry.timestamp,
  };
  if (typeof entry.format === 'string' && VALID_EXPORT_FORMATS.has(entry.format as ExportFormat)) {
    normalized.format = entry.format as ExportFormat;
  }
  if (typeof entry.size === 'number' && Number.isFinite(entry.size) && entry.size >= 0) {
    normalized.size = entry.size;
  }
  return normalized;
}

function normalizeSettings(raw: unknown, fallback: DownloaderSettings): DownloaderSettings {
  if (!isPlainObject(raw)) {
    return { ...fallback, downloadHistory: [...fallback.downloadHistory] };
  }
  return {
    autoAskToDownload: typeof raw.autoAskToDownload === 'boolean' ? raw.autoAskToDownload : fallback.autoAskToDownload,
    textureFormat: typeof raw.textureFormat === 'string' && VALID_TEXTURE_FORMATS.has(raw.textureFormat as TextureFormat)
      ? (raw.textureFormat as TextureFormat)
      : fallback.textureFormat,
    textureQuality: raw.textureQuality !== undefined
      ? normalizeTextureQuality(raw.textureQuality, fallback.textureQuality)
      : fallback.textureQuality,
    exportFormat: typeof raw.exportFormat === 'string' && VALID_EXPORT_FORMATS.has(raw.exportFormat as ExportFormat)
      ? (raw.exportFormat as ExportFormat)
      : fallback.exportFormat,
    showCompletionNotification: typeof raw.showCompletionNotification === 'boolean'
      ? raw.showCompletionNotification
      : fallback.showCompletionNotification,
    debugLogging: typeof raw.debugLogging === 'boolean' ? raw.debugLogging : fallback.debugLogging,
    downloadHistory: Array.isArray(raw.downloadHistory)
      ? raw.downloadHistory
          .map(normalizeHistoryItem)
          .filter((item): item is DownloadHistoryItem => item !== undefined)
          .slice(0, MAX_HISTORY_ITEMS)
      : [...fallback.downloadHistory],
  };
}

export async function getSettings(): Promise<DownloaderSettings> {
  try {
    const result = await browser.storage.local.get([SETTINGS_KEY, LEGACY_SETTINGS_KEY]);
    const stored = result[SETTINGS_KEY] || result[LEGACY_SETTINGS_KEY];
    return normalizeSettings(stored, cloneDefaultSettings());
  } catch {
    return cloneDefaultSettings();
  }
}

export async function updateSettings(patch: Partial<DownloaderSettings>): Promise<DownloaderSettings> {
  return serializeWrite(async () => {
    const current = await getSettings();
    if (!isPlainObject(patch)) {
      return current;
    }
    const updated = normalizeSettings(patch, current);
    await browser.storage.local.set({ [SETTINGS_KEY]: updated });
    return updated;
  });
}

export async function addDownloadToHistory(
  item: Omit<DownloadHistoryItem, 'id' | 'timestamp'>,
): Promise<DownloadHistoryItem[]> {
  return serializeWrite(async () => {
    const settings = await getSettings();
    const safeFormat: ExportFormat = typeof item.format === 'string' && VALID_EXPORT_FORMATS.has(item.format)
      ? item.format
      : 'glb';
    const safeSize = typeof item.size === 'number' && Number.isFinite(item.size) && item.size >= 0
      ? item.size
      : undefined;
    const newItem: DownloadHistoryItem = {
      id: `${Date.now()}-${crypto.randomUUID?.() ?? Math.random().toString(36).slice(2, 10)}`,
      timestamp: Date.now(),
      modelName: item.modelName,
      provider: item.provider,
      format: safeFormat,
      filename: item.filename,
      size: safeSize,
    };
    const nextHistory = [newItem, ...settings.downloadHistory].slice(0, MAX_HISTORY_ITEMS);
    await browser.storage.local.set({ [SETTINGS_KEY]: { ...settings, downloadHistory: nextHistory } });
    return nextHistory;
  });
}

export async function clearDownloadHistory(): Promise<void> {
  await updateSettings({ downloadHistory: [] });
}

// Backward compatibility helpers for existing code
export async function getState(): Promise<{
  neverShowAgain: boolean;
  textureFormat: TextureFormat;
  downloadCount: number;
}> {
  const settings = await getSettings();
  return {
    neverShowAgain: !settings.autoAskToDownload,
    textureFormat: settings.textureFormat,
    downloadCount: settings.downloadHistory.length,
  };
}

export async function setState(patch: {
  neverShowAgain?: boolean;
  textureFormat?: TextureFormat;
}): Promise<void> {
  const updates: Partial<DownloaderSettings> = {};
  if (patch.neverShowAgain !== undefined) {
    updates.autoAskToDownload = !patch.neverShowAgain;
  }
  if (patch.textureFormat !== undefined) {
    updates.textureFormat = patch.textureFormat;
  }
  await updateSettings(updates);
}

export async function resetState(): Promise<void> {
  await serializeWrite(() => browser.storage.local.set({ [SETTINGS_KEY]: cloneDefaultSettings() }));
}
