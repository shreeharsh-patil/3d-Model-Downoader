import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { strToU8, zipSync } from 'fflate';
import { validateGlb } from '../src/lib/glb-validator';
import { buildGlbFromDocument, parseGlbDocument } from '../src/lib/meshy/animation-merger';
import { MeshyModelStore } from '../src/lib/meshy/model-state';
import { getTripoAssetTaskKey, TripoModelStore } from '../src/lib/providers/tripo/model-state';
import { convertModel } from '../src/lib/model-converter';
import { addDownloadToHistory, DEFAULT_SETTINGS, getSettings, resetState, updateSettings } from '../src/lib/storage';
import { tabStateManager } from '../src/lib/tab-state';
import { isFbxBuffer, processTripoGlb } from '../src/lib/tripo-processing';

const mockState = vi.hoisted(() => {
  const runtimeListeners: Array<(msg: unknown, sender: unknown, sendResponse: (res: unknown) => void) => unknown> = [];
  const onRemovedListeners: Array<(tabId: number) => void> = [];
  const onUpdatedListeners: Array<(tabId: number, changeInfo: { url?: string }) => void> = [];
  const store: Record<string, unknown> = {};
  const browser = {
    tabs: {
      query: vi.fn(async () => [] as Array<{ id: number; url: string }>),
      sendMessage: vi.fn(async () => undefined as unknown),
      create: vi.fn(async () => ({ id: 99 })),
      onRemoved: { addListener: (fn: (tabId: number) => void) => onRemovedListeners.push(fn) },
      onUpdated: { addListener: (fn: (tabId: number, changeInfo: { url?: string }) => void) => onUpdatedListeners.push(fn) },
    },
    runtime: {
      onMessage: {
        addListener: (fn: (msg: unknown, sender: unknown, sendResponse: (res: unknown) => void) => unknown) => {
          runtimeListeners.push(fn);
        },
      },
    },
    storage: {
      local: {
        get: vi.fn(async (keys: string[]) => {
          const out: Record<string, unknown> = {};
          for (const key of keys) {
            if (key in store) out[key] = store[key];
          }
          return out;
        }),
        set: vi.fn(async (items: Record<string, unknown>) => {
          Object.assign(store, items);
        }),
      },
    },
    downloads: {
      download: vi.fn(async () => 77),
    },
  };
  return { runtimeListeners, onRemovedListeners, onUpdatedListeners, store, browser };
});

vi.mock('#imports', () => ({
  browser: mockState.browser,
  defineBackground: (fn: () => void) => fn,
}));

function makeMinimalGlb(gltf: Record<string, unknown>, bin = new Uint8Array(0)): ArrayBuffer {
  const doc = {
    asset: { version: '2.0' },
    ...(bin.byteLength > 0 ? { buffers: [{ byteLength: bin.byteLength }] } : {}),
    ...gltf,
  };
  return buildGlbFromDocument(doc as Parameters<typeof buildGlbFromDocument>[0], bin);
}

function makeMeshGlb(name = 'HeroMesh'): ArrayBuffer {
  return makeMinimalGlb({
    meshes: [{ name, primitives: [{ attributes: { POSITION: 0, JOINTS_0: 1, WEIGHTS_0: 2 } }] }],
    nodes: [
      { name, mesh: 0 },
      { name: 'Hips' },
      { name: 'Spine' },
    ],
    skins: [{ joints: [1, 2] }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 64 }],
    accessors: [
      { bufferView: 0, byteOffset: 0, componentType: 5126, count: 2, type: 'VEC3' },
      { bufferView: 0, byteOffset: 24, componentType: 5121, count: 2, type: 'VEC4' },
      { bufferView: 0, byteOffset: 32, componentType: 5126, count: 2, type: 'VEC4' },
    ],
  }, new Uint8Array(64));
}

