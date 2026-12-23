import { browser, createShadowRootUi, defineContentScript } from '#imports';
import { mount, unmount } from 'svelte';
import Overlay from './Overlay.svelte';
import { executeDownload } from '../../src/lib/download-service';
import { DEFAULT_CHUNK_SIZE, decodeModelBuffer } from '../../src/lib/binary-message';
import { DownloadJobController } from '../../src/lib/download-job';
import { validateGlb } from '../../src/lib/glb-validator';
import { logger } from '../../src/lib/logger';
import { BRIDGE_SOURCE, CONTENT_SOURCE, isMainWorldMessage } from '../../src/lib/messages';
import { findProvider } from '../../src/lib/providers/registry';
import { tripoProvider } from '../../src/lib/providers/tripo/tripo-provider';
import { TripoModelStore, getTripoAssetTaskKey, type TripoDetectionSource } from '../../src/lib/providers/tripo/model-state';
import type { ModelProvider } from '../../src/lib/providers/provider.interface';
import type { DetectedModel, DownloaderSettings, ExportFormat, ModelFormat, ModelMetadata, PageState } from '../../src/lib/types';

function getActiveProvider(): ModelProvider {
  return findProvider(window.location.href) ?? tripoProvider;
}

let lastDownloadAt: number | undefined;
let resourceObserver: PerformanceObserver | undefined;
const ignoredResourceKeys = new Set<string>();
const MAX_IGNORED_RESOURCES = 512;
const jobs = new DownloadJobController();
const tripoModelStore = new TripoModelStore();
let lastPageHint = getActiveProvider().extractModelId(window.location.href)?.toLowerCase();

function getTargetOrigin(): string {
  return window.location.origin && window.location.origin !== 'null'
    ? window.location.origin
    : '*';
}

