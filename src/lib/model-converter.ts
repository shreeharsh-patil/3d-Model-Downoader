import { MeshBasicMaterial, MeshStandardMaterial } from 'three';
import type { ExportFormat } from './types';
import { logger } from './logger';

export interface ConvertedModel {
  buffer: ArrayBuffer;
  extension: string;
  mimeType: string;
  byteLength: number;
}

export const FORMAT_MIME_TYPES: Record<ExportFormat, string> = {
  glb: 'model/gltf-binary',
  fbx: 'application/octet-stream',
  stl: 'model/stl',
  obj: 'model/obj',
  usdz: 'model/vnd.usdz+zip',
  textures: 'application/zip',
};

export const FORMAT_LABELS: Record<ExportFormat, { label: string; description: string }> = {
  glb: {
    label: 'GLB',
    description: 'Universal glTF 2.0 binary container with full materials, textures, and animations.',
  },
  fbx: {
    label: 'FBX',
    description: 'Original Autodesk FBX file preserving quad topology, rigging, and embedded textures.',
  },
  stl: {
    label: 'STL',
    description: 'Binary stereolithography mesh optimized for 3D printing slicing (Cura, Prusa, Bambu).',
  },
  obj: {
    label: 'OBJ',
    description: 'Wavefront OBJ geometry with vertex positions, normals, and UV coordinates.',
  },
  usdz: {
    label: 'USDZ',
    description: 'Universal Scene Description package for Apple AR Quick Look and iOS preview.',
  },
  textures: {
    label: 'ZIP',
    description: 'PBR Texture pack (.zip) extracting Albedo, Normal, Roughness, and Metallic maps.',
  },
};

const TEXTURE_SLOTS = [
  'map',
  'normalMap',
  'roughnessMap',
  'metalnessMap',
  'emissiveMap',
  'aoMap',
  'bumpMap',
  'alphaMap',
] as const;

async function waitForObjectTextures(root: { traverse: (cb: (child: unknown) => void) => void }): Promise<void> {
  const waits: Promise<void>[] = [];
  const seen = new Set<unknown>();

  root.traverse((child: unknown) => {
    const matOrList = (child as { material?: unknown }).material;
    const materials = Array.isArray(matOrList) ? matOrList : matOrList ? [matOrList] : [];
    for (const mat of materials) {
      if (!mat || typeof mat !== 'object') continue;
      for (const slot of TEXTURE_SLOTS) {
        const tex = (mat as Record<string, unknown>)[slot] as { image?: unknown } | undefined;
        const img = tex?.image as { complete?: boolean; addEventListener?: Function; removeEventListener?: Function } | undefined;
        if (!img || seen.has(img) || img.complete !== false || typeof img.addEventListener !== 'function') continue;
        seen.add(img);
        waits.push(
          new Promise<void>((resolve) => {
            const done = () => {
              window.clearTimeout(timer);
              img.removeEventListener?.('load', done);
              img.removeEventListener?.('error', done);
              resolve();
            };
            const timer = window.setTimeout(done, 5000);
            img.addEventListener?.('load', done, { once: true });
            img.addEventListener?.('error', done, { once: true });
          }),
        );
      }
    }
  });

  if (waits.length > 0) {
    await Promise.all(waits);
  }
}

function collectBlobTextureUrls(root: { traverse: (cb: (child: unknown) => void) => void }): string[] {
  const urls = new Set<string>();
  root.traverse((child: unknown) => {
    const matOrList = (child as { material?: unknown }).material;
    const materials = Array.isArray(matOrList) ? matOrList : matOrList ? [matOrList] : [];
    for (const mat of materials) {
      if (!mat || typeof mat !== 'object') continue;
      for (const slot of TEXTURE_SLOTS) {
        const tex = (mat as Record<string, unknown>)[slot] as { image?: { src?: unknown } } | undefined;
        if (typeof tex?.image?.src === 'string' && tex.image.src.startsWith('blob:')) {
          urls.add(tex.image.src);
        }
      }
    }
  });
  return [...urls];
}

