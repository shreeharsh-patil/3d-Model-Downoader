import { browser, createShadowRootUi, defineContentScript } from '#imports';
import { mount, unmount } from 'svelte';
import Overlay from './Overlay.svelte';
import { executeDownload } from '../../src/lib/download-service';
import { DownloadJobController } from '../../src/lib/download-job';
import { validateGlb } from '../../src/lib/glb-validator';
import { logger } from '../../src/lib/logger';
import { normalizeQuantizedPositionsInGlb } from '../../src/lib/meshy/gltf-normalizer';
import { getMeshyPageModelHint, isMeshyModelKeyCorrelatedWithPage } from '../../src/lib/meshy/model-correlation';
import { getModelKey, meshyModelStore } from '../../src/lib/meshy/model-state';
import { extractMeshyModelName, extractMeshyThumbnailUrl } from '../../src/lib/meshy/page-context';
import { embedTextureInGlb, fetchTexturePng, glbHasEmbeddedTextures } from '../../src/lib/meshy/texture-embedder';
import { BRIDGE_SOURCE, CONTENT_SOURCE, isMainWorldMessage } from '../../src/lib/messages';
import { meshyProvider } from '../../src/lib/providers/meshy/meshy-provider';
import type { CapturedModelAsset, DetectedModel, DownloadJob, DownloaderSettings, ExportFormat, ModelMetadata, PageState } from '../../src/lib/types';

let injected = false;
let lastDownloadAt: number | undefined;
let activeAbortController: AbortController | null = null;
const jobs = new DownloadJobController();
let queuedFormat: ExportFormat | undefined;
let queuedTimeoutId: number | undefined;
const requestedMeshForJob = new Set<string>();

function getTargetOrigin(): string {
  return window.location.origin && window.location.origin !== 'null'
    ? window.location.origin
    : '*';
}

function clearQueuedTimeout(): void {
  if (queuedTimeoutId !== undefined) {
    window.clearTimeout(queuedTimeoutId);
    queuedTimeoutId = undefined;
  }
}

function scheduleQueuedTimeout(job: DownloadJob): void {
  clearQueuedTimeout();
  queuedTimeoutId = window.setTimeout(() => {
    queuedTimeoutId = undefined;
    if (job.status !== 'queued' || !jobs.isCurrent(job)) return;
    const error = 'The model was detected, but its decoded GLB is unavailable. Open the model in Meshy’s viewer and use its Export/Download action, then retry. If the extension was just reloaded, refresh this page first.';
    jobs.transition(job, 'error', error);
    requestedMeshForJob.delete(job.id);
    notifyOverlay('download-error', { error, generation: job.generation, modelKey: job.modelKey });
  }, 30000);
}

const overlayConfig = {
  eventPrefix: 'model-downloader',
  assetLabel: 'model',
  fileFormat: 'GLB',
};

function isCorrelatedWithPage(modelKey: string, url = window.location.href): boolean {
  return isMeshyModelKeyCorrelatedWithPage(modelKey, url);
}

function notifyOverlay(type: string, detail?: unknown) {
  window.dispatchEvent(
    new CustomEvent(`${overlayConfig.eventPrefix}:${type}`, {
      detail: {
        assetLabel: overlayConfig.assetLabel,
        fileFormat: overlayConfig.fileFormat,
        ...(detail && typeof detail === 'object' ? detail : {}),
      },
    }),
  );
}

function getPageState(): PageState {
  const current = meshyModelStore.current;
  return {
    injected,
    hasDecodedGlb: current !== null,
    hasActiveModel: meshyModelStore.candidate !== null,
    modelName: extractMeshyModelName(),
    previewUrl: extractMeshyThumbnailUrl(),
    pendingDownload: jobs.current?.status === 'queued',
    lastGlbSize: current?.byteLength,
    lastDownloadAt,
    status: current ? 'ready' : 'detecting',
    metadata: current?.metadata,
    activeModelKey: meshyModelStore.currentModelKey,
    generation: meshyModelStore.currentGeneration,
    job: jobs.current ?? undefined,
  };
}

