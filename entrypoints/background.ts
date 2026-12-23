import { browser, defineBackground } from '#imports';
import { DEFAULT_CHUNK_SIZE, encodeBufferSlice, encodeModelBuffer } from '../src/lib/binary-message';
import { logger } from '../src/lib/logger';
import { isExtensionMessage } from '../src/lib/messages';
import { findProvider, getProviderById } from '../src/lib/providers/registry';
import {
  clearDownloadHistory,
  addDownloadToHistory,
  getSettings,
  getState,
  setState,
  updateSettings,
} from '../src/lib/storage';
import { tabStateManager } from '../src/lib/tab-state';
import { processTripoGlb } from '../src/lib/tripo-processing';
import type { PageState, TabState, TextureFormat } from '../src/lib/types';

interface ActiveTransfer {
  buffer: ArrayBuffer;
  createdAt: number;
  totalChunks: number;
  fetchedChunks: Set<number>;
}
const MAX_ACTIVE_TRANSFERS = 3;
const MAX_ACTIVE_TRANSFER_BYTES = 256 * 1024 * 1024;
const MIME_TYPE_PATTERN = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i;
const SAFE_DATA_MIME_TYPES = new Set([
  'application/octet-stream',
  'application/zip',
  'model/gltf-binary',
  'model/gltf+json',
  'model/stl',
  'model/obj',
  'model/vnd.usdz+zip',
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/avif',
  'image/ktx2',
]);
const VALID_MODEL_STATUSES = new Set([
  'detecting',
  'generating',
  'ready',
  'processing',
  'downloading',
  'complete',
  'error',
]);
const VALID_MODEL_FORMATS = new Set(['glb', 'gltf', 'fbx']);
const VALID_EXPORT_FORMATS = new Set(['glb', 'fbx', 'stl', 'obj', 'usdz', 'textures']);
const activeTransfers = new Map<string, ActiveTransfer>();
const contentRevisions = new Map<number, { pageUrl?: string; revision: number }>();

function pruneStaleTransfers(preserveId?: string) {
  const now = Date.now();
  let totalBytes = 0;
  for (const [id, transfer] of activeTransfers.entries()) {
    if (id !== preserveId && now - transfer.createdAt > 5 * 60 * 1000) {
      activeTransfers.delete(id);
    } else {
      totalBytes += transfer.buffer.byteLength;
    }
  }
  while (activeTransfers.size > MAX_ACTIVE_TRANSFERS || totalBytes > MAX_ACTIVE_TRANSFER_BYTES) {
    let oldestKey: string | undefined;
    for (const key of activeTransfers.keys()) {
      if (key !== preserveId) {
        oldestKey = key;
        break;
      }
    }
    if (oldestKey === undefined) break;
    const removed = activeTransfers.get(oldestKey);
    if (removed) totalBytes -= removed.buffer.byteLength;
    activeTransfers.delete(oldestKey);
  }
}

async function getActiveTab() {
  try {
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
    return tab;
  } catch {
    return undefined;
  }
}

