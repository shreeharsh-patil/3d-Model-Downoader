import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Document, WebIO } from '@gltf-transform/core';
import { Clearcoat, EXTTextureAVIF, KHRMaterialsClearcoat, KHRTextureBasisu } from '@gltf-transform/extensions';
import { strToU8, zipSync } from 'fflate';
import { GLB_BIN_CHUNK_TYPE, GLB_JSON_CHUNK_TYPE, GLB_MAGIC, GLB_VERSION, validateGlb } from '../src/lib/glb-validator';
import { logger } from '../src/lib/logger';
import { buildGlbFromDocument, mergeGlbAnimations, parseGlbDocument } from '../src/lib/meshy/animation-merger';
import { getModelKey, MeshyModelStore } from '../src/lib/meshy/model-state';
import { findMeshyAssetUrlsInObject, installMeshyMainWorldHook } from '../src/lib/meshy-main-world-hook';
import { CONTENT_SOURCE } from '../src/lib/messages';
import { convertFbxToGlb } from '../src/lib/model-converter';
import { extractPbrTextures } from '../src/lib/texture-extractor';
import { formatGlbTextures } from '../src/lib/texture-format';
import { installTripoMainWorldHook } from '../src/lib/tripo-main-world-hook';
import { processTripoGlb } from '../src/lib/tripo-processing';
import { tabStateManager } from '../src/lib/tab-state';