async function syncWithBackground() {
  const current = meshyModelStore.current;
  const candidate = meshyModelStore.candidate;
  const modelName = extractMeshyModelName();
  const previewUrl = extractMeshyThumbnailUrl();

  const detectedModel: DetectedModel | undefined = (current || candidate)
    ? {
        id: current?.modelKey ?? candidate?.modelKey ?? window.location.href,
        provider: 'meshy',
        name: modelName,
        pageUrl: window.location.href,
        format: 'glb',
        detectedAt: current?.capturedAt ?? candidate?.detectedAt ?? Date.now(),
        size: current?.byteLength,
        status: current ? 'ready' : 'detecting',
        previewUrl,
        metadata: current?.metadata,
      }
    : undefined;

  try {
    await browser.runtime.sendMessage({
      type: 'tab-model-updated',
      payload: {
        tabId: 0,
        provider: 'meshy',
        pageUrl: window.location.href,
        modelId: current?.modelKey ?? candidate?.modelKey,
        model: detectedModel,
        revision: meshyModelStore.currentGeneration,
        updatedAt: Date.now(),
        status: current ? 'ready' : (candidate ? 'detecting' : 'ready'),
      },
    });
  } catch {
    // ignore
  }
}

async function downloadModelWithTextureFallback(
  asset: CapturedModelAsset,
  job: DownloadJob,
  targetFormat?: ExportFormat,
) {
  // Cancel previous download/processing if still active
  if (activeAbortController) {
    activeAbortController.abort();
  }
  const abortController = new AbortController();
  activeAbortController = abortController;

  notifyOverlay('download-processing', {
    generation: job.generation,
    modelKey: job.modelKey,
  });
  jobs.transition(job, 'processing');

  let downloadBufferValue = asset.buffer;

  if (glbHasEmbeddedTextures(asset.buffer)) {
    logger.debug('Meshy', 'GLB already contains embedded textures');
  } else {
    const textureUrls = meshyModelStore.getTextureUrls(job.modelKey);
    // The legacy single-texture fallback is only unambiguous for one material.
    if (textureUrls.length === 1 && (asset.metadata?.materialCount ?? 0) <= 1) {
      try {
        const texturePng = await fetchTexturePng(textureUrls[0]);
        if (abortController.signal.aborted || !jobs.isCurrent(job)) return;

        const embedded = embedTextureInGlb(asset.buffer, texturePng);
        if (embedded) {
          downloadBufferValue = embedded;
          logger.info('Meshy', 'Texture successfully embedded into GLB');
        }
      } catch (error) {
        logger.warn('Meshy', 'Texture embedding skipped due to error', error);
      }
    } else if (textureUrls.length > 0) {
      logger.warn('Meshy', 'External textures were preserved separately because material association is ambiguous.');
    }
  }

  if (abortController.signal.aborted || !jobs.isCurrent(job)) return;

  // Fetch settings once for both texture format and export format.
  let settings: DownloaderSettings | undefined;
  try {
    settings = (await browser.runtime.sendMessage({ type: 'get-settings' })) as DownloaderSettings;
  } catch {
    settings = undefined;
  }

  // Optional texture format transcoding if configured
  try {
    if (settings?.textureFormat && settings.textureFormat !== 'default') {
      const { formatGlbTextures } = await import('../../src/lib/texture-format');
      if (!abortController.signal.aborted) {
        downloadBufferValue = await formatGlbTextures(downloadBufferValue, settings.textureFormat, settings.textureQuality);
      }
    }
  } catch (error) {
    logger.warn('Meshy', 'Texture formatting failed, downloading original textures', error);
  }

  if (abortController.signal.aborted || !jobs.isCurrent(job)) return;

  const requestedFormat = targetFormat ?? settings?.exportFormat ?? 'glb';

  const modelName = extractMeshyModelName();
  const filename = meshyProvider.formatFilename(modelName);

  try {
    jobs.transition(job, 'validating');
    if (!jobs.isCurrent(job)) return;
    jobs.transition(job, 'downloading');
    const res = await executeDownload(downloadBufferValue, {
      filename,
      modelName,
      provider: 'meshy',
      exportFormat: requestedFormat,
      skipValidation: false,
    });

    lastDownloadAt = Date.now();
    jobs.transition(job, 'completed');
    notifyOverlay('download-started', {
      byteLength: res.size,
      generation: job.generation,
      modelKey: job.modelKey,
    });
    return res;
  } catch (error) {
    jobs.transition(job, 'error', error instanceof Error ? error.message : String(error));
    logger.error('Meshy', 'Download failed', error);
    notifyOverlay('download-error', {
      error: error instanceof Error ? error.message : String(error),
      generation: job.generation,
      modelKey: job.modelKey,
    });
    throw error;
  } finally {
    if (activeAbortController === abortController) {
      activeAbortController = null;
    }
  }
}