async function getActiveTabState(forceRefresh = false): Promise<TabState> {
  const tab = await getActiveTab();
  const tabId = tab?.id;
  const url = tab?.url;
  const provider = findProvider(url);

  const baseState: TabState = {
    tabId,
    url,
    currentWebsiteId: provider?.id,
    currentWebsiteLabel: provider?.label,
    isSupportedWebsite: provider !== undefined,
    isMeshy: provider?.id === 'meshy',
    shouldRedirect: provider === undefined,
    status: provider ? 'detecting' : 'ready',
  };

  if (!tabId || !provider) {
    return baseState;
  }

  if (forceRefresh) {
    tabStateManager.remove(tabId);
    contentRevisions.delete(tabId);
  }

  // Get or init isolated tab state
  const tabModel = tabStateManager.getOrCreate(tabId, url);
  const tabRevision = tabModel.revision;
  baseState.model = tabModel.model;
  baseState.status = tabModel.status;
  baseState.error = tabModel.error;

  // Query content script for latest page state
  try {
    const pageState = (await browser.tabs.sendMessage(tabId, {
      type: forceRefresh ? 'refresh-detection' : 'get-page-state',
      refresh: forceRefresh,
    })) as PageState | undefined;
    if (!pageState || typeof pageState !== 'object') {
      return baseState;
    }
    baseState.page = pageState;
    if (pageState.status) {
      baseState.status = pageState.status;
    }
    if (pageState.previewUrl) {
      baseState.previewUrl = pageState.previewUrl;
    }

    // Only populate baseState.model when the content script actually detected a model.
    // A bare page heading/modelName (e.g. "Low") must never create a fake Ready card.
    if (pageState.hasDecodedGlb || pageState.hasActiveModel) {
      const sameModel = Boolean(
        baseState.model &&
        (!pageState.activeModelKey || baseState.model.id === pageState.activeModelKey),
      );
      const modelName = pageState.modelName || (sameModel ? baseState.model?.name : undefined) || 'Current 3D Model';
      const previewUrl = pageState.previewUrl || (sameModel ? baseState.model?.previewUrl : undefined);
      const modelSize = pageState.lastGlbSize || (sameModel ? baseState.model?.size : undefined);
      const modelId = pageState.activeModelKey || (sameModel ? baseState.model?.id : undefined) || url || `model-${tabId}`;

      baseState.model = {
        id: modelId,
        provider: provider.id,
        name: modelName,
        pageUrl: url || '',
        format: pageState.activeModelFormat || 'glb',
        detectedAt: (sameModel ? baseState.model?.detectedAt : undefined) || Date.now(),
        size: modelSize,
        status: pageState.hasDecodedGlb ? 'ready' : 'detecting',
        previewUrl,
        metadata: pageState.metadata || (sameModel ? baseState.model?.metadata : undefined),
      };
      tabStateManager.updateModel(tabId, baseState.model, tabRevision);
    } else {
      baseState.model = undefined;
      tabStateManager.clearModel(tabId, tabRevision, pageState.status ?? 'detecting');
    }
  } catch {
    logger.debug('Background', `Content script not yet ready on tab ${tabId}`);
  }

  if (!baseState.previewUrl && baseState.model?.previewUrl) {
    baseState.previewUrl = baseState.model.previewUrl;
  }

  return baseState;
}