function getUsableTexture(tex: unknown): unknown {
  if (!tex || typeof tex !== 'object') return null;
  const img = (tex as { image?: { complete?: boolean; naturalWidth?: number; width?: number } | null }).image;
  if (img == null) return null;
  if (img.complete === false) return null;
  if (img.complete === true && typeof img.naturalWidth === 'number' && img.naturalWidth === 0) {
    return null;
  }
  if (typeof img.width === 'number' && img.width === 0 && typeof img.naturalWidth !== 'number') {
    return null;
  }
  return tex;
}

function convertLegacyMaterialsToStandard(
  root: { traverse: (cb: (child: unknown) => void) => void },
  MeshStandardMaterialCtor: new (params: Record<string, unknown>) => unknown,
  MeshBasicMaterialCtor: new (params: Record<string, unknown>) => unknown,
): void {
  const convertedStandard = new Map<object, unknown>();
  const convertedBasic = new Map<object, unknown>();

  const isGltfSupportedMaterial = (record: Record<string, unknown>): boolean =>
    record.isMeshStandardMaterial === true || record.isMeshBasicMaterial === true;

  const stripBrokenTextures = (record: Record<string, unknown>): void => {
    for (const slot of TEXTURE_SLOTS) {
      if (record[slot] && !getUsableTexture(record[slot])) {
        record[slot] = null;
      }
    }
  };

  const toStandard = (mat: unknown): unknown => {
    if (!mat || typeof mat !== 'object') return mat;
    const record = mat as Record<string, unknown>;
    if (isGltfSupportedMaterial(record)) {
      stripBrokenTextures(record);
      return mat;
    }
    if (convertedStandard.has(record)) {
      return convertedStandard.get(record);
    }

    const roughnessMap = getUsableTexture(record.roughnessMap);
    const metalnessMap = getUsableTexture(record.metalnessMap);
    const hasRoughnessMap = Boolean(roughnessMap);
    const shininess = typeof record.shininess === 'number' && Number.isFinite(record.shininess)
      ? Math.max(0, record.shininess)
      : undefined;
    const roughness = hasRoughnessMap
      ? 1
      : shininess !== undefined
        ? Math.min(1, Math.max(0.05, Math.sqrt(2 / (shininess + 2))))
        : 0.85;

    const params: Record<string, unknown> = {
      name: typeof record.name === 'string' ? record.name : '',
      color: record.color,
      map: getUsableTexture(record.map),
      normalMap: getUsableTexture(record.normalMap),
      normalScale: record.normalScale,
      bumpMap: getUsableTexture(record.bumpMap),
      bumpScale: typeof record.bumpScale === 'number' ? record.bumpScale : 1,
      aoMap: getUsableTexture(record.aoMap),
      aoMapIntensity: typeof record.aoMapIntensity === 'number' ? record.aoMapIntensity : 1,
      emissive: record.emissive,
      emissiveMap: getUsableTexture(record.emissiveMap),
      emissiveIntensity: typeof record.emissiveIntensity === 'number' ? record.emissiveIntensity : 1,
      alphaMap: getUsableTexture(record.alphaMap),
      alphaTest: typeof record.alphaTest === 'number' ? record.alphaTest : 0,
      transparent: Boolean(record.transparent),
      opacity: typeof record.opacity === 'number' ? record.opacity : 1,
      side: record.side,
      vertexColors: Boolean(record.vertexColors),
      roughness,
      roughnessMap,
      metalness: metalnessMap ? 1 : 0,
      metalnessMap,
    };

    // Drop undefined keys so Three.js uses its defaults cleanly.
    for (const key of Object.keys(params)) {
      if (params[key] === undefined) delete params[key];
    }

    const standardMat = new MeshStandardMaterialCtor(params);
    convertedStandard.set(record, standardMat);
    return standardMat;
  };

  const toBasic = (mat: unknown): unknown => {
    if (!mat || typeof mat !== 'object') return mat;
    const record = mat as Record<string, unknown>;
    if (isGltfSupportedMaterial(record)) {
      stripBrokenTextures(record);
      return mat;
    }
    if (convertedBasic.has(record)) {
      return convertedBasic.get(record);
    }

    const params: Record<string, unknown> = {
      name: typeof record.name === 'string' ? record.name : '',
      color: record.color,
      map: getUsableTexture(record.map),
      alphaMap: getUsableTexture(record.alphaMap),
      alphaTest: typeof record.alphaTest === 'number' ? record.alphaTest : 0,
      transparent: Boolean(record.transparent),
      opacity: typeof record.opacity === 'number' ? record.opacity : 1,
      side: record.side,
      vertexColors: Boolean(record.vertexColors),
    };

    for (const key of Object.keys(params)) {
      if (params[key] === undefined) delete params[key];
    }

    const basicMat = new MeshBasicMaterialCtor(params);
    convertedBasic.set(record, basicMat);
    return basicMat;
  };

  root.traverse((child: unknown) => {
    const obj = child as { isMesh?: boolean; isLine?: boolean; isPoints?: boolean; material?: unknown };
    if (!obj.material) return;
    if (obj.isMesh) {
      obj.material = Array.isArray(obj.material)
        ? obj.material.map(toStandard)
        : toStandard(obj.material);
    } else if (obj.isLine || obj.isPoints) {
      obj.material = Array.isArray(obj.material)
        ? obj.material.map(toBasic)
        : toBasic(obj.material);
    }
  });
}

