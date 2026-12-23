import { afterEach, describe, expect, it, vi } from 'vitest';
import { Document, WebIO } from '@gltf-transform/core';
import { EXTTextureWebP } from '@gltf-transform/extensions';
import { strToU8, zipSync } from 'fflate';
import { encodeBufferSlice } from '../src/lib/binary-message';
import { GLB_BIN_CHUNK_TYPE, GLB_JSON_CHUNK_TYPE, GLB_MAGIC, GLB_VERSION, validateGlb } from '../src/lib/glb-validator';
import { dequantize } from '../src/lib/gltf-dequantize';
import { logger } from '../src/lib/logger';
import { buildGlbFromDocument, mergeGlbAnimations, parseGlbDocument } from '../src/lib/meshy/animation-merger';
import { normalizeQuantizedPositionsInGlb } from '../src/lib/meshy/gltf-normalizer';
import { MeshyModelStore } from '../src/lib/meshy/model-state';
import { installMeshyMainWorldHook } from '../src/lib/meshy-main-world-hook';
import { meshyProvider } from '../src/lib/providers/meshy/meshy-provider';
import { tripoProvider } from '../src/lib/providers/tripo/tripo-provider';
import { TripoModelStore } from '../src/lib/providers/tripo/model-state';
import { extractPbrTextures } from '../src/lib/texture-extractor';
import { findGlbUrlsInObject, installTripoMainWorldHook } from '../src/lib/tripo-main-world-hook';
import { processTripoGlb } from '../src/lib/tripo-processing';

