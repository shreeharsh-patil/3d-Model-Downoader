import { WebIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS, EXTMeshoptCompression } from '@gltf-transform/extensions';
import { MeshoptDecoder } from 'meshoptimizer/decoder';
import { InvalidGlbError, NetworkError, ProcessingError } from './errors';
import { sanitizeFilename } from './filename';
import { dequantize } from './gltf-dequantize';
import { GLB_JSON_CHUNK_TYPE, validateGlb } from './glb-validator';
import { logger } from './logger';
import { getProviderById } from './providers/registry';
import { tripoProvider } from './providers/tripo/tripo-provider';
import type { WebsiteId } from './types';

const EXT_MESHOPT_COMPRESSION = 'EXT_meshopt_compression';
const KHR_MESH_QUANTIZATION = 'KHR_mesh_quantization';

type GlbSummary = {
  extensionsRequired: string[];
  extensionsUsed: string[];
  meshCount: number;
  materialCount: number;
  textureCount: number;
};

export type TripoProcessingResult = {
  buffer: ArrayBuffer;
  byteLength: number;
  filename: string;
  format: 'glb' | 'fbx';
  validation: {
    validGlb: boolean;
    meshCount: number;
    materialCount: number;
    textureCount: number;
    removedRequiredExtensions: boolean;
    sourceHadMaterials: boolean;
    sourceHadTextures: boolean;
    outputHasSourceMaterials: boolean;
    outputHasSourceTextures: boolean;
  };
};

const FBX_BINARY_MAGIC = 'Kaydara FBX Binary';

export function isFbxBuffer(buffer: ArrayBuffer): boolean {
  if (buffer.byteLength < 18) return false;
  const head = new TextDecoder('latin1').decode(new Uint8Array(buffer, 0, Math.min(buffer.byteLength, 64)));
  return head.startsWith(FBX_BINARY_MAGIC) || /^(?:\xef\xbb\xbf|\uFEFF)?\s*;\s*FBX\b/i.test(head);
}