export async function convertFbxToGlb(fbxBuffer: ArrayBuffer): Promise<ArrayBuffer> {
  logger.info('ModelConverter', `Converting FBX to GLB (${fbxBuffer.byteLength} bytes)...`);
  if (typeof globalThis.self === 'undefined') {
    (globalThis as unknown as { self: typeof globalThis }).self = globalThis;
  }

  const [{ FBXLoader }, { GLTFExporter }] = await Promise.all([
    import('three/examples/jsm/loaders/FBXLoader.js'),
    import('three/examples/jsm/exporters/GLTFExporter.js'),
  ]);
  const loader = new FBXLoader();
  const group = loader.parse(fbxBuffer.slice(0), '');
  const blobUrls = collectBlobTextureUrls(group);
  try {
    if (typeof window !== 'undefined') {
      await waitForObjectTextures(group);
    }
    convertLegacyMaterialsToStandard(
      group,
      MeshStandardMaterial as unknown as new (params: Record<string, unknown>) => unknown,
      MeshBasicMaterial as unknown as new (params: Record<string, unknown>) => unknown,
    );

    const exporter = new GLTFExporter();
    const result = await exporter.parseAsync(group, { binary: true });
    if (!(result instanceof ArrayBuffer)) {
      throw new Error('GLTFExporter did not produce a binary GLB buffer.');
    }
    logger.info('ModelConverter', `Successfully converted FBX to GLB (${result.byteLength} bytes)`);
    return result;
  } finally {
    if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      for (const blobUrl of blobUrls) {
        URL.revokeObjectURL(blobUrl);
      }
    }
  }
}