function makeMinimalGlb(gltf: Record<string, unknown>, bin = new Uint8Array(0)): ArrayBuffer {
  const doc = {
    asset: { version: '2.0' },
    ...(bin.byteLength > 0 ? { buffers: [{ byteLength: bin.byteLength }] } : {}),
    ...gltf,
  };
  return buildGlbFromDocument(doc as Parameters<typeof buildGlbFromDocument>[0], bin);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Regression tests for analyzed bug fixes', () => {
  it('MeshyModelStore does not serve stale Model A when switching to uncached Model B', () => {
    const store = new MeshyModelStore();
    const glbA = makeMinimalGlb({
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' }],
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 36 }],
    }, new Uint8Array(36));

    const assetA = store.acceptDecodedGlb(glbA, 'https://assets.meshy.ai/tasks/model-a');
    expect(store.current?.buffer).toBe(glbA);

    const { isNew } = store.activateCandidate({
      provider: 'meshy',
      modelKey: 'https://assets.meshy.ai/tasks/model-b',
      detectedAt: 2,
    });
    expect(isNew).toBe(true);
    expect(store.current).toBeNull();
    expect(store.isCurrentAsset(assetA)).toBe(false);
  });

  it('mergeGlbAnimations preserves base node children and filters dummy nodes in anim index space', () => {
    const baseGlb = makeMinimalGlb({
      meshes: [{ name: 'HeroMesh', primitives: [{ attributes: { POSITION: 0 } }] }],
      nodes: [
        { name: 'Armature', children: [1, 2] },
        { name: 'HeroMesh', mesh: 0 }, // base index 1 === dummy index in animGltf
        { name: 'Hips', children: [3] },
        { name: 'HairBone' }, // extra base bone missing from animGltf
      ],
      scenes: [{ nodes: [0] }],
      scene: 0,
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 36 }],
      accessors: [{ bufferView: 0, byteOffset: 0, componentType: 5126, count: 3, type: 'VEC3' }],
    }, new Uint8Array(36));

    const animGlb = makeMinimalGlb({
      meshes: [{ name: 'Armature_meshData', primitives: [{ attributes: { POSITION: 0 } }] }],
      nodes: [
        { name: 'Armature', children: [1, 2] },
        { name: 'DummyMesh', mesh: 0 }, // anim index 1
        { name: 'Hips', children: [3] },
        { name: 'ExtraAnimBone', matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 2, 0, 1] },
      ],
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 72 }],
      accessors: [
        { bufferView: 0, byteOffset: 0, componentType: 5126, count: 3, type: 'VEC3' },
        { bufferView: 0, byteOffset: 36, componentType: 5126, count: 2, type: 'SCALAR' },
        { bufferView: 0, byteOffset: 44, componentType: 5126, count: 2, type: 'VEC3' },
      ],
      animations: [
        {
          name: 'Wave',
          samplers: [{ input: 1, output: 2, interpolation: 'LINEAR' }],
          channels: [{ sampler: 0, target: { node: 2, path: 'translation' } }],
        },
      ],
    }, new Uint8Array(72));

    const res = mergeGlbAnimations(baseGlb, animGlb);
    expect(res.merged).toBe(true);
    const parsed = parseGlbDocument(res.buffer)!;
    const armature = parsed.gltf.nodes![0];
    const hips = parsed.gltf.nodes![2];
    const extraBone = parsed.gltf.nodes!.find((n) => n.name === 'ExtraAnimBone');

    // HeroMesh (base index 1) must NOT be dropped even though anim dummy mesh was index 1.
    expect(armature.children).toEqual([1, 2]);
    // HairBone (base index 3) must be preserved, and ExtraAnimBone (base index 4) appended.
    expect(hips.children).toContain(3);
    expect(hips.children).toContain(4);
    expect(extraBone?.matrix).toEqual([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 2, 0, 1]);
  });

  it('encodeBufferSlice clamps negative start/end offsets without throwing', () => {
    const buf = new Uint8Array([1, 2, 3, 4]).buffer;
    expect(encodeBufferSlice(buf, -10, 2)).toBe(Buffer.from([1, 2]).toString('base64'));
    expect(encodeBufferSlice(buf, -10, -5)).toBe('');
  });

  it('validateGlb rejects invalid byteOffset, duplicate empty BIN chunks, sparse bounds overflow, and checks mode', () => {
    const badBvOffset = makeMinimalGlb({
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      bufferViews: [{ buffer: 0, byteOffset: -4, byteLength: 12 }],
      accessors: [{ bufferView: 0, componentType: 5126, count: 1, type: 'VEC3' }],
    }, new Uint8Array(12));
    expect(validateGlb(badBvOffset).valid).toBe(false);
    expect(validateGlb(badBvOffset).reason).toContain('byteOffset');

    const badAccOffset = makeMinimalGlb({
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 12 }],
      accessors: [{ bufferView: 0, byteOffset: -4, componentType: 5126, count: 1, type: 'VEC3' }],
    }, new Uint8Array(12));
    expect(validateGlb(badAccOffset).valid).toBe(false);
    expect(validateGlb(badAccOffset).reason).toContain('byteOffset');

    const badSparse = makeMinimalGlb({
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 4 }],
      accessors: [{
        componentType: 5126,
        count: 4,
        type: 'VEC3',
        sparse: {
          count: 2,
          indices: { bufferView: 0, componentType: 5123 },
          values: { bufferView: 0 },
        },
      }],
    }, new Uint8Array(4));
    expect(validateGlb(badSparse).valid).toBe(false);
    expect(validateGlb(badSparse).reason).toContain('sparse values exceed');

    // Duplicate BIN chunks where first BIN chunk is 0 bytes.
    const jsonBytes = new TextEncoder().encode(JSON.stringify({
      asset: { version: '2.0' },
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      accessors: [{ componentType: 5126, count: 3, type: 'VEC3' }],
    }));
    const paddedJsonLen = (jsonBytes.byteLength + 3) & ~3;
    const total = 12 + 8 + paddedJsonLen + 8 + 8;
    const dupBin = new ArrayBuffer(total);
    const view = new DataView(dupBin);
    const u8 = new Uint8Array(dupBin);
    view.setUint32(0, GLB_MAGIC, true);
    view.setUint32(4, GLB_VERSION, true);
    view.setUint32(8, total, true);
    view.setUint32(12, paddedJsonLen, true);
    view.setUint32(16, GLB_JSON_CHUNK_TYPE, true);
    u8.fill(0x20, 20, 20 + paddedJsonLen);
    u8.set(jsonBytes, 20);
    view.setUint32(20 + paddedJsonLen, 0, true);
    view.setUint32(24 + paddedJsonLen, GLB_BIN_CHUNK_TYPE, true);
    view.setUint32(28 + paddedJsonLen, 0, true);
    view.setUint32(32 + paddedJsonLen, GLB_BIN_CHUNK_TYPE, true);
    expect(validateGlb(dupBin).valid).toBe(false);
    expect(validateGlb(dupBin).reason).toContain('more than one BIN chunk');

    // POINTS mode must report 0 triangles; TRIANGLE_STRIP mode with 5 indices reports 3 triangles.
    const pointsGlb = makeMinimalGlb({
      meshes: [{ primitives: [{ mode: 0, attributes: { POSITION: 0 }, indices: 1 }] }],
      accessors: [
        { componentType: 5126, count: 6, type: 'VEC3' },
        { componentType: 5123, count: 6, type: 'SCALAR' },
      ],
    });
    expect(validateGlb(pointsGlb).metadata?.triangleCount).toBeUndefined();

    const stripGlb = makeMinimalGlb({
      meshes: [{ primitives: [{ mode: 5, attributes: { POSITION: 0 }, indices: 1 }] }],
      accessors: [
        { componentType: 5126, count: 5, type: 'VEC3' },
        { componentType: 5123, count: 5, type: 'SCALAR' },
      ],
    });
    expect(validateGlb(stripGlb).metadata?.triangleCount).toBe(3);
  });

  it('normalizeQuantizedPositionsInGlb avoids null min/max for empty accessors and checks JOINTS_N', () => {
    const emptyQuantized = makeMinimalGlb({
      extensionsUsed: ['KHR_mesh_quantization'],
      extensionsRequired: ['KHR_mesh_quantization'],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 8 }],
      accessors: [{ bufferView: 0, componentType: 5123, normalized: true, count: 0, type: 'VEC3' }],
    }, new Uint8Array(8));

    const normalized = normalizeQuantizedPositionsInGlb(emptyQuantized);
    const parsed = parseGlbDocument(normalized)!;
    expect(parsed.gltf.accessors![0].min).toBeUndefined();
    expect(parsed.gltf.accessors![0].max).toBeUndefined();
    expect(validateGlb(normalized).valid).toBe(true);

    // JOINTS_2 with signed byte (5120) still requires KHR_mesh_quantization.
    const joints2Glb = makeMinimalGlb({
      extensionsUsed: ['KHR_mesh_quantization'],
      extensionsRequired: ['KHR_mesh_quantization'],
      meshes: [{ primitives: [{ attributes: { POSITION: 0, JOINTS_2: 1 } }] }],
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 16 }],
      accessors: [
        { bufferView: 0, byteOffset: 0, componentType: 5123, normalized: true, count: 1, type: 'VEC3' },
        { bufferView: 0, byteOffset: 8, componentType: 5120, count: 1, type: 'VEC4' },
      ],
    }, new Uint8Array(16));
    const normalizedJoints2 = normalizeQuantizedPositionsInGlb(joints2Glb);
    const parsedJoints2 = parseGlbDocument(normalizedJoints2)!;
    expect(parsedJoints2.gltf.extensionsRequired).toContain('KHR_mesh_quantization');
  });

  it('dequantize processes shared accessors only once', async () => {
    const doc = new Document();
    const buf = doc.createBuffer();
    const sharedPos = doc.createAccessor('POSITION')
      .setType('VEC3')
      .setArray(new Uint16Array([0, 32767, 65535]))
      .setNormalized(true)
      .setBuffer(buf);
    const setArraySpy = vi.spyOn(sharedPos, 'setArray');
    const prim1 = doc.createPrimitive().setAttribute('POSITION', sharedPos);
    const prim2 = doc.createPrimitive().setAttribute('POSITION', sharedPos);
    const mesh = doc.createMesh().addPrimitive(prim1).addPrimitive(prim2);
    doc.createScene().addChild(doc.createNode().setMesh(mesh));

    await doc.transform(dequantize());
    expect(setArraySpy).toHaveBeenCalledTimes(1);
    expect(sharedPos.getComponentType()).toBe(5126);
    expect(sharedPos.getNormalized()).toBe(false);
  });

  it('extractPbrTextures supports EXT_texture_webp and falls back when modelName is empty', async () => {
    const doc = new Document();
    doc.createExtension(EXTTextureWebP).setRequired(true);
    const buf = doc.createBuffer();
    const pos = doc.createAccessor('POSITION')
      .setType('VEC3')
      .setArray(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]))
      .setBuffer(buf);
    const webpBytes = new Uint8Array([
      0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00,
      0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
    ]);
    const tex = doc.createTexture('WebPAlbedo').setMimeType('image/webp').setImage(webpBytes);
    const mat = doc.createMaterial('Mat').setBaseColorTexture(tex);
    const prim = doc.createPrimitive().setAttribute('POSITION', pos).setMaterial(mat);
    doc.createScene().addChild(doc.createNode().setMesh(doc.createMesh().addPrimitive(prim)));

    const io = new WebIO().registerExtensions([EXTTextureWebP]);
    const glbBytes = await io.writeBinary(doc);
    const glbBuffer = glbBytes.buffer.slice(glbBytes.byteOffset, glbBytes.byteOffset + glbBytes.byteLength);

    const extracted = await extractPbrTextures(glbBuffer, '.glb');
    expect(extracted.filename).toBe('model_pbr_textures.zip');
    expect(extracted.textureCount).toBe(1);
    expect(extracted.extractedFiles[0]).toMatch(/^model_albedo_baseColor\.webp$/);
  });

  it('TripoModelStore preserves existing previewUrl and metadata on undefined updates', () => {
    const store = new TripoModelStore();
    const url = 'https://tripo-data.rg1.data.tripo3d.com/tripo-studio/task-1/model.glb';
    store.consider({
      url,
      detectedAt: 1,
      source: 'network',
      previewUrl: 'https://cdn.example.com/thumb.webp',
      metadata: { meshCount: 2 },
    });
    store.consider({
      url,
      detectedAt: 2,
      source: 'network',
      previewUrl: undefined,
      metadata: undefined,
    });
    expect(store.active?.previewUrl).toBe('https://cdn.example.com/thumb.webp');
    expect(store.active?.metadata).toEqual({ meshCount: 2 });
  });

  it('tripo-main-world-hook ignores 404 responses, handles cyclic objects, and deduplicates reused XHR listeners', async () => {
    const cyclic: Record<string, unknown> = { model: 'https://studio.tripo3d.ai/assets/a.glb' };
    cyclic.self = cyclic;
    expect(findGlbUrlsInObject(cyclic, 'https://studio.tripo3d.ai/')).toEqual(['https://studio.tripo3d.ai/assets/a.glb']);

    class XhrMock extends EventTarget {
      status = 200;
      responseURL = '';
      responseType = '';
      response: unknown = null;
      responseText = '';
      getResponseHeader() { return null; }
      open() {}
    }
    const messages: Array<{ type: string; payload?: Record<string, unknown> }> = [];
    const win = {
      location: { href: 'https://studio.tripo3d.ai/workspace', origin: 'https://studio.tripo3d.ai' },
      fetch: async (_url: string) => new Response('Not Found', { status: 404 }),
      postMessage: (message: { type: string; payload?: Record<string, unknown> }) => messages.push(message),
      addEventListener: () => {},
    };
    vi.stubGlobal('window', win);
    vi.stubGlobal('history', { pushState() {}, replaceState() {} });
    vi.stubGlobal('XMLHttpRequest', XhrMock);
    installTripoMainWorldHook();

    await win.fetch('/assets/missing.glb');
    await Promise.resolve();
    expect(messages.filter((m) => m.type === 'tripo-glb-url-detected')).toHaveLength(0);

    const xhr = new XhrMock();
    xhr.open();
    xhr.open();
    xhr.responseURL = 'https://tripo-data.rg1.data.tripo3d.com/tripo-studio/t1/model.glb';
    xhr.status = 404;
    xhr.dispatchEvent(new Event('load'));
    expect(messages.filter((m) => m.type === 'tripo-glb-url-detected')).toHaveLength(0);

    xhr.status = 200;
    xhr.dispatchEvent(new Event('load'));
    expect(messages.filter((m) => m.type === 'tripo-glb-url-detected')).toHaveLength(1);
  });

  it('meshy-main-world-hook deduplicates binary fetch glb-ready and rolls back thrown worker requests', async () => {
    class WorkerMock extends EventTarget {
      shouldThrow = false;
      postMessage(_message: unknown) {
        if (this.shouldThrow) throw new Error('detach failed');
      }
      override addEventListener(...args: Parameters<EventTarget['addEventListener']>) { super.addEventListener(...args); }
    }
    class XhrMock extends EventTarget {
      status = 200;
      responseURL = '';
      responseType = '';
      response: unknown = null;
      responseText = '';
      getResponseHeader() { return null; }
      open() {}
    }
    const glbBytes = makeMinimalGlb({
      meshes: [{ name: 'Hero', primitives: [{ attributes: { POSITION: 0 } }] }],
      accessors: [{ componentType: 5126, count: 3, type: 'VEC3' }],
    });
    const messages: Array<{ type: string; payload?: Record<string, unknown> }> = [];
    const win = {
      location: { href: 'https://www.meshy.ai/workspace', origin: 'https://www.meshy.ai' },
      Worker: WorkerMock,
      fetch: async (_url: string) => new Response(glbBytes, { status: 200 }),
      postMessage: (message: { type: string; payload?: Record<string, unknown> }) => messages.push(message),
      addEventListener: () => {},
    };
    vi.stubGlobal('window', win);
    vi.stubGlobal('history', { pushState() {}, replaceState() {} });
    vi.stubGlobal('XMLHttpRequest', XhrMock);
    installMeshyMainWorldHook();

    await win.fetch('https://cdn.meshy.ai/task/one/model.glb');
    await vi.waitFor(() => expect(messages.filter((m) => m.type === 'glb-ready')).toHaveLength(1));
    await Promise.resolve();
    expect(messages.filter((m) => m.type === 'glb-ready')).toHaveLength(1);

    const worker = new win.Worker();
    worker.shouldThrow = true;
    (new XhrMock().open as Function)('GET', 'https://cdn.meshy.ai/task/bad/model.glb');
    expect(() => worker.postMessage({ id: 'bad-req' })).toThrow('detach failed');

    (new XhrMock().open as Function)('GET', 'https://cdn.meshy.ai/task/good/model.glb');
    worker.shouldThrow = false;
    worker.postMessage({ id: 'good-req' });
    worker.dispatchEvent(new MessageEvent('message', { data: glbBytes }));
    expect(messages.filter((m) => m.type === 'glb-ready').at(-1)?.payload?.modelKey).toBe('https://cdn.meshy.ai/task/good');
  });

  it('logger handles circular objects safely and providers reject non-http(s) URLs', () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const circular: Record<string, unknown> = { name: 'node' };
    circular.self = circular;
    expect(() => logger.error('Test', circular)).not.toThrow();
    expect(errSpy).toHaveBeenCalledWith('[PolyFetch 3D][Test]', { name: 'node', self: '[Circular]' });

    expect(tripoProvider.matchesUrl('ftp://tripo3d.ai/model.glb')).toBe(false);
    expect(tripoProvider.isModelAsset('ftp://tripo3d.ai/model.glb')).toBe(false);
    expect(meshyProvider.matchesUrl('ftp://meshy.ai/workspace')).toBe(false);
    expect(meshyProvider.isModelAsset('file:///tmp/model.glb')).toBe(false);
  });

  it('mergeGlbAnimations does not copy mismatched inverseBindMatrices onto existing skin', () => {
    const baseGlb = makeMinimalGlb({
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      nodes: [{ name: 'Hips' }, { name: 'Spine' }, { name: 'Chest' }],
      skins: [{ name: 'Armature', joints: [0, 1, 2] }],
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 36 }],
      accessors: [{ bufferView: 0, byteOffset: 0, componentType: 5126, count: 3, type: 'VEC3' }],
    }, new Uint8Array(36));

    const animGlb = makeMinimalGlb({
      nodes: [{ name: 'Hips' }, { name: 'Spine' }],
      skins: [{ name: 'Armature', joints: [0, 1], inverseBindMatrices: 0 }],
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 160 }],
      accessors: [
        { bufferView: 0, byteOffset: 0, componentType: 5126, count: 2, type: 'MAT4' },
        { bufferView: 0, byteOffset: 128, componentType: 5126, count: 2, type: 'SCALAR' },
        { bufferView: 0, byteOffset: 136, componentType: 5126, count: 2, type: 'VEC3' },
      ],
      animations: [
        {
          name: 'Idle',
          samplers: [{ input: 1, output: 2, interpolation: 'LINEAR' }],
          channels: [{ sampler: 0, target: { node: 0, path: 'translation' } }],
        },
      ],
    }, new Uint8Array(160));

    const res = mergeGlbAnimations(baseGlb, animGlb);
    expect(res.merged).toBe(true);
    const parsed = parseGlbDocument(res.buffer)!;
    expect(parsed.gltf.skins![0].joints).toEqual([0, 1, 2]);
    expect(parsed.gltf.skins![0].inverseBindMatrices).toBeUndefined();
  });

  it('processTripoGlb extracts FBX from ZIP and rejects empty/non-model ZIP archives', async () => {
    const asciiFbx = '; FBX 7.4.0 project file\nObjects: {}\n';
    const fbxZip = zipSync({ 'model.fbx': strToU8(asciiFbx) });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(fbxZip, { status: 200 }))
      .mockResolvedValueOnce(new Response(zipSync({ 'readme.txt': strToU8('no model') }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const url = 'https://tripo-data.rg1.data.tripo3d.com/tripo-studio/task-1/model.glb';
    const result = await processTripoGlb(url, 'ZipFbx', 'tripo');
    expect(result.format).toBe('fbx');
    expect(result.filename).toBe('ZipFbx_tripo.fbx');

    await expect(processTripoGlb(url, 'EmptyZip', 'tripo')).rejects.toThrow(
      'ZIP archive does not contain a .glb or .fbx model file.',
    );
  });
});