function makeMotionGlb(animName = 'Walk'): ArrayBuffer {
  return makeMinimalGlb({
    nodes: [{ name: 'Hips' }, { name: 'Spine' }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 72 }],
    accessors: [
      { bufferView: 0, byteOffset: 0, componentType: 5126, count: 2, type: 'SCALAR' },
      { bufferView: 0, byteOffset: 8, componentType: 5126, count: 2, type: 'VEC4' },
      { bufferView: 0, byteOffset: 40, componentType: 5126, count: 2, type: 'VEC4' },
    ],
    animations: [{
      name: animName,
      samplers: [
        { input: 0, interpolation: 'LINEAR', output: 1 },
        { input: 0, interpolation: 'LINEAR', output: 2 },
      ],
      channels: [
        { sampler: 0, target: { node: 0, path: 'rotation' } },
        { sampler: 1, target: { node: 1, path: 'rotation' } },
      ],
    }],
  }, new Uint8Array(72));
}

function makeEmptyChannelMotionGlb(animName = 'EmptyClip'): ArrayBuffer {
  return makeMinimalGlb({
    nodes: [{ name: 'Hips' }],
    accessors: [
      { componentType: 5126, count: 2, type: 'SCALAR' },
      { componentType: 5126, count: 2, type: 'VEC4' },
    ],
    animations: [{
      name: animName,
      samplers: [{ input: 0, interpolation: 'LINEAR', output: 1 }],
      channels: [],
    }],
  });
}

async function dispatchBg(message: unknown, sender: unknown = {}) {
  return new Promise<unknown>((resolve) => {
    const listener = mockState.runtimeListeners.at(-1);
    if (!listener) throw new Error('Background listener not registered');
    let settled = false;
    const done = (res: unknown) => {
      if (!settled) {
        settled = true;
        resolve(res);
      }
    };
    const isAsync = listener(message, sender, done);
    if (!isAsync && !settled) done(undefined);
  });
}