function toArrayBuffer(view: ArrayBufferView): ArrayBuffer {
  const copy = new Uint8Array(view.byteLength);
  copy.set(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
  return copy.buffer;
}

export async function convertModel(
  glbBuffer: ArrayBuffer,
  targetFormat: ExportFormat = 'glb',
  modelName: string = 'model',
): Promise<ConvertedModel> {
  if (targetFormat === 'glb') {
    return {
      buffer: glbBuffer,
      extension: 'glb',
      mimeType: FORMAT_MIME_TYPES.glb,
      byteLength: glbBuffer.byteLength,
    };
  }

  if (targetFormat === 'fbx') {
    const head = new TextDecoder('latin1').decode(new Uint8Array(glbBuffer, 0, Math.min(glbBuffer.byteLength, 64)));
    if (!head.startsWith('Kaydara FBX Binary') && !/^(?:\xef\xbb\xbf|\uFEFF)?\s*;\s*FBX\b/i.test(head)) {
      throw new Error('Cannot export a non-FBX source buffer as FBX.');
    }
    return {
      buffer: glbBuffer,
      extension: 'fbx',
      mimeType: FORMAT_MIME_TYPES.fbx,
      byteLength: glbBuffer.byteLength,
    };
  }

  if (targetFormat === 'textures') {
    const { extractPbrTextures } = await import('./texture-extractor');
    const zipResult = await extractPbrTextures(glbBuffer, modelName);
    return {
      buffer: zipResult.buffer,
      extension: 'zip',
      mimeType: FORMAT_MIME_TYPES.textures,
      byteLength: zipResult.buffer.byteLength,
    };
  }

  logger.info('ModelConverter', `Converting GLB to ${targetFormat.toUpperCase()} (${glbBuffer.byteLength} bytes)...`);

  // Ensure globalThis.self is defined for Three.js loaders in various JS environments
  if (typeof globalThis.self === 'undefined') {
    (globalThis as unknown as { self: typeof globalThis }).self = globalThis;
  }

  try {
    const { GLTFLoader } = await import('three/examples/jsm/loaders/GLTFLoader.js');
    const loader = new GLTFLoader();

    const gltf = await loader.parseAsync(
      glbBuffer.slice(0),
      '',
    );

    const scene = gltf.scene || gltf.scenes?.[0];
    if (!scene) {
      throw new Error('Failed to parse 3D scene from GLB container.');
    }

    // Ensure all meshes have computed vertex normals for clean STL / OBJ / USDZ export
    scene.traverse((child: unknown) => {
      const obj = child as { isMesh?: boolean; geometry?: { attributes?: Record<string, unknown>; computeVertexNormals: () => void } };
      if (obj.isMesh && obj.geometry?.attributes?.position && !obj.geometry.attributes.normal) {
        obj.geometry.computeVertexNormals();
      }
    });

    if (targetFormat === 'stl') {
      const { STLExporter } = await import('three/examples/jsm/exporters/STLExporter.js');
      const exporter = new STLExporter();
      const stlResult = exporter.parse(scene, { binary: true }) as DataView;
      const buffer = toArrayBuffer(stlResult);

      logger.info('ModelConverter', `Successfully converted to binary STL (${buffer.byteLength} bytes)`);
      return {
        buffer,
        extension: 'stl',
        mimeType: FORMAT_MIME_TYPES.stl,
        byteLength: buffer.byteLength,
      };
    }

    if (targetFormat === 'obj') {
      const { OBJExporter } = await import('three/examples/jsm/exporters/OBJExporter.js');
      const exporter = new OBJExporter();
      const objString = exporter.parse(scene);
      const encoded = new TextEncoder().encode(objString);
      const buffer = toArrayBuffer(encoded);

      logger.info('ModelConverter', `Successfully converted to Wavefront OBJ (${buffer.byteLength} bytes)`);
      return {
        buffer,
        extension: 'obj',
        mimeType: FORMAT_MIME_TYPES.obj,
        byteLength: buffer.byteLength,
      };
    }

    if (targetFormat === 'usdz') {
      const { USDZExporter } = await import('three/examples/jsm/exporters/USDZExporter.js');
      const exporter = new USDZExporter();
      const usdzBytes = (await exporter.parseAsync(scene, {
        quickLookCompatible: true,
        maxTextureSize: 2048,
      })) as Uint8Array;

      const buffer = toArrayBuffer(usdzBytes);

      logger.info('ModelConverter', `Successfully converted to USDZ package (${buffer.byteLength} bytes)`);
      return {
        buffer,
        extension: 'usdz',
        mimeType: FORMAT_MIME_TYPES.usdz,
        byteLength: buffer.byteLength,
      };
    }
  } catch (error) {
    logger.error('ModelConverter', `Failed to convert model to ${targetFormat}`, error);
    throw new Error(
      `Failed to convert 3D model to ${targetFormat.toUpperCase()}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  throw new Error(`Unsupported export format: ${targetFormat}`);
}