const mockState = vi.hoisted(() => {
  const runtimeListeners: Array<(msg: unknown, sender: unknown, sendResponse: (res: unknown) => void) => unknown> = [];
  const onRemovedListeners: Array<(tabId: number) => void> = [];
  const onUpdatedListeners: Array<(tabId: number, changeInfo: { url?: string }) => void> = [];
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
        get: vi.fn(async () => ({})),
        set: vi.fn(async () => undefined),
      },
    },
    downloads: {
      download: vi.fn(async () => 42),
    },
  };
  return { runtimeListeners, onRemovedListeners, onUpdatedListeners, browser };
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
  vi.clearAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Round 2 bug fixes and background verification', () => {
  it('getModelKey rejects non-http(s) URLs like blob: and data:', () => {
    expect(getModelKey('blob:https://www.meshy.ai/abc-123')).toBeUndefined();
    expect(getModelKey('data:model/gltf-binary;base64,AAAA')).toBeUndefined();
    expect(getModelKey('https://cdn.meshy.ai/tasks/abc/model.meshy')).toBe('https://cdn.meshy.ai/tasks/abc');
  });

  it('MeshyModelStore restores currentMeshAsset when switching back to a cached model', () => {
    const store = new MeshyModelStore();
    const keyA = 'https://assets.meshy.ai/tasks/model-a';
    const keyB = 'https://assets.meshy.ai/tasks/model-b';
    const meshA = makeMeshGlb('MeshA');
    const meshB = makeMeshGlb('MeshB');
    const clipA = makeMotionGlb('Wave');

    store.activateCandidate({ provider: 'meshy', modelKey: keyA, detectedAt: 1 });
    store.acceptDecodedGlb(meshA, keyA, `${keyA}/model.meshy`);
    store.activateCandidate({ provider: 'meshy', modelKey: keyB, detectedAt: 2 });
    store.acceptDecodedGlb(meshB, keyB, `${keyB}/model.meshy`);

    // Switch back to cached Model A, then receive a motion clip for Model A
    store.activateCandidate({ provider: 'meshy', modelKey: keyA, detectedAt: 3 });
    store.acceptDecodedGlb(clipA, keyA, `${keyA}/wave.glb`);

    expect(store.current?.metadata?.meshCount).toBe(1);
    expect(store.current?.metadata?.animationCount).toBe(1);
    const parsed = parseGlbDocument(store.current!.buffer)!;
    expect(parsed.gltf.meshes?.[0]?.name).toBe('MeshA');
  });

  it('mergeGlbAnimations prevents cycles among new nodes and rejects same-length mismatched joint IBM attachment', () => {
    const baseGlb = makeMinimalGlb({
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      nodes: [{ name: 'Hips' }, { name: 'Spine' }, { name: 'Chest' }],
      skins: [{ name: 'Armature', joints: [0, 1] }],
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 36 }],
      accessors: [{ bufferView: 0, byteOffset: 0, componentType: 5126, count: 3, type: 'VEC3' }],
    }, new Uint8Array(36));

    const animGlb = makeMinimalGlb({
      nodes: [
        { name: 'NewA', children: [1] },
        { name: 'NewB', children: [0] }, // cycle NewA <-> NewB
        { name: 'Spine' },
        { name: 'Hips' },
      ],
      skins: [{ name: 'Armature', joints: [2, 3], inverseBindMatrices: 0 }], // reversed joint order [1, 0] vs [0, 1]
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 160 }],
      accessors: [
        { bufferView: 0, byteOffset: 0, componentType: 5126, count: 2, type: 'MAT4' },
        { bufferView: 0, byteOffset: 128, componentType: 5126, count: 2, type: 'SCALAR' },
        { bufferView: 0, byteOffset: 136, componentType: 5126, count: 2, type: 'VEC3' },
      ],
      animations: [{
        name: 'Spin',
        samplers: [{ input: 1, output: 2, interpolation: 'LINEAR' }],
        channels: [{ sampler: 0, target: { node: 0, path: 'translation' } }],
      }],
    }, new Uint8Array(160));

    const res = mergeGlbAnimations(baseGlb, animGlb);
    expect(res.merged).toBe(true);
    const parsed = parseGlbDocument(res.buffer)!;
    // Joint order differs ([0,1] vs [1,0]), so IBM must NOT be attached.
    expect(parsed.gltf.skins![0].inverseBindMatrices).toBeUndefined();
    const newA = parsed.gltf.nodes!.find((n) => n.name === 'NewA')!;
    const newB = parsed.gltf.nodes!.find((n) => n.name === 'NewB')!;
    // NewA -> NewB is allowed, back-edge NewB -> NewA must be rejected.
    expect(newA.children).toEqual([parsed.gltf.nodes!.indexOf(newB)]);
    expect(newB.children).toBeUndefined();
  });

  it('meshy-main-world-hook guards cyclic asset scan, blob modelKey, worker capacity rollback, and model-1/model-10 collisions', async () => {
    const cyclic: Record<string, unknown> = { url: 'https://cdn.meshy.ai/tasks/a/model.glb' };
    cyclic.self = cyclic;
    expect(findMeshyAssetUrlsInObject(cyclic, 'https://www.meshy.ai/')).toEqual([
      'https://cdn.meshy.ai/tasks/a/model.glb',
    ]);

    class WorkerMock extends EventTarget {
      throwNext = false;
      postMessage(_msg: unknown) {
        if (this.throwNext) {
          this.throwNext = false;
          throw new Error('post failed');
        }
      }
      override addEventListener(...args: Parameters<EventTarget['addEventListener']>) {
        super.addEventListener(...args);
      }
    }
    class XhrMock extends EventTarget {
      open() {}
    }
    class AnchorMock {
      href = '';
      download = '';
      dataset: Record<string, string> = {};
      hasAttribute() { return false; }
      click() {}
    }
    const messages: Array<{ type: string; payload?: Record<string, unknown> }> = [];
    const listeners = new Map<string, Function[]>();
    const glbBytes = makeMeshGlb('Model10');
    const win = {
      location: { href: 'https://www.meshy.ai/workspace', origin: 'https://www.meshy.ai' },
      Worker: WorkerMock,
      fetch: async () => new Response(glbBytes, { status: 200 }),
      postMessage: (msg: { type: string; payload?: Record<string, unknown> }) => messages.push(msg),
      addEventListener: (type: string, fn: Function) => listeners.set(type, [...(listeners.get(type) ?? []), fn]),
    };
    const origResponse = globalThis.Response;
    class BlobSafeResponse extends origResponse {
      constructor(body: BodyInit | null, init?: ResponseInit) { super(body, init); }
    }
    vi.stubGlobal('Response', BlobSafeResponse);
    vi.stubGlobal('window', win);
    vi.stubGlobal('history', { pushState() {}, replaceState() {} });
    vi.stubGlobal('XMLHttpRequest', XhrMock);
    vi.stubGlobal('HTMLAnchorElement', AnchorMock);
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:https://www.meshy.ai/test-blob');
    installMeshyMainWorldHook();

    const send = (type: string, modelKey?: string) => {
      for (const fn of listeners.get('message') ?? []) {
        fn({ source: win, data: { source: CONTENT_SOURCE, type, modelKey } });
      }
    };

    // Fill worker queue to capacity (32) with model-10, then throw on 33rd for model-1
    const worker = new win.Worker();
    (new XhrMock().open as Function)('GET', 'https://cdn.meshy.ai/tasks/model-10/model.glb');
    for (let i = 0; i < 32; i++) worker.postMessage({ id: `req-${i}` });
    (new XhrMock().open as Function)('GET', 'https://cdn.meshy.ai/tasks/model-1/model.glb');
    worker.throwNext = true;
    expect(() => worker.postMessage({ id: 'req-32' })).toThrow('post failed');

    // Response for req-0 must still map to model-10 (evicted entry restored)
    worker.dispatchEvent(new MessageEvent('message', { data: { id: 'req-0', data: glbBytes } }));
    expect(messages.filter((m) => m.type === 'glb-ready').at(-1)?.payload?.modelKey).toBe('https://cdn.meshy.ai/tasks/model-10');

    // request-model-buffer for model-1 must NOT serve model-10's cached GLB
    messages.length = 0;
    const origFetch = win.fetch;
    win.fetch = vi.fn(async () => new Response('not glb', { status: 200 }));
    send('request-model-buffer', 'https://cdn.meshy.ai/tasks/model-1');
    expect(messages.filter((m) => m.type === 'glb-ready')).toHaveLength(0);
    win.fetch = origFetch;

    // async captureLoadedBlob must not revert latestCandidate back to model-10 after switching to model-2
    (new XhrMock().open as Function)('GET', 'https://cdn.meshy.ai/tasks/model-10/model.glb');
    messages.length = 0;
    URL.createObjectURL(new Blob([glbBytes]));
    (new XhrMock().open as Function)('GET', 'https://cdn.meshy.ai/tasks/model-2/model.glb');
    await vi.waitFor(() => expect(messages.some((m) => m.type === 'glb-ready')).toBe(true));
    expect(messages.filter((m) => m.type === 'model-binary-detected' && m.payload?.modelKey === 'https://cdn.meshy.ai/tasks/model-10')).toHaveLength(0);
    // status-request should still report model-2 as active binary candidate
    messages.length = 0;
    send('status-request');
    expect(messages.find((m) => m.type === 'model-binary-detected')?.payload?.modelKey).toBe('https://cdn.meshy.ai/tasks/model-2');

    // Blob anchor click must emit glb-ready only once (no double capture through Response.prototype.blob)
    messages.length = 0;
    const anchor = new AnchorMock();
    anchor.href = 'blob:https://www.meshy.ai/anchor-model';
    anchor.download = 'model.glb';
    anchor.click();
    await vi.waitFor(() => expect(messages.filter((m) => m.type === 'glb-ready')).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(messages.filter((m) => m.type === 'glb-ready')).toHaveLength(1);
    expect(messages.find((m) => m.type === 'glb-ready')?.payload?.modelKey).toBe('https://cdn.meshy.ai/tasks/model-2');
  });

  it('tripo-main-world-hook handles missing XMLHttpRequest and deduplicates same request/response URL', async () => {
    const messages: Array<{ type: string; payload?: Record<string, unknown> }> = [];
    const win = {
      location: { href: 'https://studio.tripo3d.ai/workspace', origin: 'https://studio.tripo3d.ai' },
      fetch: async (url: string) => {
        const res = new Response('', { status: 200 });
        Object.defineProperty(res, 'url', { value: `https://studio.tripo3d.ai${url}` });
        return res;
      },
      postMessage: (msg: { type: string; payload?: Record<string, unknown> }) => messages.push(msg),
      addEventListener: () => {},
    };
    vi.stubGlobal('window', win);
    vi.stubGlobal('history', { pushState() {}, replaceState() {} });
    vi.stubGlobal('XMLHttpRequest', undefined);

    expect(() => installTripoMainWorldHook()).not.toThrow();
    await win.fetch('/assets/hero.glb');
    await Promise.resolve();
    expect(messages.filter((m) => m.type === 'tripo-glb-url-detected')).toHaveLength(1);
  });

  it('processTripoGlb skips __MACOSX entries, handles .glb inside ZIP from .fbx URL, and sanitizes uppercase .GLB', async () => {
    const validGlb = makeMinimalGlb({
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      accessors: [{ componentType: 5126, count: 3, type: 'VEC3' }],
    });
    const zipBytes = zipSync({
      '__MACOSX/._model.glb': strToU8('apple-double'),
      'empty.glb': new Uint8Array(0),
      'real_model.glb': new Uint8Array(validGlb),
    });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(zipBytes, { status: 200 })));

    const res = await processTripoGlb(
      'https://tripo-data.rg1.data.tripo3d.com/tripo-studio/task-99/Model%20One.fbx',
      undefined,
      'tripo',
    );
    expect(res.format).toBe('glb');
    expect(res.validation.validGlb).toBe(true);

    // Uppercase .GLB URL filename is sanitized with provider suffix
    vi.stubGlobal('fetch', vi.fn(async () => new Response(validGlb, { status: 200 })));
    const upperRes = await processTripoGlb(
      'https://tripo-data.rg1.data.tripo3d.com/tripo-studio/task-99/HERO%20MESH.GLB',
      undefined,
      'tripo',
    );
    expect(upperRes.filename).toBe('HERO%20MESH_cleaned_tripo.glb');
  });

  it('validateGlb computes non-indexed triangleCount, enforces byteStride % 4 === 0, and validates channel.sampler bounds', () => {
    const nonIndexed = makeMinimalGlb({
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      accessors: [{ componentType: 5126, count: 9, type: 'VEC3' }],
    });
    expect(validateGlb(nonIndexed).metadata?.triangleCount).toBe(3);

    const badStride = makeMinimalGlb({
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 36, byteStride: 6 }],
      accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' }],
    }, new Uint8Array(36));
    expect(validateGlb(badStride).valid).toBe(false);
    expect(validateGlb(badStride).reason).toContain('byteStride');

    const badSampler = makeMinimalGlb({
      accessors: [
        { componentType: 5126, count: 2, type: 'SCALAR' },
        { componentType: 5126, count: 2, type: 'VEC3' },
      ],
      animations: [{
        name: 'Bad',
        samplers: [{ input: 0, output: 1 }],
        channels: [{ sampler: 3, target: { node: 0, path: 'translation' } }],
      }],
    });
    expect(validateGlb(badSampler).valid).toBe(false);
    expect(validateGlb(badSampler).reason).toContain('channel 0 sampler');
  });

  it('extractPbrTextures preserves .avif and .ktx2 extensions', async () => {
    const doc = new Document();
    doc.createExtension(EXTTextureAVIF).setRequired(true);
    doc.createExtension(KHRTextureBasisu).setRequired(true);
    const buf = doc.createBuffer();
    const pos = doc.createAccessor('POSITION').setType('VEC3').setArray(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0])).setBuffer(buf);
    const avifBytes = new Uint8Array([0, 0, 0, 16, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66, 0, 0, 0, 0]);
    const ktxBytes = new Uint8Array([0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a]);
    const t1 = doc.createTexture('___').setMimeType('image/avif').setImage(avifBytes);
    const t2 = doc.createTexture('Normal').setMimeType('image/ktx2').setImage(ktxBytes);
    const mat = doc.createMaterial('M').setBaseColorTexture(t1).setNormalTexture(t2);
    const prim = doc.createPrimitive().setAttribute('POSITION', pos).setMaterial(mat);
    doc.createScene().addChild(doc.createNode().setMesh(doc.createMesh().addPrimitive(prim)));
    const io = new WebIO().registerExtensions([EXTTextureAVIF, KHRTextureBasisu]);
    const bytes = await io.writeBinary(doc);
    const extracted = await extractPbrTextures(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), 'TestModel');
    expect(extracted.extractedFiles).toContain('TestModel_albedo_baseColor.avif');
    expect(extracted.extractedFiles).toContain('TestModel_normal.ktx2');
  });

  it('logger keeps sibling fields on plain objects that contain a message property', () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    logger.error('Test', { code: 403, message: 'Forbidden', url: 'https://example.com/a?token=secret' });
    expect(errSpy).toHaveBeenCalledWith('[PolyFetch 3D][Test]', {
      code: 403,
      message: 'Forbidden',
      url: 'https://example.com/a?[REDACTED]',
    });
  });

  it('background.ts validates messages, blocks traversal, tracks content revisions, and avoids cross-model metadata leaks', async () => {
    const { default: setupBackground } = await import('../entrypoints/background');
    if (mockState.runtimeListeners.length === 0) {
      (setupBackground as unknown as () => void)();
    }

    // 1. trigger-download rejects path traversal, absolute paths, and bad schemes/types
    expect(await dispatchBg({ type: 'trigger-download', filename: '../evil.glb', bufferBase64: 'AAAA' }))
      .toEqual({ ok: false, error: 'Invalid download filename.' });
    expect(await dispatchBg({ type: 'trigger-download', filename: '/etc/passwd', bufferBase64: 'AAAA' }))
      .toEqual({ ok: false, error: 'Invalid download filename.' });
    expect(await dispatchBg({ type: 'trigger-download', filename: 'ok.glb', url: 'javascript:alert(1)' }))
      .toEqual({ ok: false, error: 'Unsupported download URL scheme.' });
    expect(await dispatchBg({ type: 'trigger-download', filename: 'ok.glb', url: 123 }))
      .toEqual({ ok: false, error: 'Unsupported download URL scheme.' });
    expect(await dispatchBg({ type: 'record-download', item: 'invalid' }))
      .toEqual({ ok: false, error: 'Invalid download history item.' });

    // 2. tab-model-updated: revision 2 with OLDER detectedAt replaces revision 1; stale revision 1 is dropped
    const pageUrl = 'https://www.meshy.ai/workspace';
    const sender = { tab: { id: 77, url: pageUrl } };
    expect(await dispatchBg({
      type: 'tab-model-updated',
      payload: { tabId: 77, pageUrl, revision: 1, status: 'ready', model: 'bad' },
    }, sender)).toEqual({ ok: false, error: 'Invalid model state.' });

    await dispatchBg({
      type: 'tab-model-updated',
      payload: {
        tabId: 77,
        pageUrl,
        revision: 1,
        status: 'ready',
        model: {
          id: 'model-a',
          provider: 'meshy',
          name: 'Model A',
          pageUrl,
          format: 'glb',
          detectedAt: 5000,
          size: 1111,
          previewUrl: 'https://cdn.meshy.ai/a.png',
          metadata: { meshCount: 9 },
          status: 'ready',
        },
      },
    }, sender);
    await dispatchBg({
      type: 'tab-model-updated',
      payload: {
        tabId: 77,
        pageUrl,
        revision: 2,
        status: 'ready',
        model: {
          id: 'model-b',
          provider: 'meshy',
          name: 'Model B',
          pageUrl,
          format: 'glb',
          detectedAt: 1000, // older timestamp from performance timing
          status: 'ready',
        },
      },
    }, sender);
    expect(tabStateManager.get(77)?.model?.id).toBe('model-b');

    // Delayed rev 1 must be ignored
    await dispatchBg({
      type: 'tab-model-updated',
      payload: {
        tabId: 77,
        pageUrl,
        revision: 1,
        status: 'ready',
        model: {
          id: 'model-a',
          provider: 'meshy',
          name: 'Model A',
          pageUrl,
          format: 'glb',
          detectedAt: 9999,
          status: 'ready',
        },
      },
    }, sender);
    expect(tabStateManager.get(77)?.model?.id).toBe('model-b');

    // 3. get-active-tab-state must not bleed Model B's fields onto Model C when activeModelKey differs
    mockState.browser.tabs.query.mockResolvedValueOnce([{ id: 77, url: pageUrl }]);
    mockState.browser.tabs.sendMessage.mockResolvedValueOnce({
      injected: true,
      hasDecodedGlb: true,
      hasActiveModel: true,
      activeModelKey: 'model-c',
      pendingDownload: false,
      status: 'ready',
    });
    const activeState = await dispatchBg({ type: 'get-active-tab-state' }) as { model?: { id?: string; name?: string; size?: number; previewUrl?: string } };
    expect(activeState.model?.id).toBe('model-c');
    expect(activeState.model?.name).toBe('Current 3D Model');
    expect(activeState.model?.size).toBeUndefined();
    expect(activeState.model?.previewUrl).toBeUndefined();
  });

  it('background.ts chunked transfer returns valid transferId even after creating >3 transfers', async () => {
    const { default: setupBackground } = await import('../entrypoints/background');
    if (mockState.runtimeListeners.length === 0) {
      (setupBackground as unknown as () => void)();
    }

    const largeGlb = makeMinimalGlb({
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 17 * 1024 * 1024 }],
      accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' }],
    }, new Uint8Array(17 * 1024 * 1024));
    const url = 'https://tripo-data.rg1.data.tripo3d.com/tripo-studio/task-big/model.glb';
    vi.stubGlobal('fetch', vi.fn(async () => new Response(largeGlb, { status: 200 })));

    const responses: Array<{ ok: boolean; chunked?: boolean; transferId?: string; totalChunks?: number }> = [];
    for (let i = 0; i < 4; i++) {
      responses.push(await dispatchBg({ type: 'process-model-glb', url, provider: 'tripo' }) as never);
    }
    const latest = responses.at(-1)!;
    expect(latest.ok).toBe(true);
    expect(latest.chunked).toBe(true);
    expect(await dispatchBg({ type: 'get-transfer-chunk', transferId: latest.transferId, chunkIndex: 0 }))
      .toMatchObject({ ok: true, chunkIndex: 0 });
    expect(await dispatchBg({ type: 'get-transfer-chunk', transferId: responses[0].transferId, chunkIndex: 0 }))
      .toMatchObject({ ok: false });
    expect(await dispatchBg({ type: 'get-transfer-chunk', transferId: latest.transferId, chunkIndex: 999 }))
      .toMatchObject({ ok: false });
  });

  it('convertFbxToGlb strips broken/missing texture images safely without throwing', async () => {
    const asciiFbx = `; FBX 7.4.0 project file
FBXHeaderExtension:  {
\tFBXHeaderVersion: 1003
\tFBXVersion: 7400
}
Objects:  {
\tGeometry: 100, "Geometry::Box", "Mesh" {
\t\tGeometryVersion: 124
\t\tVertices: *12 {
\t\t\ta: 0,0,0, 1,0,0, 0,1,0, 1,1,0
\t\t}
\t\tPolygonVertexIndex: *6 {
\t\t\ta: 0,1,-3, 1,3,-3
\t\t}
\t}
\tMaterial: 300, "Material::Mat", "" {
\t\tShadingModel: "Phong"
\t\tProperties70:  {
\t\t\tP: "DiffuseColor", "Color", "", "A",1,1,1
\t\t}
\t}
\tTexture: 400, "Texture::Diffuse", "" {
\t\tType: "TextureVideoClip"
\t\tFileName: "missing.png"
\t\tRelativeFilename: "missing.png"
\t}
\tModel: 200, "Model::Box", "Mesh" {
\t\tVersion: 232
\t\tProperties70:  {
\t\t}
\t}
}
Connections:  {
\tC: "OO",200,0
\tC: "OO",100,200
\tC: "OO",300,200
\tC: "OP",400,300,"DiffuseColor"
}
`;
    const bytes = new TextEncoder().encode(asciiFbx);
    const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    class MockFileReader {
      result: ArrayBuffer | null = null;
      onloadend: (() => void) | null = null;
      readAsArrayBuffer(blob: Blob) {
        void blob.arrayBuffer().then((b) => {
          this.result = b;
          this.onloadend?.();
        });
      }
    }
    vi.stubGlobal('FileReader', MockFileReader);
    vi.stubGlobal('document', {
      createElementNS: () => ({
        complete: true,
        naturalWidth: 0,
        addEventListener() {},
        removeEventListener() {},
        set src(_v: string) {},
      }),
    });
    const out = await convertFbxToGlb(buf);
    expect(validateGlb(out).valid).toBe(true);
    const parsed = parseGlbDocument(out)!;
    expect(parsed.gltf.materials?.[0]?.pbrMetallicRoughness).not.toHaveProperty('baseColorTexture');
  });

  it('formatGlbTextures protects KHR_materials_clearcoat normal/roughness maps from lossy JPEG conversion', async () => {
    const doc = new Document();
    const clearcoatExt = doc.createExtension(KHRMaterialsClearcoat);
    const buf = doc.createBuffer();
    const pos = doc.createAccessor('POSITION').setType('VEC3').setArray(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0])).setBuffer(buf);
    const pngBytes = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
      0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
      0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00,
      0x0d, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
      0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49,
      0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
    ]);
    const albedo = doc.createTexture('Albedo').setMimeType('image/png').setImage(pngBytes);
    const ccNormal = doc.createTexture('CCNormal').setMimeType('image/png').setImage(pngBytes);
    const clearcoat = clearcoatExt.createClearcoat().setClearcoatFactor(1).setClearcoatNormalTexture(ccNormal);
    const mat = doc.createMaterial('Paint').setBaseColorTexture(albedo).setExtension('KHR_materials_clearcoat', clearcoat);
    const prim = doc.createPrimitive().setAttribute('POSITION', pos).setMaterial(mat);
    doc.createScene().addChild(doc.createNode().setMesh(doc.createMesh().addPrimitive(prim)));

    const io = new WebIO().registerExtensions([KHRMaterialsClearcoat]);
    const raw = await io.writeBinary(doc);
    const glb = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);

    const jpgStub = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]);
    vi.stubGlobal('Image', class {
      src = '';
      naturalWidth = 1;
      naturalHeight = 1;
      async decode() {}
    });
    vi.stubGlobal('document', {
      createElement: () => ({
        width: 0,
        height: 0,
        getContext: () => ({ fillStyle: '', fillRect() {}, drawImage() {} }),
        toBlob: (cb: (b: Blob) => void, mime: string) => cb(new Blob([jpgStub], { type: mime })),
      }),
    });
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:tex');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    const converted = await formatGlbTextures(glb, 'jpg', 0.9);
    const outDoc = await io.readBinary(new Uint8Array(converted));
    const outMat = outDoc.getRoot().listMaterials()[0];
    expect(outMat.getBaseColorTexture()?.getMimeType()).toBe('image/jpeg');
    expect(outMat.getExtension<Clearcoat>('KHR_materials_clearcoat')?.getClearcoatNormalTexture()?.getMimeType()).toBe('image/png');
  });
});