async function startModelDownload(targetFormat?: ExportFormat): Promise<{ ok: boolean; queued?: boolean; byteLength?: number; error?: string }> {
  let current = meshyModelStore.current;
  let candidate = meshyModelStore.candidate;

  if (!candidate && !current) {
    scanExistingResources();
    current = meshyModelStore.current;
    candidate = meshyModelStore.candidate;
  }

  if (!candidate && current) {
    candidate = {
      provider: 'meshy',
      modelKey: current.modelKey,
      generation: current.generation,
      detectedAt: current.capturedAt,
      binaryUrl: current.sourceUrl,
    };
  }
  if (!candidate && !current) {
    notifyOverlay('download-error', { error: 'No active Meshy model is detected yet. Please ensure a 3D model is loaded in the viewer.' });
    return { ok: false, error: 'No active Meshy model is detected yet.' };
  }
  const modelKey = candidate?.modelKey ?? current?.modelKey!;
  const generation = candidate?.generation ?? current?.generation ?? 0;
  const binaryUrl = candidate?.binaryUrl ?? current?.sourceUrl;

  const job = jobs.begin('meshy', modelKey, generation, binaryUrl);
  if (!job) return { ok: false, error: 'A model download is already in progress.' };
  queuedFormat = targetFormat;

  if (current?.buffer) {
    // If current model only has animations and 0 meshes, queue and request the full mesh to merge
    if ((current.metadata?.meshCount ?? 0) === 0 && (current.metadata?.animationCount ?? 0) > 0) {
      notifyOverlay('download-pending', {
        generation: job.generation,
        modelKey: job.modelKey,
      });
      requestedMeshForJob.add(job.id);
      scheduleQueuedTimeout(job);
      window.postMessage({ source: CONTENT_SOURCE, type: 'request-model-buffer', modelKey: job.modelKey }, getTargetOrigin());
      return { ok: true, queued: true };
    }

    try {
      const res = await downloadModelWithTextureFallback(current, job, targetFormat);
      if (!res) {
        return { ok: false, error: 'Download was cancelled or model changed.' };
      }
      return { ok: true, byteLength: res.size };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  notifyOverlay('download-pending', {
    generation: job.generation,
    modelKey: job.modelKey,
  });
  scheduleQueuedTimeout(job);
  window.postMessage({ source: CONTENT_SOURCE, type: 'request-model-buffer', modelKey: job.modelKey }, getTargetOrigin());
  return { ok: true, queued: true };
}

function handleGlbReady(buffer: ArrayBuffer, modelKey: string, sourceUrl?: string, capturedAt = Date.now()) {
  const job = jobs.current;
  const isQueued = job?.status === 'queued';

  const validation = validateGlb(buffer);
  if (!validation.valid) {
    logger.warn('Meshy', 'Ignored invalid GLB from worker', validation.reason);
    if (isQueued && jobs.isCurrent(job)) {
      clearQueuedTimeout();
      requestedMeshForJob.delete(job.id);
      const error = validation.reason || 'The decoded model is not a valid GLB.';
      jobs.transition(job, 'error', error);
      notifyOverlay('download-error', { error, generation: job.generation, modelKey });
    }
    return;
  }

  const isAnimated = (validation.metadata?.animationCount ?? 0) > 0 || (validation.metadata?.skinCount ?? 0) > 0;
  if (!isQueued && !isAnimated && !isCorrelatedWithPage(modelKey)) {
    logger.debug('Meshy', 'Ignored decoded GLB that is not correlated with the selected route.', { modelKey });
    return;
  }

  let normalizedBuffer = buffer;
  try {
    normalizedBuffer = normalizeQuantizedPositionsInGlb(buffer);
  } catch (error) {
    logger.warn('Meshy', 'Normalization failed; preserving the validated original GLB.', error);
  }
  const normalizedValidation = validateGlb(normalizedBuffer);
  if (!normalizedValidation.valid) {
    logger.warn('Meshy', 'Normalization produced invalid output; preserving the validated original.', normalizedValidation.reason);
  }
  const acceptedBuffer = normalizedValidation.valid ? normalizedBuffer : buffer;
  const metadata = normalizedValidation.valid ? normalizedValidation.metadata : validation.metadata;
  const cached = meshyModelStore.acceptDecodedGlb(acceptedBuffer, modelKey, sourceUrl, capturedAt, metadata);
  logger.info('Meshy', `GLB ready for model ${modelKey} (${cached.byteLength} bytes)`);

  notifyOverlay('glb-ready', {
    byteLength: cached.byteLength,
    generation: cached.generation,
    modelKey,
  });

  void syncWithBackground();

  if (job?.status === 'queued' && jobs.isCurrent(job, cached.modelKey, cached.generation)) {
    // If this is an animation-only clip and character mesh is not yet merged, request the mesh once and wait
    if ((cached.metadata?.meshCount ?? 0) === 0 && (cached.metadata?.animationCount ?? 0) > 0) {
      if (!requestedMeshForJob.has(job.id)) {
        requestedMeshForJob.add(job.id);
        logger.info('Meshy', 'Captured animation clip; waiting for character mesh before completing download.');
        scheduleQueuedTimeout(job);
        window.postMessage({ source: CONTENT_SOURCE, type: 'request-model-buffer', modelKey }, getTargetOrigin());
      }
      return;
    }
    clearQueuedTimeout();
    requestedMeshForJob.delete(job.id);
    void downloadModelWithTextureFallback(cached, job, queuedFormat).catch(() => {});
  }
}

function handleModelJsonDetected(url: string | undefined, explicitModelKey?: string, capturedAt = Date.now()) {
  const modelKey = explicitModelKey ?? getModelKey(url);
  if (!modelKey || !isCorrelatedWithPage(modelKey)) return;
  const { isNew, candidate } = meshyModelStore.activateCandidate({ provider: 'meshy', modelKey, jsonUrl: url, detectedAt: capturedAt });
  const generation = candidate.generation;

  logger.debug('Meshy', 'model.json detected', { url, modelKey, isNew });

  if (isNew) {
    clearQueuedTimeout();
    requestedMeshForJob.clear();
    jobs.cancel();
    activeAbortController?.abort();
    notifyOverlay('model-changed', {
      generation,
      modelKey,
    });
  }

  const cached = meshyModelStore.current;
  if (cached) {
    notifyOverlay('glb-ready', {
      byteLength: cached.byteLength,
      generation,
      modelKey,
      cached: true,
    });
    void syncWithBackground();

  }
}

function handleModelBinaryDetected(url: string | undefined, explicitModelKey?: string, capturedAt = Date.now()) {
  const modelKey = explicitModelKey ?? getModelKey(url);
  if (!modelKey || !isCorrelatedWithPage(modelKey)) return;

  logger.debug('Meshy', 'model.meshy binary URL detected', { modelKey, url });

  const isNew = meshyModelStore.currentModelKey !== modelKey;
  if (isNew) {
    clearQueuedTimeout();
    requestedMeshForJob.clear();
    jobs.cancel();
    activeAbortController?.abort();
  }
  const candidate = meshyModelStore.noteBinary(modelKey, url ?? modelKey, capturedAt);
  if (isNew) {
    notifyOverlay('model-changed', {
      generation: candidate.generation,
      modelKey,
    });
  }
  void syncWithBackground();
}

function handleTextureDetected(url?: string, explicitModelKey?: string) {
  if (!url) return;
  const modelKey = explicitModelKey ?? getModelKey(url);
  if (!modelKey || modelKey !== meshyModelStore.currentModelKey) return;
  meshyModelStore.addTextureUrl(modelKey, url);
  logger.debug('Meshy', 'texture URL detected', url);
}

let resourceObserver: PerformanceObserver | undefined;

function inspectResourceUrl(url: string) {
  if (!url) return;
  try {
    const parsed = new URL(url, window.location.href);
    const pathname = parsed.pathname;

    if (/(^|\/)(model|mesh)\.json($|\?)/i.test(pathname)) {
      handleModelJsonDetected(url);
    } else if (meshyProvider.isBinaryAsset(url)) {
      handleModelBinaryDetected(url);
    } else if (/^texture_[^/]*\.png/i.test(pathname.split('/').pop() ?? '')) {
      handleTextureDetected(url);
    }
  } catch {
    // ignore
  }
}

function scanExistingResources(): void {
  try {
    if (typeof performance !== 'undefined' && typeof performance.getEntriesByType === 'function') {
      const entries = performance.getEntriesByType('resource');
      for (const entry of entries) {
        inspectResourceUrl(entry.name);
      }
    }

    const routeHint = getMeshyPageModelHint(window.location.href);
    if (routeHint) {
      const currentKey = meshyModelStore.currentModelKey;
      if (!currentKey || !isCorrelatedWithPage(currentKey)) {
        const pageClean = window.location.href.split('?')[0].split('#')[0];
        const modelKey = pageClean.toLowerCase().includes(routeHint) ? pageClean : `https://www.meshy.ai/workspace/text-to-3d/${routeHint}`;
        meshyModelStore.activateCandidate({
          provider: 'meshy',
          modelKey,
          detectedAt: Date.now(),
        });
      }
    }

    window.postMessage({ source: CONTENT_SOURCE, type: 'status-request' }, getTargetOrigin());
  } catch {
    // ignore
  }
}

function installResourceObserver() {
  try {
    scanExistingResources();

    if (typeof PerformanceObserver !== 'undefined') {
      resourceObserver = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          inspectResourceUrl(entry.name);
        }
      });
      resourceObserver.observe({ entryTypes: ['resource'] });
    }
  } catch (error) {
    logger.warn('Meshy', 'Failed to initialize PerformanceObserver', error);
  }
}