beforeEach(() => {
  tabStateManager.clear();
  for (const key of Object.keys(mockState.store)) {
    delete mockState.store[key];
  }
  vi.clearAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Round 3 regression tests', () => {
  it('getTripoAssetTaskKey keeps generic non-GLB/FBX model files distinct across folders', () => {
    const keyBinA = getTripoAssetTaskKey('https://media.sketchfab.com/models/aaa111/model_file.bin');
    const keyBinB = getTripoAssetTaskKey('https://media.sketchfab.com/models/bbb222/model_file.bin');
    expect(keyBinA).toBe('https://media.sketchfab.com/models/aaa111');
    expect(keyBinB).toBe('https://media.sketchfab.com/models/bbb222');
    expect(keyBinA).not.toBe(keyBinB);

    expect(getTripoAssetTaskKey('https://media.sketchfab.com/models/aaa111/file.osgjs'))
      .toBe('https://media.sketchfab.com/models/aaa111');
    expect(getTripoAssetTaskKey('https://media.sketchfab.com/models/aaa111/file.osgjs.gz'))
      .toBe('https://media.sketchfab.com/models/aaa111');
    expect(getTripoAssetTaskKey('https://cdn.example.com/models/aaa111/scene.gltf'))
      .toBe('https://cdn.example.com/models/aaa111');
    expect(getTripoAssetTaskKey('https://cdn.example.com/models/bbb222/scene.gltf'))
      .toBe('https://cdn.example.com/models/bbb222');
    expect(getTripoAssetTaskKey('https://cdn.example.com/models/aaa111/model.gltf'))
      .toBe('https://cdn.example.com/models/aaa111');
    expect(getTripoAssetTaskKey('https://cdn.example.com/models/aaa111/scene.glb'))
      .toBe('https://cdn.example.com/models/aaa111');
    expect(getTripoAssetTaskKey('https://cdn.example.com/models/11111111-2222-3333-4444-555555555555/model_file.bin'))
      .toBe('11111111-2222-3333-4444-555555555555');
    expect(getTripoAssetTaskKey('https://cdn.example.com/models/aaa111/tripo_model_file.glb'))
      .toBe('https://cdn.example.com/models/aaa111');
    expect(getTripoAssetTaskKey('https://cdn.example.com/models/bbb222/tripo_model_file.glb'))
      .toBe('https://cdn.example.com/models/bbb222');
    expect(getTripoAssetTaskKey('https://media.sketchfab.com/models/aaa111/model_file_wireframe.bin.gz'))
      .toBe('https://media.sketchfab.com/models/aaa111');
    expect(getTripoAssetTaskKey('https://media.sketchfab.com/models/bbb222/model_file_wireframe.bin.gz'))
      .toBe('https://media.sketchfab.com/models/bbb222');
    expect(getTripoAssetTaskKey('https://cdn.example.com/models/aaa111/tripo_model.glb'))
      .toBe('https://cdn.example.com/models/aaa111');
    expect(getTripoAssetTaskKey('https://cdn.example.com/models/bbb222/tripo_model.glb'))
      .toBe('https://cdn.example.com/models/bbb222');
    expect(getTripoAssetTaskKey('https://cdn.example.com/models/aaa111/model_wireframe.bin.gz'))
      .toBe('https://cdn.example.com/models/aaa111');
    expect(getTripoAssetTaskKey('https://cdn.example.com/models/aaa111/tripo_model_output.glb'))
      .toBe('https://cdn.example.com/models/aaa111');
    expect(getTripoAssetTaskKey('https://cdn.example.com/models/aaa111/scene_file.gltf'))
      .toBe('https://cdn.example.com/models/aaa111');
    expect(getTripoAssetTaskKey('https://tripo-data.rg1.data.tripo3d.com/tripo-studio/task-1/tripo_base_model_1.glb'))
      .toBe('1');
    expect(getTripoAssetTaskKey('https://tripo-data.rg1.data.tripo3d.com/tripo-studio/task-1/tripo_pbr_model_1_meshopt.glb'))
      .toBe('1');

    const store = new TripoModelStore();
    store.consider({
      url: 'https://media.sketchfab.com/models/aaa111/model_file.bin',
      detectedAt: 10,
      source: 'network',
    });
    const second = store.consider({
      url: 'https://media.sketchfab.com/models/bbb222/model_file.bin',
      detectedAt: 20,
      source: 'network',
    });
    expect(second?.activated).toBe(true);
    expect(second?.changed).toBe(true);
    expect(store.active?.url).toContain('bbb222');
  });

  it('background.ts validates trigger-download MIME types, data URLs, tab-model-updated fields, and record-download items', async () => {
    const { default: setupBackground } = await import('../entrypoints/background');
    if (mockState.runtimeListeners.length === 0) {
      (setupBackground as unknown as () => void)();
    }

    // Unsafe/invalid mimeType with bufferBase64
    for (const badMime of ['text/html', 'image/svg+xml', 'text/html;charset=utf-8', 'invalid', '', 'model/gltf-binary,x']) {
      expect(await dispatchBg({
        type: 'trigger-download',
        filename: 'model.glb',
        bufferBase64: 'AAAA',
        mimeType: badMime,
      })).toEqual({ ok: false, error: 'Invalid or unsupported MIME type.' });
    }

    // Unsafe/invalid data: URLs
    for (const badUrl of [
      'data:text/html,<script>alert(1)</script>',
      'data:text/html;base64,PHNjcmlwdD4=',
      'data:image/svg+xml;base64,PHN2Zz4=',
      'data:application/octet-stream;charset=utf-8;base64,AAAA',
      'data:not-a-mime,AAAA',
    ]) {
      expect(await dispatchBg({
        type: 'trigger-download',
        filename: 'model.glb',
        url: badUrl,
      })).toEqual({ ok: false, error: 'Unsupported data URL MIME type.' });
    }

    // Valid safe MIME and safe data URL succeed
    expect(await dispatchBg({
      type: 'trigger-download',
      filename: 'model.glb',
      bufferBase64: 'AAAA',
      mimeType: 'model/gltf-binary',
    })).toEqual({ ok: true, downloadId: 77 });
    expect(mockState.browser.downloads.download).toHaveBeenCalledWith({
      url: 'data:model/gltf-binary;base64,AAAA',
      filename: 'model.glb',
      saveAs: false,
    });

    expect(await dispatchBg({
      type: 'trigger-download',
      filename: 'model.glb',
      url: 'data:application/octet-stream;base64,AAAA',
    })).toEqual({ ok: true, downloadId: 77 });

    // tab-model-updated validates id, provider, pageUrl, format, status
    const pageUrl = 'https://www.meshy.ai/workspace';
    const sender = { tab: { id: 88, url: pageUrl } };
    const baseModel = {
      id: 'model-1',
      provider: 'meshy',
      name: 'Valid',
      pageUrl,
      format: 'glb',
      detectedAt: 100,
      status: 'ready',
    };
    const invalidModels = [
      { ...baseModel, id: '' },
      { ...baseModel, id: '   ' },
      { ...baseModel, id: undefined },
      { ...baseModel, provider: 'unknown-provider' },
      { ...baseModel, pageUrl: 123 },
      { ...baseModel, format: 'exe' },
      { ...baseModel, status: 'bogus' },
    ];
    for (const model of invalidModels) {
      expect(await dispatchBg({
        type: 'tab-model-updated',
        payload: { tabId: 88, pageUrl, revision: 1, status: 'ready', model },
      }, sender)).toEqual({ ok: false, error: 'Invalid model state.' });
    }
    // Missing sender.tab.id must NOT trust payload.tabId (prevents cross-tab spoofing)
    expect(await dispatchBg({
      type: 'tab-model-updated',
      payload: { tabId: 88, pageUrl, revision: 1, status: 'ready', model: baseModel },
    }, {})).toEqual({ ok: false, error: 'Missing sender tab context.' });
    expect(tabStateManager.get(88)?.model).toBeUndefined();
    expect(await dispatchBg({
      type: 'tab-model-updated',
      payload: { tabId: 88, pageUrl, revision: 1, status: 'ready', model: baseModel },
    }, sender)).toEqual({ ok: true });
    expect(tabStateManager.get(88)?.model?.id).toBe('model-1');

    // Clearing with invalid status falls back safely to 'detecting'
    expect(await dispatchBg({
      type: 'tab-model-updated',
      payload: { tabId: 88, pageUrl, revision: 2, status: 'bogus', model: null },
    }, sender)).toEqual({ ok: true });
    expect(tabStateManager.get(88)?.model).toBeUndefined();
    expect(tabStateManager.get(88)?.status).toBe('detecting');

    // record-download rejects arrays and malformed items
    expect(await dispatchBg({ type: 'record-download', item: [] }))
      .toEqual({ ok: false, error: 'Invalid download history item.' });
    expect(await dispatchBg({ type: 'record-download', item: { filename: '', modelName: 'X', provider: 'meshy' } }))
      .toEqual({ ok: false, error: 'Invalid download history item.' });
    expect(await dispatchBg({ type: 'record-download', item: { filename: 'x.glb', modelName: 'X', provider: 'evil' } }))
      .toEqual({ ok: false, error: 'Invalid download history item.' });
    expect(await dispatchBg({ type: 'record-download', item: { filename: 'x.glb', modelName: 'X', provider: 'meshy', format: 'exe' } }))
      .toEqual({ ok: false, error: 'Invalid download history item.' });
    expect(await dispatchBg({ type: 'record-download', item: { filename: 'x.glb', modelName: 'X', provider: 'meshy', size: -1 } }))
      .toEqual({ ok: false, error: 'Invalid download history item.' });
  });

  it('storage.ts sanitizes updateSettings patches and corrupted stored settings without mutating defaults', async () => {
    const originalDefaults = structuredClone(DEFAULT_SETTINGS);

    const nonObjectResult = await updateSettings(null as unknown as Record<string, unknown>);
    expect(nonObjectResult).toEqual(originalDefaults);
    expect(mockState.browser.storage.local.set).not.toHaveBeenCalled();

    const arrayResult = await updateSettings(['bad'] as unknown as Record<string, unknown>);
    expect(arrayResult).toEqual(originalDefaults);
    expect(mockState.browser.storage.local.set).not.toHaveBeenCalled();

    const first = await updateSettings({
      textureQuality: 80,
      exportFormat: 'obj',
      autoAskToDownload: false,
    });
    expect(first.textureQuality).toBe(0.8);
    expect(first.exportFormat).toBe('obj');
    expect(first.autoAskToDownload).toBe(false);

    const patched = await updateSettings({
      exportFormat: 'evil' as never,
      textureFormat: 'bmp' as never,
      autoAskToDownload: 'yes' as never,
      textureQuality: Number.NaN,
      downloadHistory: 'not-an-array' as never,
      unknownKey: 'should-drop',
    } as never);
    expect(patched.exportFormat).toBe('obj');
    expect(patched.textureFormat).toBe('default');
    expect(patched.autoAskToDownload).toBe(false);
    expect(patched.textureQuality).toBe(0.8);
    expect(patched.downloadHistory).toEqual([]);
    expect('unknownKey' in patched).toBe(false);

    // Corrupted history entries are filtered and capped to 20
    const manyItems = Array.from({ length: 25 }, (_, i) => ({
      id: `id-${i}`,
      modelName: `Model ${i}`,
      provider: 'meshy' as const,
      filename: `m-${i}.glb`,
      timestamp: i,
    }));
    const withHistory = await updateSettings({
      downloadHistory: [
        'bad' as never,
        {} as never,
        { id: 'bad-provider', modelName: 'X', provider: 'evil', filename: 'x.glb', timestamp: 1 } as never,
        { id: 'bad-ts', modelName: 'X', provider: 'meshy', filename: 'x.glb', timestamp: 'oops' } as never,
        ...manyItems,
      ],
    });
    expect(withHistory.downloadHistory).toHaveLength(20);
    expect(withHistory.downloadHistory[0].id).toBe('id-0');

    // addDownloadToHistory normalizes invalid format and negative size
    const recorded = await addDownloadToHistory({
      modelName: 'SafeModel',
      provider: 'meshy',
      filename: 'safe.glb',
      format: 'exe' as never,
      size: -50,
    });
    expect(recorded[0].format).toBe('glb');
    expect(recorded[0].size).toBeUndefined();

    // Corrupted raw storage reads normalize cleanly
    mockState.store['model-downloader-settings'] = {
      autoAskToDownload: 'nope',
      textureFormat: 'tiff',
      exportFormat: 'exe',
      textureQuality: 'bad',
      downloadHistory: { broken: true },
    };
    const loaded = await getSettings();
    expect(loaded).toEqual(originalDefaults);

    await resetState();
    expect(DEFAULT_SETTINGS).toEqual(originalDefaults);
  });

  it('MeshyModelStore preserves currentMeshAsset when motion clip merge fails and restores merged low-poly meshes from cache', () => {
    const store = new MeshyModelStore();
    const keyA = 'https://assets.meshy.ai/tasks/model-a';
    const keyB = 'https://assets.meshy.ai/tasks/model-b';
    const meshA = makeMeshGlb('MeshA');
    const meshB = makeMeshGlb('MeshB');
    const walkClip = makeMotionGlb('Walk');
    const emptyClip = makeEmptyChannelMotionGlb('EmptyClip');

    store.activateCandidate({ provider: 'meshy', modelKey: keyA, detectedAt: 1 });
    store.acceptDecodedGlb(meshA, keyA, `${keyA}/model.meshy`);
    store.acceptDecodedGlb(walkClip, keyA, `${keyA}/walk.glb`);
    expect(store.current?.metadata?.meshCount).toBe(1);
    expect(store.current?.metadata?.animationCount).toBe(1);

    // Unmergeable clip (merged: false) must NOT replace currentGlb or glbCache with the motion clip
    const afterEmpty = store.acceptDecodedGlb(emptyClip, keyA, `${keyA}/empty.glb`);
    expect(afterEmpty.metadata?.meshCount).toBe(1);
    expect(afterEmpty.metadata?.animationCount).toBe(1);
    expect(store.current?.metadata?.meshCount).toBe(1);
    expect(parseGlbDocument(store.current!.buffer)!.gltf.meshes?.[0]?.name).toBe('MeshA');

    // Unmergeable clip from a different modelKey also preserves MeshA and does not corrupt keyA
    const foreignClipKey = 'https://assets.meshy.ai/tasks/anim-foreign';
    const afterForeign = store.acceptDecodedGlb(emptyClip, foreignClipKey, `${foreignClipKey}/empty.glb`);
    expect(afterForeign.modelKey).toBe(keyA);
    expect(afterForeign.metadata?.meshCount).toBe(1);

    // Switch away to B and back to cached merged low-poly Model A (< 2000 verts, < 350 KB)
    store.activateCandidate({ provider: 'meshy', modelKey: keyB, detectedAt: 2 });
    store.acceptDecodedGlb(meshB, keyB, `${keyB}/model.meshy`);
    store.activateCandidate({ provider: 'meshy', modelKey: keyA, detectedAt: 3 });

    // A second clip arriving after restore must merge into MeshA+Walk (total 2 animations, 1 mesh)
    store.acceptDecodedGlb(makeMotionGlb('Run'), keyA, `${keyA}/run.glb`);
    expect(store.current?.metadata?.meshCount).toBe(1);
    expect(store.current?.metadata?.animationCount).toBe(2);
    expect(parseGlbDocument(store.current!.buffer)!.gltf.meshes?.[0]?.name).toBe('MeshA');
  });

  it('MeshyModelStore does not promote standalone cached motion clip to currentMeshAsset', () => {
    const store = new MeshyModelStore();
    const keyA = 'https://assets.meshy.ai/tasks/clip-only';
    const keyB = 'https://assets.meshy.ai/tasks/other';
    const clip = makeMotionGlb('Idle');
    const mesh = makeMeshGlb('RealMesh');

    store.activateCandidate({ provider: 'meshy', modelKey: keyA, detectedAt: 1 });
    store.acceptDecodedGlb(clip, keyA, `${keyA}/idle.glb`);
    store.activateCandidate({ provider: 'meshy', modelKey: keyB, detectedAt: 2 });
    store.acceptDecodedGlb(mesh, keyB, `${keyB}/model.meshy`);
    store.activateCandidate({ provider: 'meshy', modelKey: keyA, detectedAt: 3 });

    // Receiving the real mesh now must replace clip-only as mesh and merge Idle onto it
    store.acceptDecodedGlb(mesh, keyA, `${keyA}/model.meshy`);
    expect(store.current?.metadata?.meshCount).toBe(1);
    expect(store.current?.metadata?.animationCount).toBe(1);
    expect(parseGlbDocument(store.current!.buffer)!.gltf.meshes?.[0]?.name).toBe('RealMesh');
  });

  it('MeshyModelStore keeps sourceUrl anchored to mesh on merge and preserves low-poly animated mesh against later unmergeable 0-mesh clips', () => {
    const store = new MeshyModelStore();
    const keyA = 'https://assets.meshy.ai/tasks/model-lowpoly';
    const meshA = makeMeshGlb('LowPolyHero');
    const walkClip = makeMotionGlb('Walk');
    const emptyClip = makeEmptyChannelMotionGlb('EmptyClip');

    store.activateCandidate({ provider: 'meshy', modelKey: keyA, detectedAt: 1 });
    store.acceptDecodedGlb(meshA, keyA, `${keyA}/model.meshy`);
    store.acceptDecodedGlb(walkClip, keyA, `${keyA}/walk.glb`);
    expect(store.current?.sourceUrl).toBe(`${keyA}/model.meshy`);

    // Simulate a small animated GLB arriving without a prior full mesh asset
    const smallAnimatedStore = new MeshyModelStore();
    const smallKey = 'https://assets.meshy.ai/tasks/small-anim';
    const smallAnimatedGlb = makeMinimalGlb({
      meshes: [{ name: 'TinyHero', primitives: [{ attributes: { POSITION: 0 } }] }],
      nodes: [{ name: 'TinyHero', mesh: 0 }, { name: 'Hips' }],
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 64 }],
      accessors: [
        { bufferView: 0, byteOffset: 0, componentType: 5126, count: 2, type: 'VEC3' },
        { bufferView: 0, byteOffset: 24, componentType: 5126, count: 2, type: 'SCALAR' },
        { bufferView: 0, byteOffset: 32, componentType: 5126, count: 2, type: 'VEC4' },
      ],
      animations: [{
        name: 'Idle',
        samplers: [{ input: 1, interpolation: 'LINEAR', output: 2 }],
        channels: [{ sampler: 0, target: { node: 1, path: 'rotation' } }],
      }],
    }, new Uint8Array(64));
    smallAnimatedStore.activateCandidate({ provider: 'meshy', modelKey: smallKey, detectedAt: 1 });
    smallAnimatedStore.acceptDecodedGlb(smallAnimatedGlb, smallKey, `${smallKey}/tiny.glb`);
    const afterEmpty = smallAnimatedStore.acceptDecodedGlb(emptyClip, smallKey, `${smallKey}/empty.glb`);
    expect(afterEmpty.metadata?.meshCount).toBe(1);
    expect(parseGlbDocument(smallAnimatedStore.current!.buffer)!.gltf.meshes?.[0]?.name).toBe('TinyHero');
    expect(smallAnimatedStore.current?.sourceUrl).toBe(`${smallKey}/tiny.glb`);
  });

  it('processTripoGlb handles backslash ZIP paths and reports accurate errors for unsupported Sketchfab/glTF/OBJ URLs', async () => {
    const validGlb = makeMinimalGlb({
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      accessors: [{ componentType: 5126, count: 3, type: 'VEC3' }],
    });
    const zipBytes = zipSync({
      'models\\': new Uint8Array(0),
      '__MACOSX\\._hero.glb': strToU8('apple-double'),
      'models\\._hero.glb': strToU8('apple-double'),
      'models\\hero.glb': new Uint8Array(validGlb),
    });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(zipBytes, { status: 200 })));
    const zipRes = await processTripoGlb(
      'https://tripo-data.rg1.data.tripo3d.com/tripo-studio/task-win/model.glb',
      'WinZip',
      'tripo',
    );
    expect(zipRes.format).toBe('glb');
    expect(zipRes.validation.validGlb).toBe(true);

    // Unsupported split/streamed Sketchfab & separate .gltf/.obj assets
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0x00]), { status: 200 })));
    await expect(processTripoGlb('https://media.sketchfab.com/models/abc/file.osgjs.gz', undefined, 'sketchfab'))
      .rejects.toThrow('OSGJS/BIN');
    await expect(processTripoGlb('https://media.sketchfab.com/models/abc/model_file.bin', undefined, 'sketchfab'))
      .rejects.toThrow('OSGJS/BIN');

    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"asset":{"version":"2.0"}}', { status: 200 })));
    await expect(processTripoGlb('https://media.sketchfab.com/models/abc/scene.gltf', undefined, 'sketchfab'))
      .rejects.toThrow('.gltf');

    vi.stubGlobal('fetch', vi.fn(async () => new Response('v 0 0 0\n', { status: 200 })));
    await expect(processTripoGlb('https://poly.pizza/models/abc/box.obj', undefined, 'polypizza'))
      .rejects.toThrow('.obj');

    // HTML error from a .gltf URL still reports HTML error
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<!DOCTYPE html><html>404</html>', { status: 200 })));
    await expect(processTripoGlb('https://media.sketchfab.com/models/abc/scene.gltf', undefined, 'sketchfab'))
      .rejects.toThrow('HTML page');

    // Valid GLB served from a .gltf URL still succeeds
    vi.stubGlobal('fetch', vi.fn(async () => new Response(validGlb, { status: 200 })));
    const glbFromGltf = await processTripoGlb('https://media.sketchfab.com/models/abc/scene.gltf', 'ServedGlb', 'sketchfab');
    expect(glbFromGltf.validation.validGlb).toBe(true);

    // UTF-8 BOM ASCII FBX header is recognized in latin1 decoding
    const bomFbxBytes = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode('; FBX 7.4.0 project file\n')]);
    expect(isFbxBuffer(bomFbxBytes.buffer)).toBe(true);
    const convertedBomFbx = await convertModel(bomFbxBytes.buffer, 'fbx', 'BomModel');
    expect(convertedBomFbx.extension).toBe('fbx');

    // ZIP containing only .gltf reports an accurate .gltf message
    const gltfZip = zipSync({
      'scene.gltf': strToU8('{"asset":{"version":"2.0"}}'),
      'textures/albedo.png': new Uint8Array([1, 2, 3]),
    });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(gltfZip, { status: 200 })));
    await expect(processTripoGlb('https://media.sketchfab.com/models/abc/archive', undefined, 'sketchfab'))
      .rejects.toThrow('.gltf');

    // model_file_wireframe.bin.gz on a Sketchfab archive URL gives OSGJS/BIN unsupported error
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0x00]), { status: 200 })));
    await expect(processTripoGlb('https://media.sketchfab.com/models/abc/archive/model_file_wireframe.bin.gz', undefined, 'sketchfab'))
      .rejects.toThrow('OSGJS/BIN');
  });

  it('validateGlb validates animation channel target.node, skin.joints, and skin.skeleton against nodes.length', () => {
    const valid = makeMinimalGlb({
      nodes: [{ name: 'Root' }, { name: 'BoneA' }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      skins: [{ skeleton: 0, joints: [0, 1] }],
      accessors: [
        { componentType: 5126, count: 3, type: 'VEC3' },
        { componentType: 5126, count: 2, type: 'SCALAR' },
        { componentType: 5126, count: 2, type: 'VEC3' },
      ],
      animations: [{
        samplers: [{ input: 1, output: 2 }],
        channels: [{ sampler: 0, target: { node: 1, path: 'translation' } }],
      }],
    });
    expect(validateGlb(valid).valid).toBe(true);

    const badTargetNode = makeMinimalGlb({
      nodes: [{ name: 'Root' }],
      accessors: [
        { componentType: 5126, count: 2, type: 'SCALAR' },
        { componentType: 5126, count: 2, type: 'VEC3' },
      ],
      animations: [{
        samplers: [{ input: 0, output: 1 }],
        channels: [{ sampler: 0, target: { node: 2, path: 'translation' } }],
      }],
    });
    expect(validateGlb(badTargetNode).valid).toBe(false);
    expect(validateGlb(badTargetNode).reason).toContain('target node');

    const emptyNodesTarget = makeMinimalGlb({
      nodes: [],
      accessors: [
        { componentType: 5126, count: 2, type: 'SCALAR' },
        { componentType: 5126, count: 2, type: 'VEC3' },
      ],
      animations: [{
        samplers: [{ input: 0, output: 1 }],
        channels: [{ sampler: 0, target: { node: 0, path: 'translation' } }],
      }],
    });
    expect(validateGlb(emptyNodesTarget).valid).toBe(false);
    expect(validateGlb(emptyNodesTarget).reason).toContain('target node');

    const badSkinJoint = makeMinimalGlb({
      nodes: [{ name: 'Root' }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      skins: [{ joints: [0, 3] }],
      accessors: [{ componentType: 5126, count: 3, type: 'VEC3' }],
    });
    expect(validateGlb(badSkinJoint).valid).toBe(false);
    expect(validateGlb(badSkinJoint).reason).toContain('skin 0 joint 1');

    const badSkinSkeleton = makeMinimalGlb({
      nodes: [{ name: 'Root' }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      skins: [{ skeleton: -1, joints: [0] }],
      accessors: [{ componentType: 5126, count: 3, type: 'VEC3' }],
    });
    expect(validateGlb(badSkinSkeleton).valid).toBe(false);
    expect(validateGlb(badSkinSkeleton).reason).toContain('skin 0 skeleton');

    // Malformed non-array nodes and negative/float node indices when nodes is omitted
    const nonArrayNodes = makeMinimalGlb({
      nodes: 'broken',
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      accessors: [{ componentType: 5126, count: 3, type: 'VEC3' }],
    });
    expect(validateGlb(nonArrayNodes).valid).toBe(false);
    expect(validateGlb(nonArrayNodes).reason).toContain('nodes');

    const negativeTargetNoNodes = makeMinimalGlb({
      accessors: [
        { componentType: 5126, count: 2, type: 'SCALAR' },
        { componentType: 5126, count: 2, type: 'VEC3' },
      ],
      animations: [{
        samplers: [{ input: 0, output: 1 }],
        channels: [{ sampler: 0, target: { node: -1, path: 'translation' } }],
      }],
    });
    expect(validateGlb(negativeTargetNoNodes).valid).toBe(false);
    expect(validateGlb(negativeTargetNoNodes).reason).toContain('target node');

    const floatJointNoNodes = makeMinimalGlb({
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      skins: [{ joints: [1.5] }],
      accessors: [{ componentType: 5126, count: 3, type: 'VEC3' }],
    });
    expect(validateGlb(floatJointNoNodes).valid).toBe(false);
    expect(validateGlb(floatJointNoNodes).reason).toContain('skin 0 joint 0');
  });
});