function getModelFormatFromUrl(url?: string): ModelFormat {
  if (!url) return 'glb';
  try {
    return /\.fbx$/i.test(new URL(url, window.location.href).pathname) ? 'fbx' : 'glb';
  } catch {
    return /\.fbx(?:[?#]|$)/i.test(url) ? 'fbx' : 'glb';
  }
}

const overlayConfig = {
  eventPrefix: 'model-downloader',
  get assetLabel() {
    return `${getActiveProvider().label} model`;
  },
  fileFormat: 'GLB',
};

const GENERIC_MODEL_TITLES = /^(?:tripo|workspace|studio|luma|rodin|sketchfab|poly|low|medium|high|auto|free|pro|max|export|input|assets|home|model|models|preview|settings|draft|base|pbr|hd|beta)$/i;
const loggedUnmatchedAssets = new Set<string>();

function sanitizeAssetForLog(url: string): string {
  try {
    const parsed = new URL(url, window.location.href);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return url.split('?')[0].split('#')[0];
  }
}

function logUnmatchedAsset(url: string, reason: string): void {
  const clean = sanitizeAssetForLog(url);
  if (/loading-model-preset/i.test(clean)) return;
  const key = `${reason}:${clean}`;
  if (loggedUnmatchedAssets.has(key) || loggedUnmatchedAssets.size >= 20) return;
  loggedUnmatchedAssets.add(key);
  logger.info('Tripo', `Unmatched 3D resource (${reason}):`, clean);
}

function extractSlugTitle(pageUrl: string): string | undefined {
  try {
    const parsed = new URL(pageUrl);
    const match = parsed.pathname.match(/\/3d-model\/([^/]+)/i);
    if (!match?.[1]) return undefined;
    const withoutUuid = match[1]
      .replace(/-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i, '')
      .replace(/[-_]+/g, ' ')
      .trim();
    if (withoutUuid.length >= 4 && !GENERIC_MODEL_TITLES.test(withoutUuid)) {
      return withoutUuid.charAt(0).toUpperCase() + withoutUuid.slice(1);
    }
  } catch {
    // ignore
  }
  return undefined;
}

function extractTripoModelName(): string | undefined {
  if (!tripoModelStore.active) return undefined;

  try {
    const slugTitle = extractSlugTitle(window.location.href);
    if (slugTitle) return slugTitle;

    const ogTitle = document.querySelector('meta[property="og:title"]')?.getAttribute('content');
    if (ogTitle) {
      const clean = ogTitle.split(/[-–|]/)[0].trim();
      if (clean.length >= 3 && clean.length < 80 && !GENERIC_MODEL_TITLES.test(clean) && !/tripo|workspace|studio|luma|rodin|sketchfab|poly/i.test(clean)) {
        return clean;
      }
    }

    const heading = document.querySelector('h1, [class*="model-name"]');
    if (heading?.textContent && heading.textContent.trim().length >= 3) {
      const text = heading.textContent.trim();
      if (text.length < 80 && !GENERIC_MODEL_TITLES.test(text) && !/tripo|workspace|studio|luma|rodin|sketchfab|poly/i.test(text)) {
        return text;
      }
    }
    if (tripoModelStore.active?.url) {
      return getActiveProvider().extractModelId(tripoModelStore.active.url);
    }
  } catch {
    // ignore
  }
  return undefined;
}

function extractTripoThumbnailUrl(): string | undefined {
  if (tripoModelStore.active?.previewUrl) {
    return tripoModelStore.active.previewUrl;
  }

  try {
    // Prefer a thumbnail matching the active model's task ID (e.g., studio_mesh.webp).
    const taskKey = tripoModelStore.active?.url ? getTripoAssetTaskKey(tripoModelStore.active.url) : undefined;
    if (taskKey && taskKey.length >= 8) {
      const imgs = Array.from(document.querySelectorAll('img'));
      const matched = imgs.find((img) => img.src && img.src.toLowerCase().includes(taskKey));
      if (matched?.src) return matched.src;
    }

    // 1. Look for rendered model preview or thumbnail images in the DOM
    const imgSelectors = [
      'img[src*="thumbnail"]',
      'img[src*="preview"]',
      'img[src*="render"]',
      'img[src*="cover"]',
      'img[src*="task"]',
      '[class*="active"] img',
      '[class*="preview"] img',
      '[class*="thumbnail"] img',
      'main img',
    ];

    for (const selector of imgSelectors) {
      const imgs = Array.from(document.querySelectorAll(selector)) as HTMLImageElement[];
      for (const img of imgs) {
        if (img?.src && img.src.startsWith('http') && !/avatar|logo|favicon|badge|icon/i.test(img.src)) {
          return img.src;
        }
      }
    }

    // 2. Check OpenGraph image meta tag
    const ogImage = document.querySelector('meta[property="og:image"]')?.getAttribute('content');
    if (ogImage && ogImage.startsWith('http') && !/default|logo/i.test(ogImage)) {
      return ogImage;
    }

    // 3. Fallback to 3D canvas snapshot
    const canvas = document.querySelector('main canvas, [class*="viewer"] canvas, canvas') as HTMLCanvasElement | null;
    if (canvas && canvas.width >= 64 && canvas.height >= 64) {
      try {
        const dataUrl = canvas.toDataURL('image/webp', 0.8);
        if (dataUrl && dataUrl.length > 500) {
          return dataUrl;
        }
      } catch {
        // canvas might be tainted or context not preserved
      }
    }
  } catch {
    // ignore
  }

  return undefined;
}

function getEntryTimestamp(entry?: PerformanceEntry): number {
  if (!entry) return Date.now();
  const timeOrigin = typeof performance !== 'undefined' && typeof performance.timeOrigin === 'number'
    ? performance.timeOrigin
    : Date.now() - performance.now();
  return Math.round(timeOrigin + entry.startTime);
}

function getNormalizedResourceKey(url: string): string {
  try {
    const parsed = new URL(url, window.location.href);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return url;
  }
}

function scanEmbeddedScripts(pageHint?: string): void {
  const provider = getActiveProvider();
  const modelUrlRegex = /https?:\/\/[^\s"'<>\\]+\.(?:glb|fbx)(?:[?#][^\s"'<>\\]*)?/gi;
  const candidates: string[] = [];
  const seen = new Set<string>();
  const scripts = document.querySelectorAll('script#__NUXT_DATA__, script#__NEXT_DATA__, script[type="application/json"]');

  for (const script of Array.from(scripts)) {
    const raw = script.textContent;
    if (!raw || raw.length > 2 * 1024 * 1024 || !/\.(?:glb|fbx)/i.test(raw)) continue;
    const normalized = raw
      .replace(/\\u002[fF]/g, '/')
      .replace(/\\\//g, '/')
      .replace(/\\u0026/g, '&')
      .replace(/&amp;/g, '&');
    let match: RegExpExecArray | null;
    modelUrlRegex.lastIndex = 0;
    while ((match = modelUrlRegex.exec(normalized)) !== null) {
      const candidateUrl = match[0].replace(/[,;)\]}]+$/u, '');
      if (seen.has(candidateUrl)) continue;
      if (!provider.isModelAsset(candidateUrl)) continue;
      seen.add(candidateUrl);
      candidates.push(candidateUrl);
    }
  }

  if (candidates.length === 0) return;

  // Prefer URLs matching pageHint; otherwise accept when all candidates belong
  // to the same task (e.g., Tripo /3d-model/ pages whose FBX task UUID differs
  // from the page showcase UUID).
  const hint = pageHint?.toLowerCase();
  const directMatches = hint && hint.length >= 8
    ? candidates.filter((url) => url.toLowerCase().includes(hint))
    : [];
  const selected = directMatches.length > 0
    ? directMatches
    : (() => {
        const taskKeys = candidates.map((url) => getTripoAssetTaskKey(url));
        return taskKeys.every((key): key is string => Boolean(key)) && new Set(taskKeys).size === 1
          ? candidates
          : [];
      })();

  for (const url of selected) {
    handleTripoGlbUrlDetected(url, undefined, Date.now(), 'dom');
  }
}

function scanExistingResources(pageHint = getActiveProvider().extractModelId(window.location.href)?.toLowerCase()): void {
  try {
    const entries = performance.getEntriesByType('resource');
    for (const entry of entries) {
      const resourceKey = getNormalizedResourceKey(entry.name);
      if (ignoredResourceKeys.has(resourceKey) && !(pageHint && resourceKey.toLowerCase().includes(pageHint))) {
        continue;
      }
      inspectResource(entry.name, 'performance', getEntryTimestamp(entry));
    }

    // Also scan DOM for model URLs in attributes or links
    if (!tripoModelStore.active) {
      const elements = document.querySelectorAll('[src*=".glb"], [data-src*=".glb"], [href*=".glb"], [model-src*=".glb"], [src*=".fbx"], [data-src*=".fbx"], [href*=".fbx"], [model-src*=".fbx"]');
      for (const el of Array.from(elements)) {
        const src =
          el.getAttribute('src') ||
          el.getAttribute('data-src') ||
          el.getAttribute('model-src') ||
          el.getAttribute('href');
        if (src && getActiveProvider().isModelAsset(src)) {
          try {
            const absoluteUrl = new URL(src, window.location.href).href;
            const resourceKey = getNormalizedResourceKey(absoluteUrl);
            if (ignoredResourceKeys.has(resourceKey) && !(pageHint && resourceKey.toLowerCase().includes(pageHint))) {
              continue;
            }
            inspectResource(absoluteUrl, 'dom');
          } catch {
            // ignore
          }
        }
      }
    }

    // Fallback for SSR model pages (e.g. __NUXT_DATA__ on /3d-model/<slug>-<uuid>)
    // where the model URL (often .fbx) is embedded in initial page JSON.
    if (!tripoModelStore.active || (pageHint && !tripoModelStore.active.modelKey.toLowerCase().includes(pageHint))) {
      scanEmbeddedScripts(pageHint);
    }
  } catch {
    // ignore
  }
}

function getPageState(): PageState {
  const activeModel = tripoModelStore.active;
  if (!activeModel) {
    scanExistingResources();
  }

  const current = tripoModelStore.active;
  const activeModelFormat = current ? getModelFormatFromUrl(current.url) : undefined;

  return {
    injected: true,
    hasDecodedGlb: current !== null,
    hasActiveModel: current !== null,
    activeModelUrl: current?.url,
    activeModelFormat,
    modelName: extractTripoModelName(),
    previewUrl: extractTripoThumbnailUrl(),
    pendingDownload: jobs.current?.status === 'queued',
    lastDownloadAt,
    status: current ? 'ready' : 'detecting',
    metadata: current?.metadata,
    activeModelKey: current?.modelKey,
    generation: tripoModelStore.generation,
    job: jobs.current ?? undefined,
  };
}

function notifyOverlay(type: string, detail?: unknown) {
  const currentFormat = tripoModelStore.active ? getModelFormatFromUrl(tripoModelStore.active.url).toUpperCase() : overlayConfig.fileFormat;
  window.dispatchEvent(
    new CustomEvent(`${overlayConfig.eventPrefix}:${type}`, {
      detail: {
        assetLabel: overlayConfig.assetLabel,
        fileFormat: currentFormat,
        ...(detail && typeof detail === 'object' ? detail : {}),
      },
    }),
  );
}

async function syncWithBackground() {
  const provider = getActiveProvider();
  const activeModel = tripoModelStore.active;
  const modelName = extractTripoModelName();
  const previewUrl = extractTripoThumbnailUrl();
  const format = activeModel ? getModelFormatFromUrl(activeModel.url) : 'glb';
  const detectedModel: DetectedModel | undefined = activeModel
    ? {
        id: activeModel.modelKey,
        provider: provider.id,
        name: modelName,
        pageUrl: window.location.href,
        assetUrl: activeModel.url,
        format,
        detectedAt: activeModel.detectedAt,
        status: 'ready',
        previewUrl,
        metadata: activeModel.metadata,
      }
    : undefined;

  try {
    await browser.runtime.sendMessage({
      type: 'tab-model-updated',
      payload: {
        tabId: 0,
        provider: provider.id,
        pageUrl: window.location.href,
        modelId: activeModel?.modelKey,
        model: detectedModel,
        revision: tripoModelStore.generation,
        updatedAt: Date.now(),
        status: activeModel ? 'ready' : 'detecting',
      },
    });
  } catch {
    // ignore
  }
}

function handleTripoGlbUrlDetected(url: string, previewUrl?: string, capturedAt = Date.now(), source: TripoDetectionSource = 'network') {
  const pageHint = getActiveProvider().extractModelId(window.location.href);
  const result = tripoModelStore.consider({
    url,
    detectedAt: capturedAt,
    previewUrl,
    source,
  }, pageHint);
  if (!result?.activated) return;
  const { candidate } = result;

  if (!result.changed) {
    if (previewUrl) void syncWithBackground();
    return;
  }
  jobs.cancel();

  logger.info(getActiveProvider().label, `Active ${getActiveProvider().label} model updated`, { modelKey: candidate.modelKey, url });

  notifyOverlay('model-changed', {
    generation: tripoModelStore.generation,
    modelKey: candidate.modelKey,
  });
  notifyOverlay('glb-ready', {
    generation: tripoModelStore.generation,
    modelKey: candidate.modelKey,
  });

  void syncWithBackground();
}

function inspectResource(url: string, source: TripoDetectionSource = 'performance', detectedAt = Date.now()) {
  if (getActiveProvider().isModelAsset(url)) {
    handleTripoGlbUrlDetected(url, undefined, detectedAt, source);
  } else if (/\.(?:glb|gltf|fbx|drc)(?:[?#]|$)/i.test(url)) {
    logUnmatchedAsset(url, source);
  }
}

function installResourceObserver() {
  try {
    scanExistingResources();

    resourceObserver = new PerformanceObserver((entries) => {
      for (const entry of entries.getEntries()) {
        inspectResource(entry.name, 'performance', getEntryTimestamp(entry));
      }
    });

    resourceObserver.observe({ entryTypes: ['resource'] });
  } catch (error) {
    logger.warn('Tripo', 'Failed to initialize PerformanceObserver', error);
  }
}

async function downloadActiveModel(targetFormat?: ExportFormat) {
  if (!tripoModelStore.active) {
    scanExistingResources();
  }

  const provider = getActiveProvider();
  const activeModel = tripoModelStore.active;
  if (!activeModel) {
    const errorMsg = `No ${provider.label} model is currently detected. Open or select a model first.`;
    notifyOverlay('download-error', {
      generation: tripoModelStore.generation,
      error: errorMsg,
    });
    return { ok: false, error: errorMsg };
  }

  const generation = tripoModelStore.generation;
  const job = jobs.begin(provider.id, activeModel.modelKey, generation, activeModel.url);
  if (!job) return { ok: false, error: 'A model download is already in progress.' };
  notifyOverlay('download-processing', {
    generation,
    modelKey: activeModel.modelKey,
  });

  const modelName = extractTripoModelName();
  logger.info(provider.label, `Processing ${provider.label} GLB through background worker...`, activeModel.url);
  jobs.transition(job, 'processing');

  try {
    const result = (await browser.runtime.sendMessage({
      type: 'process-model-glb',
      url: activeModel.url,
      modelName,
      provider: provider.id,
    })) as {
      ok: boolean;
      error?: string;
      bufferBase64?: string;
      chunked?: boolean;
      transferId?: string;
      chunkSize?: number;
      totalChunks?: number;
      byteLength?: number;
      filename?: string;
      format?: 'glb' | 'fbx';
    };

    if (!jobs.isCurrent(job, tripoModelStore.active?.modelKey, tripoModelStore.generation)) {
      return { ok: false, error: 'Model selection changed during download.' };
    }
    if (!result?.ok) throw new Error(result?.error ?? `Failed to process ${provider.label} model.`);

    let buffer: ArrayBuffer;
    if (result.chunked && result.transferId && result.totalChunks && result.byteLength) {
      logger.info(provider.label, `Receiving large model (${result.byteLength} bytes in ${result.totalChunks} chunks)...`);
      const fullBytes = new Uint8Array(result.byteLength);
      const chunkSize = typeof result.chunkSize === 'number' && result.chunkSize > 0
        ? result.chunkSize
        : DEFAULT_CHUNK_SIZE;
      let bytesReceived = 0;

      for (let i = 0; i < result.totalChunks; i++) {
        if (!jobs.isCurrent(job, tripoModelStore.active?.modelKey, tripoModelStore.generation)) {
          return { ok: false, error: 'Model selection changed during download.' };
        }
        const chunkRes = (await browser.runtime.sendMessage({
          type: 'get-transfer-chunk',
          transferId: result.transferId,
          chunkIndex: i,
        })) as { ok: boolean; chunkBase64?: string; error?: string };

        if (!chunkRes?.ok || !chunkRes.chunkBase64) {
          throw new Error(chunkRes?.error ?? `Failed to retrieve model chunk ${i + 1}/${result.totalChunks}`);
        }
        const chunkBuf = decodeModelBuffer(chunkRes.chunkBase64);
        const offset = i * chunkSize;
        if (offset + chunkBuf.byteLength > fullBytes.byteLength) {
          throw new Error(`Received unexpected chunk size (${chunkBuf.byteLength} bytes) for chunk ${i + 1}/${result.totalChunks}.`);
        }
        fullBytes.set(new Uint8Array(chunkBuf), offset);
        bytesReceived += chunkBuf.byteLength;
      }
      if (bytesReceived !== result.byteLength) {
        throw new Error(`Incomplete model transfer: received ${bytesReceived} of ${result.byteLength} bytes.`);
      }
      buffer = fullBytes.buffer;
    } else if (result.bufferBase64) {
      buffer = decodeModelBuffer(result.bufferBase64);
    } else {
      throw new Error(`Failed to process ${provider.label} model: no buffer data received.`);
    }

    let settings: DownloaderSettings | undefined;
    try {
      settings = (await browser.runtime.sendMessage({ type: 'get-settings' })) as DownloaderSettings;
    } catch {
      // ignore
    }

    const sourceFormat: 'glb' | 'fbx' = result.format === 'fbx' || getModelFormatFromUrl(activeModel.url) === 'fbx' ? 'fbx' : 'glb';
    let requestedFormat: ExportFormat = targetFormat ?? settings?.exportFormat ?? (sourceFormat === 'fbx' ? 'fbx' : 'glb');
    let outputIsFbx = false;

    if (sourceFormat === 'fbx') {
      if (requestedFormat === 'fbx') {
        outputIsFbx = true;
      } else {
        try {
          const { convertFbxToGlb } = await import('../../src/lib/model-converter');
          buffer = await convertFbxToGlb(buffer);
        } catch (conversionError) {
          if (requestedFormat === 'glb') {
            logger.warn(provider.label, 'FBX to GLB conversion failed, downloading original lossless FBX', conversionError);
            requestedFormat = 'fbx';
            outputIsFbx = true;
          } else {
            throw conversionError;
          }
        }
      }
    } else if (requestedFormat === 'fbx') {
      // Non-FBX source assets cannot be exported as FBX; keep GLB.
      requestedFormat = 'glb';
    }

    if (!outputIsFbx) {
      try {
        if (settings?.textureFormat && settings.textureFormat !== 'default') {
          const { formatGlbTextures } = await import('../../src/lib/texture-format');
          buffer = await formatGlbTextures(buffer, settings.textureFormat, settings.textureQuality);
        }
      } catch (error) {
        logger.warn(provider.label, 'Texture formatting failed, downloading original textures', error);
      }
    }

    if (!jobs.isCurrent(job, tripoModelStore.active?.modelKey, tripoModelStore.generation)) {
      return { ok: false, error: 'Model selection changed during download.' };
    }

    jobs.transition(job, 'validating');
    if (!outputIsFbx) {
      const validation = validateGlb(buffer);
      if (!validation.valid) throw new Error(validation.reason ?? 'Processed model is not a valid GLB.');
      if (validation.metadata) tripoModelStore.updateMetadata(job.modelKey, job.generation, validation.metadata);
    }
    jobs.transition(job, 'downloading');

    const finalFilename = outputIsFbx
      ? (result.filename ?? provider.formatFilename(modelName))
      : provider.formatFilename(modelName);
    const downloadRes = await executeDownload(buffer, {
      filename: finalFilename,
      modelName,
      provider: provider.id,
      exportFormat: requestedFormat,
      skipValidation: true,
    });

    if (!jobs.isCurrent(job, tripoModelStore.active?.modelKey, tripoModelStore.generation)) {
      return { ok: false, error: 'Model selection changed during download.' };
    }
    jobs.transition(job, 'completed');
    lastDownloadAt = Date.now();
    notifyOverlay('download-started', {
      byteLength: downloadRes.size,
      generation,
      modelKey: activeModel.modelKey,
    });

    void syncWithBackground();
    return { ok: true, byteLength: downloadRes.size };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    jobs.transition(job, 'error', message);
    logger.error(provider.label, 'Download failed', error);
    notifyOverlay('download-error', {
      generation,
      modelKey: activeModel.modelKey,
      error: message,
    });
    return { ok: false, error: message };
  }
}

function requestMainWorldReplay(): void {
  try {
    window.postMessage({ source: CONTENT_SOURCE, type: 'status-request' }, getTargetOrigin());
  } catch {
    // ignore
  }
}

function clearMainWorldDetections(): void {
  try {
    window.postMessage({ source: CONTENT_SOURCE, type: 'clear-detections' }, getTargetOrigin());
  } catch {
    // ignore
  }
}

function markCurrentResourcesAsHistorical(): void {
  try {
    for (const entry of performance.getEntriesByType('resource')) {
      if (getActiveProvider().isModelAsset(entry.name)) {
        const key = getNormalizedResourceKey(entry.name);
        ignoredResourceKeys.delete(key);
        ignoredResourceKeys.add(key);
        while (ignoredResourceKeys.size > MAX_IGNORED_RESOURCES) {
          ignoredResourceKeys.delete(ignoredResourceKeys.keys().next().value!);
        }
      }
    }
  } catch {
    // ignore
  }
}

function handleRouteChange(newUrl = window.location.href): void {
  const pageHint = getActiveProvider().extractModelId(newUrl)?.toLowerCase();
  // Tripo /3d-model/<slug>-<showcaseUuid> pages can serve an FBX/GLB whose task
  // UUID differs from the page UUID, so only reset when the page route itself
  // navigates to a different model ID.
  if (pageHint && lastPageHint && pageHint !== lastPageHint) {
    jobs.cancel();
    markCurrentResourcesAsHistorical();
    clearMainWorldDetections();
    tripoModelStore.clear();
    notifyOverlay('model-changed', { generation: tripoModelStore.generation });
  }
  if (pageHint) {
    lastPageHint = pageHint;
  }
  scanExistingResources(pageHint);
  requestMainWorldReplay();
  void syncWithBackground();
}

export default defineContentScript({
  matches: [
    'https://studio.tripo3d.ai/*',
    'https://*.tripo3d.ai/*',
    'https://tripo3d.ai/*',
    'https://*.tripo3d.com/*',
    'https://tripo3d.com/*',
    'https://*.lumalabs.ai/*',
    'https://lumalabs.ai/*',
    'https://*.hyperhuman.top/*',
    'https://hyperhuman.top/*',
    'https://*.deemos.com/*',
    'https://deemos.com/*',
    'https://*.hyper3d.ai/*',
    'https://hyper3d.ai/*',
    'https://*.sketchfab.com/*',
    'https://sketchfab.com/*',
    'https://*.poly.pizza/*',
    'https://poly.pizza/*',
    'https://*.polypizza.net/*',
    'https://polypizza.net/*',
    'https://*.polyhaven.com/*',
    'https://polyhaven.com/*',
    'https://*.polyhaven.org/*',
    'https://polyhaven.org/*',
  ],
  runAt: 'document_start',
  cssInjectionMode: 'ui',
  async main(ctx) {
    const listenerController = new AbortController();
    installResourceObserver();

    // Register runtime and window listeners before awaiting overlay UI mount so
    // popup requests and main-world detections are never dropped at startup.
    browser.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (!message || typeof message !== 'object') return;

      if (message.type === 'get-page-state') {
        sendResponse(getPageState());
        return false;
      }

      if (message.type === 'refresh-detection') {
        scanExistingResources();
        requestMainWorldReplay();
        // Wait briefly so async postMessage replay from the MAIN-world hook
        // lands before responding to the popup.
        window.setTimeout(() => {
          void syncWithBackground();
          sendResponse(getPageState());
        }, 60);
        return true;
      }

      if (message.type === 'download-last-mesh') {
        downloadActiveModel(message.exportFormat).then(
          (res) => sendResponse(res),
          (error) => sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) }),
        );
        return true;
      }
    });

    // Listen for messages from MAIN world Tripo hook
    window.addEventListener('message', (event) => {
      if (event.source !== window) return;
      const data = event.data;
      if (!isMainWorldMessage(data)) return;

      if (data.type === 'tripo-glb-url-detected') {
        const payload = data.payload as { url?: string; previewUrl?: string; capturedAt?: number; source?: TripoDetectionSource };
        if (payload?.url) {
          handleTripoGlbUrlDetected(payload.url, payload.previewUrl, payload.capturedAt, payload.source);
        }
      } else if (data.type === 'tripo-preview-detected') {
        const payload = data.payload as { previewUrl?: string };
        const activeModel = tripoModelStore.active;
        if (payload?.previewUrl && /^https?:\/\//i.test(payload.previewUrl) && activeModel) {
          tripoModelStore.consider({
            url: activeModel.url,
            detectedAt: activeModel.detectedAt,
            source: activeModel.source,
            previewUrl: payload.previewUrl,
          }, getActiveProvider().extractModelId(window.location.href));
          void syncWithBackground();
        }
      } else if (data.type === 'tripo-unmatched-asset') {
        const payload = data.payload as { url?: string; reason?: string };
        if (payload?.url) {
          logUnmatchedAsset(payload.url, payload.reason ?? 'network');
        }
      } else if (data.type === 'route-changed') {
        const payload = data.payload as { url?: string } | undefined;
        handleRouteChange(payload?.url ?? window.location.href);
      }
    }, { signal: listenerController.signal });

    requestMainWorldReplay();

    // Listen for SPA navigation
    window.addEventListener('popstate', () => {
      logger.debug('Tripo', 'SPA route changed');
      handleRouteChange(window.location.href);
    }, { signal: listenerController.signal });

    window.addEventListener('hashchange', () => {
      logger.debug('Tripo', 'SPA hash changed');
      handleRouteChange(window.location.href);
    }, { signal: listenerController.signal });

    window.addEventListener('focus', () => {
      scanExistingResources();
      requestMainWorldReplay();
    }, { signal: listenerController.signal });

    window.addEventListener(`${overlayConfig.eventPrefix}:user-choice`, (event) => {
      const choice = (event as CustomEvent).detail;
      if (choice === 'yes') void downloadActiveModel();
      if (choice === 'no') jobs.cancel('Cancelled by user.');
    }, { signal: listenerController.signal });

    const ui = await createShadowRootUi(ctx, {
      name: 'tripo-downloader-overlay',
      position: 'overlay',
      anchor: () => document.body ?? document.documentElement,
      onMount: (container) => {
        return mount(Overlay, {
          target: container,
          props: overlayConfig,
        });
      },
      onRemove: (app) => {
        if (app) unmount(app);
        listenerController.abort();
        resourceObserver?.disconnect();
        jobs.reset();
        tripoModelStore.clear();
      },
    });

    ui.mount();
  },
});