let lastPostId: string | undefined;
let lastModelId: string | undefined;

function getMeshyPostId(url = window.location.href): string | undefined {
  try {
    const parsed = new URL(url, window.location.href);
    if (!/^\/posts\//i.test(parsed.pathname)) return undefined;
    return parsed.pathname.match(/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})/i)?.[1]?.toLowerCase();
  } catch {
    return undefined;
  }
}

function handleRouteChange(url?: string) {
  const nextUrl = url || window.location.href;
  logger.debug('Meshy', 'SPA Route changed', nextUrl);
  // Only an explicit, different model/post id proves that the captured asset is
  // stale. Meshy also updates generic workspace routes while a model is open.
  const newModelId = getMeshyPageModelHint(nextUrl);
  const newPostId = getMeshyPostId(nextUrl);
  const currentKey = meshyModelStore.currentModelKey;

  const modelIdChanged = Boolean(
    currentKey &&
    newModelId &&
    (lastModelId ? newModelId !== lastModelId : !currentKey.toLowerCase().includes(newModelId)),
  );
  const postIdChanged = Boolean(lastPostId && newPostId && lastPostId !== newPostId);
  const switchedModelAndPost = Boolean(currentKey && ((lastModelId && newPostId) || (lastPostId && newModelId)));
  if (modelIdChanged || postIdChanged || switchedModelAndPost) {
    meshyModelStore.resetCurrentModel();
    clearQueuedTimeout();
    requestedMeshForJob.clear();
    jobs.cancel();
    activeAbortController?.abort();
    notifyOverlay('model-changed', {
      generation: meshyModelStore.currentGeneration,
    });
  }
  lastPostId = newPostId;
  lastModelId = newModelId;

  scanExistingResources();
  void syncWithBackground();
}