export default defineBackground(() => {
  logger.info('Background', 'PolyFetch 3D background service worker initialized');

  // Clean up tab state when tabs close
  browser.tabs.onRemoved?.addListener((tabId) => {
    tabStateManager.remove(tabId);
    contentRevisions.delete(tabId);
  });

  // Invalidate stale model state when tabs navigate
  browser.tabs.onUpdated?.addListener((tabId, changeInfo) => {
    if (changeInfo.url) {
      tabStateManager.onUrlChange(tabId, changeInfo.url);
      contentRevisions.delete(tabId);
    }
  });

  browser.runtime.onMessage.addListener((rawMessage, sender, sendResponse) => {
    if (!isExtensionMessage(rawMessage)) return;

    const message = rawMessage;
    const respondAsync = (promise: Promise<unknown>): true => {
      promise.then(
        (result) => sendResponse(result),
        (error) => sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) }),
      );
      return true;
    };

    if (message.type === 'get-state') {
      return respondAsync(getState());
    }

    if (message.type === 'get-settings') {
      return respondAsync(getSettings());
    }

    if (message.type === 'update-settings') {
      return respondAsync(updateSettings(message.settings));
    }

    if (message.type === 'set-never-show-again') {
      return respondAsync(setState({ neverShowAgain: Boolean(message.value) }));
    }

    if (message.type === 'set-texture-format') {
      const allowedFormats: TextureFormat[] = ['default', 'webp', 'png', 'jpg'];
      const textureFormat = allowedFormats.includes(message.value as TextureFormat)
        ? (message.value as TextureFormat)
        : 'default';
      return respondAsync(setState({ textureFormat }));
    }

    if (message.type === 'set-export-format') {
      const allowed: import('../src/lib/types').ExportFormat[] = ['glb', 'fbx', 'stl', 'obj', 'usdz', 'textures'];
      const exportFormat = allowed.includes(message.value as import('../src/lib/types').ExportFormat)
        ? (message.value as import('../src/lib/types').ExportFormat)
        : 'glb';
      return respondAsync(updateSettings({ exportFormat }));
    }

    if (message.type === 'get-download-history') {
      return respondAsync(getSettings().then((s) => s.downloadHistory));
    }

    if (message.type === 'clear-download-history') {
      return respondAsync(clearDownloadHistory().then(() => ({ ok: true })));
    }

    if (message.type === 'record-download') {
      if (
        !message.item ||
        typeof message.item !== 'object' ||
        Array.isArray(message.item) ||
        typeof message.item.filename !== 'string' ||
        message.item.filename.trim().length === 0 ||
        typeof message.item.modelName !== 'string' ||
        typeof message.item.provider !== 'string' ||
        getProviderById(message.item.provider) === undefined ||
        (message.item.format !== undefined && (typeof message.item.format !== 'string' || !VALID_EXPORT_FORMATS.has(message.item.format))) ||
        (message.item.size !== undefined && (typeof message.item.size !== 'number' || !Number.isFinite(message.item.size) || message.item.size < 0))
      ) {
        sendResponse({ ok: false, error: 'Invalid download history item.' });
        return false;
      }
      return respondAsync(addDownloadToHistory(message.item).then((history) => ({ ok: true, data: history })));
    }

    if (message.type === 'open-workspace') {
      return respondAsync((async () => {
        let pageUrl = sender.tab?.url;
        if (!pageUrl) {
          const [activeTab] = await browser.tabs.query({ active: true, currentWindow: true });
          pageUrl = activeTab?.url;
        }
        const provider = findProvider(pageUrl);
        return browser.tabs.create({
          url: provider?.workspaceUrl ?? 'https://www.meshy.ai/workspace',
        });
      })());
    }

    if (message.type === 'get-active-tab-state') {
      return respondAsync(getActiveTabState(Boolean((message as { refresh?: boolean }).refresh)));
    }

    if (message.type === 'refresh-active-tab') {
      return respondAsync(getActiveTabState(true));
    }

    if (message.type === 'tab-model-updated') {
      if (!message.payload || typeof message.payload !== 'object') {
        sendResponse({ ok: false, error: 'Invalid tab model payload.' });
        return false;
      }
      const { model, pageUrl, status, revision } = message.payload;
      const tabId = sender.tab?.id;
      if (typeof tabId !== 'number' || !Number.isInteger(tabId) || tabId <= 0) {
        sendResponse({ ok: false, error: 'Missing sender tab context.' });
        return false;
      }
      // Reject delayed updates from a previous page URL before touching tab state.
      if (sender.tab?.url && pageUrl && sender.tab.url !== pageUrl) {
        sendResponse({ ok: true });
        return false;
      }
      const effectiveUrl = sender.tab?.url ?? pageUrl;
      const current = tabStateManager.getOrCreate(tabId, effectiveUrl);
      let tracked = contentRevisions.get(tabId);
      if (!tracked || (effectiveUrl && tracked.pageUrl !== effectiveUrl)) {
        tracked = { pageUrl: effectiveUrl, revision: -Infinity };
        contentRevisions.set(tabId, tracked);
      }
      const hasRevision = typeof revision === 'number' && Number.isFinite(revision);
      if (hasRevision && revision < tracked.revision) {
        sendResponse({ ok: true });
        return false;
      }
      if (model !== undefined && model !== null) {
        const validModel =
          typeof model === 'object' &&
          !Array.isArray(model) &&
          typeof model.id === 'string' &&
          model.id.trim().length > 0 &&
          typeof model.provider === 'string' &&
          getProviderById(model.provider) !== undefined &&
          typeof model.pageUrl === 'string' &&
          typeof model.format === 'string' &&
          VALID_MODEL_FORMATS.has(model.format) &&
          typeof model.detectedAt === 'number' &&
          Number.isFinite(model.detectedAt) &&
          typeof model.status === 'string' &&
          VALID_MODEL_STATUSES.has(model.status);
        if (!validModel) {
          sendResponse({ ok: false, error: 'Invalid model state.' });
          return false;
        }
        const isNewerRevision = hasRevision && revision > tracked.revision;
        if (
          isNewerRevision ||
          !current.model ||
          model.id !== current.model.id ||
          model.detectedAt >= current.model.detectedAt
        ) {
          tabStateManager.updateModel(tabId, model, current.revision);
          if (hasRevision) tracked.revision = revision;
        }
      } else {
        const safeStatus = typeof status === 'string' && VALID_MODEL_STATUSES.has(status) ? status : 'detecting';
        tabStateManager.clearModel(tabId, current.revision, safeStatus);
        if (hasRevision) tracked.revision = revision;
      }
      sendResponse({ ok: true });
      return false;
    }

    if (message.type === 'process-tripo-glb' || message.type === 'process-model-glb') {
      const url = typeof message.url === 'string' ? message.url : undefined;
      const provider = message.provider || 'tripo';
      if (!url) {
        sendResponse({ ok: false, error: 'No model GLB URL was provided.' });
        return false;
      }

      return respondAsync(processTripoGlb(url, message.modelName, provider)
        .then((result) => {
          // If buffer is small (<= 16MB), send it inline for fast single-roundtrip response
          if (result.byteLength <= 16 * 1024 * 1024) {
            return {
              ok: true,
              bufferBase64: encodeModelBuffer(result.buffer),
              byteLength: result.byteLength,
              filename: result.filename,
              format: result.format,
              validation: result.validation,
            };
          }

          // Reject models exceeding total transfer memory budget before caching.
          if (result.byteLength > MAX_ACTIVE_TRANSFER_BYTES) {
            return {
              ok: false,
              error: `The processed model (${Math.round(result.byteLength / (1024 * 1024))} MB) exceeds the extension transfer limit. Use the website’s native download.`,
            };
          }

          // For large models (> 16MB), transfer via chunks so Chrome's 64MB IPC limit is never exceeded
          const chunkSize = DEFAULT_CHUNK_SIZE;
          const totalChunks = Math.ceil(result.byteLength / chunkSize);
          const transferId = `xfer-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
          activeTransfers.set(transferId, {
            buffer: result.buffer,
            createdAt: Date.now(),
            totalChunks,
            fetchedChunks: new Set<number>(),
          });
          pruneStaleTransfers(transferId);

          return {
            ok: true,
            chunked: true,
            transferId,
            chunkSize,
            totalChunks,
            byteLength: result.byteLength,
            filename: result.filename,
            format: result.format,
            validation: result.validation,
          };
        })
        .catch((error) => {
          logger.error('Background', `${provider} processing failed`, error);
          return {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          };
        }));
    }

    if (message.type === 'get-transfer-chunk') {
      const { transferId, chunkIndex } = message;
      if (typeof transferId !== 'string') {
        sendResponse({ ok: false, error: 'Invalid transfer session ID.' });
        return false;
      }
      const transfer = activeTransfers.get(transferId);
      if (!transfer) {
        sendResponse({ ok: false, error: 'Transfer session expired or not found.' });
        return false;
      }
      const chunkSize = DEFAULT_CHUNK_SIZE;
      const totalChunks = transfer.totalChunks;
      if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= totalChunks) {
        sendResponse({ ok: false, error: `Invalid chunk index: ${String(chunkIndex)}.` });
        return false;
      }
      const start = chunkIndex * chunkSize;
      const end = Math.min(start + chunkSize, transfer.buffer.byteLength);
      const chunkBase64 = encodeBufferSlice(transfer.buffer, start, end);

      transfer.fetchedChunks.add(chunkIndex);
      if (transfer.fetchedChunks.size >= totalChunks) {
        setTimeout(() => {
          if (activeTransfers.get(transferId) === transfer) {
            activeTransfers.delete(transferId);
          }
        }, 15000);
      }

      sendResponse({
        ok: true,
        chunkBase64,
        chunkIndex,
        totalChunks,
      });
      return false;
    }

    if (message.type === 'trigger-download') {
      const { filename, bufferBase64, mimeType, url } = message;
      try {
        if (
          typeof filename !== 'string' ||
          filename.trim().length === 0 ||
          /(?:^|[\\/])\.\.(?:[\\/]|$)|^[\\/]|^[a-zA-Z]:|[\x00-\x1f]/.test(filename)
        ) {
          sendResponse({ ok: false, error: 'Invalid download filename.' });
          return false;
        }
        if (url !== undefined) {
          if (typeof url !== 'string') {
            sendResponse({ ok: false, error: 'Unsupported download URL scheme.' });
            return false;
          }
          if (/^data:/i.test(url)) {
            const dataMatch = url.match(/^data:([^;,]+)(?:;base64)?,/i);
            const dataMime = dataMatch?.[1];
            if (!dataMime || !MIME_TYPE_PATTERN.test(dataMime) || !SAFE_DATA_MIME_TYPES.has(dataMime.toLowerCase())) {
              sendResponse({ ok: false, error: 'Unsupported data URL MIME type.' });
              return false;
            }
          } else if (!/^https?:\/\//i.test(url)) {
            sendResponse({ ok: false, error: 'Unsupported download URL scheme.' });
            return false;
          }
        }
        if (bufferBase64 !== undefined && typeof bufferBase64 !== 'string') {
          sendResponse({ ok: false, error: 'Invalid download buffer payload.' });
          return false;
        }
        let downloadUrl: string | undefined = url;
        if (!downloadUrl && bufferBase64) {
          const resolvedMimeType = mimeType === undefined ? 'application/octet-stream' : mimeType;
          if (
            typeof resolvedMimeType !== 'string' ||
            !MIME_TYPE_PATTERN.test(resolvedMimeType) ||
            !SAFE_DATA_MIME_TYPES.has(resolvedMimeType.toLowerCase())
          ) {
            sendResponse({ ok: false, error: 'Invalid or unsupported MIME type.' });
            return false;
          }
          downloadUrl = `data:${resolvedMimeType.toLowerCase()};base64,${bufferBase64}`;
        }
        if (!downloadUrl) {
          sendResponse({ ok: false, error: 'No download URL or buffer provided' });
          return false;
        }
        if (browser.downloads?.download) {
          return respondAsync(browser.downloads.download({
            url: downloadUrl,
            filename,
            saveAs: false,
          }).then((downloadId) => {
            logger.info('Background', `Browser download started: ${filename} (id ${downloadId})`);
            return { ok: true, downloadId };
          }).catch((error) => {
            logger.warn('Background', `Browser download failed for ${filename}`, error);
            return { ok: false, error: error instanceof Error ? error.message : String(error) };
          }));
        }
        sendResponse({ ok: false, error: 'browser.downloads API not available' });
        return false;
      } catch (error) {
        logger.warn('Background', 'trigger-download error', error);
        sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) });
        return false;
      }
    }

    if (message.type === 'download-active-tab-mesh') {
      const exportFormat = message.exportFormat;
      return respondAsync(getActiveTab().then(async (tab) => {
        if (!tab?.id || !tab.url) {
          return { ok: false, error: 'No active tab found.' };
        }
        const provider = findProvider(tab.url);
        if (!provider) {
          return { ok: false, error: 'Active tab is not a supported 3D generation website.' };
        }

        try {
          return await browser.tabs.sendMessage(tab.id, {
            type: 'download-last-mesh',
            exportFormat,
          });
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      }));
    }
  });
});
