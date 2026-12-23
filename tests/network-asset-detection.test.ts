import { describe, expect, it, vi } from 'vitest';
import { findMeshyAssetUrlsInObject } from '../src/lib/meshy-main-world-hook';
import { findGlbUrlsInObject, installTripoMainWorldHook, selectApiModelUrls } from '../src/lib/tripo-main-world-hook';
import { CONTENT_SOURCE } from '../src/lib/messages';
import { tripoProvider } from '../src/lib/providers/tripo/tripo-provider';
import { getTripoAssetTaskKey } from '../src/lib/providers/tripo/model-state';
import { isFbxBuffer } from '../src/lib/tripo-processing';
import { sanitizeFilename } from '../src/lib/filename';
import { meshyProvider } from '../src/lib/providers/meshy/meshy-provider';
import { MeshyModelStore } from '../src/lib/meshy/model-state';
import {
  getMeshyPageModelHint,
  isMeshyModelKeyCorrelatedWithPage,
} from '../src/lib/meshy/model-correlation';

describe('current provider network asset detection', () => {
  it('recognizes Meshy on the bare workspace domain and direct GLBs', () => {
    expect(meshyProvider.matchesUrl('https://meshy.ai/workspace')).toBe(true);
    expect(meshyProvider.matchesUrl('https://www.meshy.ai/workspace')).toBe(true);
    expect(meshyProvider.isBinaryAsset('https://cdn.meshy.ai/tasks/abc/model.meshy?token=1')).toBe(true);
    expect(meshyProvider.isBinaryAsset('https://cdn.meshy.ai/tasks/abc/preview.glb?token=1')).toBe(true);
  });

  it('extracts absolute and relative Meshy assets from arbitrary JSON routes', () => {
    const urls = findMeshyAssetUrlsInObject({
      result: {
        model_url: '../assets/final.glb?signature=one',
        source: 'https://cdn.meshy.ai/task/123/model.meshy?signature=two',
      },
    }, 'https://meshy.ai/api/v3/generations/123');

    expect(urls).toEqual([
      'https://meshy.ai/api/v3/assets/final.glb?signature=one',
      'https://cdn.meshy.ai/task/123/model.meshy?signature=two',
    ]);
  });

  it('activates a binary-first Meshy model when the selected asset changes', () => {
    const store = new MeshyModelStore();
    const first = store.noteBinary('https://cdn.meshy.ai/task/one', 'https://cdn.meshy.ai/task/one/model.meshy', 1);
    const second = store.noteBinary('https://cdn.meshy.ai/task/two', 'https://cdn.meshy.ai/task/two/final.glb', 2);

    expect(first.generation).toBe(1);
    expect(second.generation).toBe(2);
    expect(store.currentModelKey).toContain('/task/two');
  });

  it('accepts the active viewer asset on generic Meshy workspace routes', () => {
    const modelKey = 'https://cdn.meshy.ai/tasks/current-model-id';

    expect(getMeshyPageModelHint('https://www.meshy.ai/workspace')).toBeUndefined();
    expect(getMeshyPageModelHint('https://www.meshy.ai/workspace/library')).toBeUndefined();
    expect(getMeshyPageModelHint('https://www.meshy.ai/workspace/text-to-3d/generate')).toBeUndefined();
    expect(getMeshyPageModelHint('https://www.meshy.ai/workspace/image-to-3d/generate')).toBeUndefined();
    expect(getMeshyPageModelHint('https://www.meshy.ai/workspace/text-to-3d/history')).toBeUndefined();
    expect(getMeshyPageModelHint('https://www.meshy.ai/workspace/text-to-3d/create')).toBeUndefined();
    expect(isMeshyModelKeyCorrelatedWithPage(modelKey, 'https://www.meshy.ai/workspace')).toBe(true);
    expect(isMeshyModelKeyCorrelatedWithPage(modelKey, 'https://www.meshy.ai/workspace/library')).toBe(true);
    expect(isMeshyModelKeyCorrelatedWithPage(modelKey, 'https://www.meshy.ai/workspace/text-to-3d/generate')).toBe(true);
    expect(isMeshyModelKeyCorrelatedWithPage(modelKey, 'https://www.meshy.ai/workspace/image-to-3d/generate')).toBe(true);
    expect(meshyProvider.extractModelId('https://www.meshy.ai/workspace/text-to-3d/generate')).toBeUndefined();
  });

  it('still rejects a stale asset when the Meshy route names another model', () => {
    const selectedId = 'selected-model-123456';
    const pageUrl = `https://www.meshy.ai/workspace/text-to-3d/${selectedId}`;

    expect(getMeshyPageModelHint(pageUrl)).toBe(selectedId);
    expect(isMeshyModelKeyCorrelatedWithPage(
      `https://cdn.meshy.ai/tasks/${selectedId}`,
      pageUrl,
    )).toBe(true);
    expect(isMeshyModelKeyCorrelatedWithPage(
      'https://cdn.meshy.ai/tasks/stale-model-123456',
      pageUrl,
    )).toBe(false);
  });

  it('accepts linked task assets on Meshy community /posts/<slug>-<postUuid> pages', () => {
    const postUrl = 'https://www.meshy.ai/posts/la-porche-911-01a1b5cb-b035-7535-a9ed-91e225b77fe3';
    const taskModelKey = 'https://assets.meshy.ai/7042e057-ab8c-4c46-9b4f-439c181e79a0/tasks/14dbcc4a-539e-420c-aac9-a35468f5cb66/output';

    expect(getMeshyPageModelHint(postUrl)).toBeUndefined();
    expect(isMeshyModelKeyCorrelatedWithPage(taskModelKey, postUrl)).toBe(true);
  });

  it('extracts relative and protocol-relative Tripo GLBs from JSON', () => {
    const urls = findGlbUrlsInObject({
      outputs: [
        { model: '/assets/task/final_meshopt.glb?token=one' },
        { model: '//tripo-data-public.rg1.data.tripo3d.com/tasks/2/model.glb?token=two' },
      ],
    }, 'https://studio.tripo3d.ai/api/v2/tasks/1');

    expect(urls).toEqual([
      'https://studio.tripo3d.ai/assets/task/final_meshopt.glb?token=one',
      'https://tripo-data-public.rg1.data.tripo3d.com/tasks/2/model.glb?token=two',
    ]);
  });

  it('ignores generic Tripo Studio route segments while extracting real model IDs', () => {
    expect(tripoProvider.extractModelId('https://studio.tripo3d.ai/workspace/generate')).toBeUndefined();
    expect(tripoProvider.extractModelId('https://studio.tripo3d.ai/workspace')).toBeUndefined();
    expect(tripoProvider.extractModelId('https://studio.tripo3d.ai/workspace/3d-model')).toBeUndefined();
    expect(tripoProvider.extractModelId('https://studio.tripo3d.ai/workspace/multi-view-to-3d')).toBeUndefined();
    expect(tripoProvider.extractModelId('https://studio.tripo3d.ai/workspace/generate/550e8400-e29b-41d4-a716-446655440000')).toBe('550e8400-e29b-41d4-a716-446655440000');
    expect(tripoProvider.extractModelId('https://studio.tripo3d.ai/3d-model/a-joyful-elderly-man-wearing-a-black-top-hat-a-long-dark-brown-overco-005dd848-3b13-4a1b-8c2d-0123456789ab')).toBe('005dd848-3b13-4a1b-8c2d-0123456789ab');
    expect(tripoProvider.extractModelId('https://studio.tripo3d.ai/3d-model/a-model-of-a-hat-005dd848-3b13-4a1b-8c2d-0123456789ab')).toBe('005dd848-3b13-4a1b-8c2d-0123456789ab');
    expect(tripoProvider.extractModelId('https://studio.tripo3d.ai/workspace?task_id=550e8400-e29b-41d4-a716-446655440000')).toBe('550e8400-e29b-41d4-a716-446655440000');
    expect(tripoProvider.extractModelId('https://tripo-data.rg1.data.tripo3d.com/tripo-studio/2026/tripo_pbr_model_550e8400-e29b-41d4-a716-446655440000_meshopt.glb')).toBe('550e8400-e29b-41d4-a716-446655440000');
  });

  it('rejects Tripo static UI, logo, and loading-spinner GLBs while keeping real model URLs', () => {
    expect(tripoProvider.isModelAsset('https://tripo-webapp-assets.tripo3d.ai/tripo-studio/logo.glb')).toBe(false);
    expect(tripoProvider.isModelAsset('https://tripo-webapp-assets.tripo3d.ai/models/005dd848-3b13-4a1b-8c2d-0123456789ab.glb')).toBe(false);
    expect(tripoProvider.isModelAsset('https://static.tripo3d.ai/assets/model.glb')).toBe(false);
    expect(tripoProvider.isModelAsset('https://studio.tripo3d.ai/_nuxt/logo.Ab12Cd34.glb')).toBe(false);
    expect(tripoProvider.isModelAsset('https://studio.tripo3d.ai/tripo-logo.glb')).toBe(false);
    expect(tripoProvider.isModelAsset('https://studio.tripo3d.ai/loading_v2.glb')).toBe(false);
    expect(tripoProvider.isModelAsset('https://studio.tripo3d.ai/tripo.glb')).toBe(false);
    expect(tripoProvider.isModelAsset('https://tripo-data-public.rg1.data.tripo3d.com/tripo-studio/2026/005dd848-3b13-4a1b-8c2d-0123456789ab/tripo_pbr_model_005dd848-3b13-4a1b-8c2d-0123456789ab_meshopt.glb?token=abc')).toBe(true);
    expect(tripoProvider.isModelAsset('https://tripo-data.rg1.data.tripo3d.com/tripo-studio/2026/my-logo-005dd848-3b13-4a1b-8c2d-0123456789ab/tripo_pbr_model_005dd848-3b13-4a1b-8c2d-0123456789ab_meshopt.glb')).toBe(true);
    expect(tripoProvider.isModelAsset('https://studio.tripo3d.ai/assets/task/final_meshopt.glb?token=one')).toBe(true);
    expect(tripoProvider.isModelAsset('https://tripo-webapp-assets.tripo3d.ai/studio-prod/_nuxt/loading-model-preset-hd.ChYwUV-M.glb')).toBe(false);
    expect(tripoProvider.isModelAsset('https://tripo-webapp-assets.tripo3d.ai/studio-prod/_nuxt/loading-model-preset-lp.Ddho0rKB.glb')).toBe(false);
    expect(tripoProvider.isModelAsset('https://tripo-data.rg1.data.tripo3d.com/tripo-studio/20261124/bcb9ac13-d177-45f2-b015-10bfe204c77d/tripo_texture_bcb9ac13-d177-45f2-b015-10bfe204c77d.fbx?Key-Pair-Id=abc')).toBe(true);
  });

  it('extracts and validates Tripo FBX assets from JSON and binary headers', () => {
    const fbxUrl = 'https://tripo-data.rg1.data.tripo3d.com/tripo-studio/20261124/bcb9ac13-d177-45f2-b015-10bfe204c77d/tripo_texture_bcb9ac13-d177-45f2-b015-10bfe204c77d.fbx?Key-Pair-Id=abc';
    expect(findGlbUrlsInObject({ modelUrl: fbxUrl }, 'https://studio.tripo3d.ai/3d-model/test')).toEqual([fbxUrl]);
    expect(getTripoAssetTaskKey(fbxUrl)).toBe('bcb9ac13-d177-45f2-b015-10bfe204c77d');
    expect(sanitizeFilename('Elderly Man.fbx', 'tripo', 'fbx')).toBe('Elderly-Man_tripo.fbx');

    const binaryFbx = new TextEncoder().encode('Kaydara FBX Binary  \0\x1a\0').buffer;
    const asciiFbx = new TextEncoder().encode('; FBX 7.4.0 project file\n').buffer;
    const htmlPage = new TextEncoder().encode('<!DOCTYPE html><html></html>').buffer;
    expect(isFbxBuffer(binaryFbx)).toBe(true);
    expect(isFbxBuffer(asciiFbx)).toBe(true);
    expect(isFbxBuffer(htmlPage)).toBe(false);
  });

  it('keeps single-task multi-variant Tripo API responses and skips multi-task lists', () => {
    const sameTask = [
      'https://tripo-data.rg1.data.tripo3d.com/tripo-studio/2026/task-1/tripo_base_model_1.glb?auth_key=a',
      'https://tripo-data.rg1.data.tripo3d.com/tripo-studio/2026/task-1/tripo_pbr_model_1_meshopt.glb?auth_key=b',
    ];
    expect(selectApiModelUrls(sameTask, undefined)).toEqual(sameTask);

    const galleryList = [
      'https://tripo-data.rg1.data.tripo3d.com/tripo-studio/2026/task-1/tripo_pbr_model_1.glb',
      'https://tripo-data.rg1.data.tripo3d.com/tripo-studio/2026/task-2/tripo_pbr_model_2.glb',
    ];
    expect(selectApiModelUrls(galleryList, undefined)).toEqual([]);
    expect(selectApiModelUrls(galleryList, 'task-2')).toEqual([galleryList[1]]);

    const sameDayFolderGallery = [
      'https://tripo-data.rg1.data.tripo3d.com/tripo-studio/2026-12-23/tripo_pbr_model_aaa.glb',
      'https://tripo-data.rg1.data.tripo3d.com/tripo-studio/2026-12-23/tripo_pbr_model_bbb.glb',
    ];
    expect(selectApiModelUrls(sameDayFolderGallery, undefined)).toEqual([]);

    const genericDifferentDirs = [
      'https://tripo-data.rg1.data.tripo3d.com/tripo-studio/2026/task-aaa/model.glb',
      'https://tripo-data.rg1.data.tripo3d.com/tripo-studio/2026/task-bbb/model.glb',
    ];
    expect(selectApiModelUrls(genericDifferentDirs, undefined)).toEqual([]);
  });

  it('resolves relative Tripo fetch URLs, captures redirected responses, and replays detections on status-request', async () => {
    class XhrMock extends EventTarget {
      responseURL = '';
      responseType = '';
      response: unknown = null;
      responseText = '';
      getResponseHeader() { return null; }
      open() {}
    }
    const messages: Array<{ type: string; payload?: Record<string, unknown> }> = [];
    const listeners = new Map<string, Function[]>();
    const win = {
      location: { href: 'https://studio.tripo3d.ai/workspace/generate', origin: 'https://studio.tripo3d.ai' },
      fetch: async (input: RequestInfo | URL) => {
        const res = new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
        Object.defineProperty(res, 'url', {
          value: String(input).includes('redirect')
            ? 'https://tripo-data.rg1.data.tripo3d.com/tripo-studio/task-r/tripo_pbr_model_r_meshopt.glb'
            : 'https://studio.tripo3d.ai/assets/relative_meshopt.glb',
        });
        return res;
      },
      postMessage: (message: { type: string; payload?: Record<string, unknown> }) => messages.push(message),
      addEventListener: (type: string, listener: Function) => listeners.set(type, [...(listeners.get(type) ?? []), listener]),
    };

    try {
      vi.stubGlobal('window', win);
      vi.stubGlobal('history', { pushState() {}, replaceState() {} });
      vi.stubGlobal('XMLHttpRequest', XhrMock);
      installTripoMainWorldHook();

      await win.fetch('/assets/relative_meshopt.glb');
      await win.fetch('/api/redirect-model');
      await Promise.resolve();

      expect(messages.some((m) => m.type === 'tripo-glb-url-detected' && m.payload?.url === 'https://studio.tripo3d.ai/assets/relative_meshopt.glb')).toBe(true);
      expect(messages.some((m) => m.type === 'tripo-glb-url-detected' && String(m.payload?.url).includes('tripo_pbr_model_r_meshopt.glb'))).toBe(true);

      messages.length = 0;
      for (const listener of listeners.get('message') ?? []) {
        listener({ source: win, data: { source: CONTENT_SOURCE, type: 'status-request' } });
      }
      expect(messages.filter((m) => m.type === 'tripo-glb-url-detected')).toHaveLength(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