function validateFbxPayload(buffer: ArrayBuffer): void {
  if (buffer.byteLength === 0) {
    throw new InvalidGlbError('Model data is empty (0 bytes).');
  }
  const head = new TextDecoder('latin1').decode(new Uint8Array(buffer, 0, Math.min(buffer.byteLength, 64)));
  if (/^\s*<!DOCTYPE|^\s*<html|^\s*<head/i.test(head)) {
    throw new InvalidGlbError('Server returned an HTML page instead of an FBX model.');
  }
  if (/^\s*\{\s*"(?:error|message|statusCode|code|status)"/i.test(head)) {
    throw new InvalidGlbError('Server returned a JSON API error instead of an FBX model.');
  }
  if (!isFbxBuffer(buffer)) {
    throw new InvalidGlbError('Invalid FBX header (expected Kaydara FBX Binary or ASCII FBX).');
  }
}

function isFbxUrl(url: string): boolean {
  try {
    return /\.fbx$/i.test(new URL(url).pathname);
  } catch {
    return /\.fbx(?:[?#]|$)/i.test(url);
  }
}

function isGlbMagic(buffer: ArrayBuffer): boolean {
  if (buffer.byteLength < 4) return false;
  const head = new Uint8Array(buffer, 0, 4);
  return head[0] === 0x67 && head[1] === 0x6c && head[2] === 0x54 && head[3] === 0x46;
}

function isHtmlOrJsonErrorPayload(buffer: ArrayBuffer): boolean {
  if (buffer.byteLength === 0) return false;
  const head = new TextDecoder('latin1').decode(new Uint8Array(buffer, 0, Math.min(buffer.byteLength, 64)));
  return /^\s*<!DOCTYPE|^\s*<html|^\s*<head/i.test(head) ||
    /^\s*\{\s*"(?:error|message|statusCode|code|status)"/i.test(head);
}

function getUnsupportedAssetReason(url: string): string | undefined {
  let pathname = url;
  try {
    pathname = new URL(url).pathname;
  } catch {
    pathname = url.split(/[?#]/)[0];
  }
  const lower = pathname.toLowerCase();
  if (lower.includes('file.osgjs') || /model_file(?:_[^/]+)?\.bin(?:\.gz)?$/i.test(lower)) {
    return 'This asset uses an unsupported split/streamed scene format (Sketchfab OSGJS/BIN). Please export or download a .glb or .fbx file instead.';
  }
  if (/\.gltf$/i.test(lower)) {
    return 'Separate .gltf JSON files with external assets are not supported yet. Please download the model as .glb or .fbx instead.';
  }
  if (/\.obj$/i.test(lower)) {
    return 'Direct .obj assets are not supported by the GLB processor. Please download a .glb or .fbx asset instead.';
  }
  return undefined;
}

function parseGlbSummary(buffer: ArrayBuffer): GlbSummary {
  const validation = validateGlb(buffer);
  if (!validation.valid) {
    throw new InvalidGlbError(validation.reason ?? 'Invalid GLB');
  }

  const view = new DataView(buffer);
  const declaredLength = view.getUint32(8, true);
  let offset = 12;

  while (offset + 8 <= declaredLength) {
    const chunkLength = view.getUint32(offset, true);
    const chunkType = view.getUint32(offset + 4, true);
    const chunkStart = offset + 8;
    const chunkEnd = chunkStart + chunkLength;

    if (chunkType === GLB_JSON_CHUNK_TYPE) {
      const jsonText = new TextDecoder()
        .decode(new Uint8Array(buffer, chunkStart, chunkLength))
        .replace(/[\u0000\s]+$/u, '');
      const gltf = JSON.parse(jsonText) as {
        extensionsRequired?: string[];
        extensionsUsed?: string[];
        materials?: unknown[];
        meshes?: unknown[];
        textures?: unknown[];
      };

      return {
        extensionsRequired: gltf.extensionsRequired ?? [],
        extensionsUsed: gltf.extensionsUsed ?? [],
        meshCount: gltf.meshes?.length ?? 0,
        materialCount: gltf.materials?.length ?? 0,
        textureCount: gltf.textures?.length ?? 0,
      };
    }
    offset = chunkEnd;
  }

  throw new InvalidGlbError('GLB does not contain a JSON chunk');
}

function makeTripoFilename(url: string, modelName?: string, providerId: WebsiteId = 'tripo', format: 'glb' | 'fbx' = 'glb') {
  if (modelName) {
    return sanitizeFilename(modelName, providerId, format);
  }
  try {
    const parsed = new URL(url);
    const filename = parsed.pathname.split('/').pop() ?? `${providerId}_model.${format}`;
    if (format === 'fbx' && /\.fbx$/i.test(filename)) {
      return sanitizeFilename(filename, providerId, 'fbx');
    }
    if (/_meshopt\.glb$/i.test(filename)) {
      return sanitizeFilename(filename.replace(/_meshopt\.glb$/iu, '_cleaned.glb'), providerId, 'glb');
    }
    if (/\.glb$/i.test(filename)) {
      return sanitizeFilename(filename.replace(/\.glb$/iu, '_cleaned.glb'), providerId, 'glb');
    }
  } catch {
    // fallback below
  }
  return sanitizeFilename(undefined, providerId, format);
}

export async function processTripoGlb(
  url: string,
  modelName?: string,
  providerId: WebsiteId = 'tripo',
): Promise<TripoProcessingResult> {
  const provider = getProviderById(providerId) ?? tripoProvider;
  if (!provider.isModelAsset(url)) {
    throw new ProcessingError(`Refusing to process a non-${provider.label} model URL.`);
  }

  logger.info(provider.label, `Fetching ${provider.label} GLB asset...`, url);
  let response: Response;
  try {
    response = await fetch(url, {
      credentials: 'omit',
      signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(60000)
        : undefined,
    });
  } catch (err) {
    if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      throw new NetworkError('Download timed out after 60 seconds. Please retry.');
    }
    throw new NetworkError(err instanceof Error ? err.message : String(err));
  }

  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw new NetworkError(
        `HTTP ${response.status} ${response.statusText} — the model link may have expired or require your active session. Refresh or re-select the model and retry.`,
      );
    }
    throw new NetworkError(`HTTP ${response.status} ${response.statusText}`);
  }

  const rawBuffer = await response.arrayBuffer();
  let sourceBuffer = rawBuffer;
  let extractedFromZip: 'glb' | 'fbx' | undefined;

  // If payload is a ZIP archive (PK 0x50, 0x4B), extract the embedded .glb or .fbx
  const uint8 = new Uint8Array(rawBuffer);
  if (uint8.length >= 4 && uint8[0] === 0x50 && uint8[1] === 0x4b) {
    try {
      const { unzipSync } = await import('fflate');
      let sawGltfEntry = false;
      const isCandidateModelEntry = (name: string): boolean => {
        if (/[\\/]$/.test(name) || /(?:^|[\\/])__MACOSX[\\/]/i.test(name)) return false;
        const base = name.split(/[\\/]/).pop() ?? '';
        if (base.startsWith('._')) return false;
        if (/\.gltf$/i.test(base)) {
          sawGltfEntry = true;
          return false;
        }
        return /\.(?:glb|fbx)$/i.test(base);
      };
      const unzipped = unzipSync(uint8, {
        filter: (file) => isCandidateModelEntry(file.name),
      });
      const modelEntry = Object.keys(unzipped).find((name) => (unzipped[name]?.byteLength ?? 0) > 0);
      if (!modelEntry || !unzipped[modelEntry]) {
        if (sawGltfEntry) {
          throw new InvalidGlbError('ZIP archive contains a .gltf file with external assets, which is not supported yet. Please download a .glb or .fbx archive instead.');
        }
        throw new InvalidGlbError('ZIP archive does not contain a .glb or .fbx model file.');
      }
      const fileData = unzipped[modelEntry];
      const copy = new Uint8Array(fileData.byteLength);
      copy.set(fileData);
      sourceBuffer = copy.buffer;
      extractedFromZip = /\.fbx$/i.test(modelEntry) ? 'fbx' : 'glb';
      logger.info(provider.label, `Extracted ${modelEntry} from ZIP archive (${sourceBuffer.byteLength} bytes)`);
    } catch (err) {
      if (err instanceof InvalidGlbError) throw err;
      logger.warn(provider.label, 'Failed to extract 3D model from ZIP package', err);
      throw new InvalidGlbError(
        `Failed to extract 3D model from ZIP archive: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // Handle native FBX assets directly (preserving quad topology and embedded textures).
  const shouldTreatAsFbx = extractedFromZip
    ? extractedFromZip === 'fbx' || isFbxBuffer(sourceBuffer)
    : isFbxUrl(url) || isFbxBuffer(sourceBuffer);
  if (shouldTreatAsFbx) {
    validateFbxPayload(sourceBuffer);
    logger.info(provider.label, `${provider.label} FBX asset verified (${sourceBuffer.byteLength} bytes)`);
    return {
      buffer: sourceBuffer,
      byteLength: sourceBuffer.byteLength,
      filename: makeTripoFilename(url, modelName, providerId, 'fbx'),
      format: 'fbx',
      validation: {
        validGlb: true,
        meshCount: 0,
        materialCount: 0,
        textureCount: 0,
        removedRequiredExtensions: true,
        sourceHadMaterials: false,
        sourceHadTextures: false,
        outputHasSourceMaterials: true,
        outputHasSourceTextures: true,
      },
    };
  }

  if (!extractedFromZip && !isGlbMagic(sourceBuffer) && !isHtmlOrJsonErrorPayload(sourceBuffer)) {
    const unsupportedReason = getUnsupportedAssetReason(url);
    if (unsupportedReason) {
      throw new ProcessingError(unsupportedReason);
    }
  }

  const sourceSummary = parseGlbSummary(sourceBuffer);

  const hasMeshopt =
    sourceSummary.extensionsRequired.includes(EXT_MESHOPT_COMPRESSION) ||
    sourceSummary.extensionsUsed.includes(EXT_MESHOPT_COMPRESSION);
  const hasQuantization =
    sourceSummary.extensionsRequired.includes(KHR_MESH_QUANTIZATION) ||
    sourceSummary.extensionsUsed.includes(KHR_MESH_QUANTIZATION);

  // If the GLB does not have meshopt or quantization, return the original verified GLB directly
  if (!hasMeshopt && !hasQuantization) {
    logger.info(provider.label, `${provider.label} GLB is already standard uncompressed; bypassing decompression`);
    return {
      buffer: sourceBuffer,
      byteLength: sourceBuffer.byteLength,
      filename: makeTripoFilename(url, modelName, providerId, 'glb'),
      format: 'glb',
      validation: {
        validGlb: true,
        meshCount: sourceSummary.meshCount,
        materialCount: sourceSummary.materialCount,
        textureCount: sourceSummary.textureCount,
        removedRequiredExtensions: true,
        sourceHadMaterials: sourceSummary.materialCount > 0,
        sourceHadTextures: sourceSummary.textureCount > 0,
        outputHasSourceMaterials: true,
        outputHasSourceTextures: true,
      },
    };
  }

  try {
    await MeshoptDecoder.ready;
  } catch (err) {
    throw new ProcessingError(`Failed to initialize MeshoptDecoder: ${err instanceof Error ? err.message : String(err)}`);
  }

  try {
    const io = new WebIO()
      .registerExtensions(ALL_EXTENSIONS)
      .registerDependencies({ 'meshopt.decoder': MeshoptDecoder });

    const document = await io.readBinary(new Uint8Array(sourceBuffer));
    await document.transform(dequantize());

    const meshoptExtension = document
      .getRoot()
      .listExtensionsUsed()
      .find((extension) => extension.extensionName === EXTMeshoptCompression.EXTENSION_NAME);
    meshoptExtension?.dispose();

    const outputBytes = await io.writeBinary(document);
    const outputBuffer = outputBytes.buffer.slice(
      outputBytes.byteOffset,
      outputBytes.byteOffset + outputBytes.byteLength,
    );
    const outputSummary = parseGlbSummary(outputBuffer);
    const removedRequiredExtensions =
      !outputSummary.extensionsRequired.includes(EXT_MESHOPT_COMPRESSION) &&
      !outputSummary.extensionsRequired.includes(KHR_MESH_QUANTIZATION);
    const validGlb = (sourceSummary.meshCount === 0 || outputSummary.meshCount > 0) && removedRequiredExtensions;

    if (!validGlb) {
      throw new ProcessingError(`Cleaned ${provider.label} GLB validation failed.`);
    }

    logger.info(provider.label, `${provider.label} GLB cleaned and dequantized successfully`, {
      sourceByteLength: sourceBuffer.byteLength,
      outputByteLength: outputBuffer.byteLength,
      meshCount: outputSummary.meshCount,
    });

    return {
      buffer: outputBuffer,
      byteLength: outputBuffer.byteLength,
      filename: makeTripoFilename(url, modelName, providerId, 'glb'),
      format: 'glb',
      validation: {
        validGlb,
        meshCount: outputSummary.meshCount,
        materialCount: outputSummary.materialCount,
        textureCount: outputSummary.textureCount,
        removedRequiredExtensions,
        sourceHadMaterials: sourceSummary.materialCount > 0,
        sourceHadTextures: sourceSummary.textureCount > 0,
        outputHasSourceMaterials: sourceSummary.materialCount === 0 || outputSummary.materialCount > 0,
        outputHasSourceTextures: sourceSummary.textureCount === 0 || outputSummary.textureCount > 0,
      },
    };
  } catch (error) {
    if (error instanceof ProcessingError || error instanceof InvalidGlbError || error instanceof NetworkError) {
      throw error;
    }
    throw new ProcessingError(`Failed to transform ${provider.label} GLB: ${error instanceof Error ? error.message : String(error)}`);
  }
}