async function handleUserChoice(choice: 'yes' | 'no' | 'never') {
  switch (choice) {
    case 'yes':
      startModelDownload();
      break;
    case 'no':
      jobs.cancel('Cancelled by user.');
      break;
    case 'never':
      jobs.cancel('Cancelled by user.');
      await browser.runtime.sendMessage({ type: 'set-never-show-again', value: true });
      notifyOverlay('preference-saved');
      break;
  }
}

export default defineContentScript({
  matches: ['https://meshy.ai/*', 'https://*.meshy.ai/*'],
  runAt: 'document_start',
  cssInjectionMode: 'ui',
  async main(ctx) {
    // Handle messages from popup / background
    const listenerController = new AbortController();
    lastPostId = getMeshyPostId(window.location.href);
    lastModelId = getMeshyPageModelHint(window.location.href);
    browser.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (!message || typeof message !== 'object') return;

      if (message.type === 'get-page-state' || message.type === 'refresh-detection') {
        scanExistingResources();
        void syncWithBackground();
        sendResponse(getPageState());
        return false;
      }

      if (message.type === 'download-last-mesh') {
        startModelDownload(message.exportFormat).then(
          (res) => sendResponse(res),
          (error) => sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) }),
        );
        return true;
      }
    });

    // Listen for messages from MAIN world hook
    window.addEventListener('message', (event) => {
      if (event.source !== window) return;
      const data = event.data;
      if (!isMainWorldMessage(data)) return;

      switch (data.type) {
        case 'model-buffer-error': {
          const payload = data.payload as { modelKey?: string; error?: string } | undefined;
          const job = jobs.current;
          if (job?.status === 'queued' && payload?.modelKey === job.modelKey && jobs.isCurrent(job, meshyModelStore.currentModelKey, meshyModelStore.currentGeneration)) {
            const error = payload.error || 'Unable to retrieve the model.';
            clearQueuedTimeout();
            requestedMeshForJob.delete(job.id);
            jobs.transition(job, 'error', error);
            notifyOverlay('download-error', { error, generation: job.generation, modelKey: job.modelKey });
          }
          break;
        }
        case 'installed':
          injected = true;
          notifyOverlay('injected');
          break;
        case 'route-changed':
          handleRouteChange((data.payload as { url?: string })?.url);
          break;
        case 'model-binary-detected':
          { const p = data.payload as { url?: string; modelKey?: string; capturedAt?: number }; handleModelBinaryDetected(p?.url, p?.modelKey, p?.capturedAt); }
          break;
        case 'model-json-detected':
          { const p = data.payload as { url?: string; modelKey?: string; capturedAt?: number }; handleModelJsonDetected(p?.url, p?.modelKey, p?.capturedAt); }
          break;
        case 'texture-detected':
          { const p = data.payload as { url?: string; modelKey?: string }; handleTextureDetected(p?.url, p?.modelKey); }
          break;
        case 'glb-ready': {
          const payload = data.payload as { data?: ArrayBuffer; byteLength?: number; url?: string; modelKey?: string; capturedAt?: number };
          if (payload?.data instanceof ArrayBuffer && payload.modelKey) {
            handleGlbReady(payload.data, payload.modelKey, payload.url, payload.capturedAt);
          }
          break;
        }
      }
    }, { signal: listenerController.signal });

    // Request status from main world hook
    window.postMessage({ source: CONTENT_SOURCE, type: 'status-request' }, getTargetOrigin());

    // Mount Shadow DOM Overlay UI
    const ui = await createShadowRootUi(ctx, {
      name: 'meshy-downloader-overlay',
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
        activeAbortController?.abort();
        clearQueuedTimeout();
        requestedMeshForJob.clear();
        jobs.reset();
        meshyModelStore.dispose();
      },
    });

    ui.mount();
    installResourceObserver();

    window.addEventListener(`${overlayConfig.eventPrefix}:user-choice`, (event) => {
      const choice = (event as CustomEvent).detail;
      void handleUserChoice(choice);
    }, { signal: listenerController.signal });
  },
});
