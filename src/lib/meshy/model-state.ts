import { validateGlb } from '../glb-validator';
import { LruModelCache, type LruCacheLimits } from '../lru-model-cache';
import type { CapturedModelAsset, ModelCandidate } from '../types';
import { isMotionClipDoc, mergeGlbAnimations, parseGlbDocument } from './animation-merger';

/** Removes query/fragment secrets while retaining the stable asset directory. */
export function getModelKey(url: string | undefined, baseUrl = 'https://www.meshy.ai/'): string | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url, baseUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined;
    const directory = parsed.pathname.replace(/\/[^/]+$/, '');
    return directory && directory !== '/' ? `${parsed.origin}${directory}` : undefined;
  } catch {
    return undefined;
  }
}

type CachedAsset = Omit<CapturedModelAsset, 'generation' | 'bufferStatus'> & {
  meshBacked: boolean;
};

export class MeshyModelStore {
  private currentGlb: CapturedModelAsset | null = null;
  private activeCandidate: ModelCandidate | null = null;
  private readonly glbCache: LruModelCache<CachedAsset>;
  private readonly textureUrls = new Map<string, Set<string>>();
  private currentMeshAsset: CapturedModelAsset | null = null;
  private readonly currentAnimAssets = new Map<string, CapturedModelAsset>();
  private generation = 0;

  constructor(cacheLimits?: LruCacheLimits) {
    this.glbCache = new LruModelCache(cacheLimits);
  }

  get current(): CapturedModelAsset | null {
    if (!this.activeCandidate) {
      return null;
    }
    if (this.isCurrentAsset(this.currentGlb)) {
      return this.currentGlb;
    }
    const cached = this.glbCache.get(this.activeCandidate.modelKey);
    if (cached) {
      const { meshBacked: _meshBacked, ...asset } = cached;
      this.currentGlb = {
        ...asset,
        modelKey: this.activeCandidate.modelKey,
        generation: this.activeCandidate.generation,
        bufferStatus: 'ready',
      };
      return this.currentGlb;
    }
    return null;
  }

  get candidate(): ModelCandidate | null {
    return this.activeCandidate;
  }

  get currentModelKey(): string | undefined {
    return this.activeCandidate?.modelKey;
  }

  get currentGeneration(): number {
    return this.generation;
  }

  get cacheSize(): number {
    return this.glbCache.size;
  }

  get cacheByteLength(): number {
    return this.glbCache.byteLength;
  }

  activateCandidate(input: Omit<ModelCandidate, 'generation'>): { isNew: boolean; candidate: ModelCandidate } {
    const isNew = input.modelKey !== this.activeCandidate?.modelKey;
    if (isNew) {
      this.generation += 1;
      this.currentGlb = null;
      this.currentMeshAsset = null;
      this.currentAnimAssets.clear();
    }
    const candidate: ModelCandidate = {
      ...input,
      generation: this.generation,
      jsonUrl: input.jsonUrl ?? (isNew ? undefined : this.activeCandidate?.jsonUrl),
      binaryUrl: input.binaryUrl ?? (isNew ? undefined : this.activeCandidate?.binaryUrl),
    };
    this.activeCandidate = candidate;

    const cached = this.glbCache.get(candidate.modelKey);
    if (cached) {
      const { meshBacked, ...asset } = cached;
      const restored: CapturedModelAsset = {
        ...asset,
        modelKey: candidate.modelKey,
        generation: candidate.generation,
        bufferStatus: 'ready',
      };
      this.currentGlb = restored;
      if (isNew) {
        if (meshBacked) {
          this.currentMeshAsset = restored;
        } else if ((restored.metadata?.animationCount ?? 0) > 0) {
          this.currentAnimAssets.set(restored.sourceUrl || 'cached_anim', restored);
        }
      }
    }
    return { isNew, candidate };
  }

  noteBinary(modelKey: string, binaryUrl: string, detectedAt = Date.now()): ModelCandidate {
    if (!this.activeCandidate || this.activeCandidate.modelKey !== modelKey) {
      return this.activateCandidate({ provider: 'meshy', modelKey, binaryUrl, detectedAt }).candidate;
    }
    this.activeCandidate = { ...this.activeCandidate, binaryUrl, detectedAt };
    return this.activeCandidate;
  }

  /** Cache any correlated result, and activate it for immediate download. */
  acceptDecodedGlb(
    buffer: ArrayBuffer,
    modelKey: string,
    sourceUrl?: string,
    capturedAt = Date.now(),
    metadata?: CapturedModelAsset['metadata'],
  ): CapturedModelAsset {
    let currentMetadata = metadata;
    if (!currentMetadata) {
      const validation = validateGlb(buffer);
      if (validation.valid && validation.metadata) {
        currentMetadata = validation.metadata;
      }
    }

    const meshCount = currentMetadata?.meshCount ?? 0;
    const animationCount = currentMetadata?.animationCount ?? 0;

    let activeBuffer = buffer;
    let cachedSourceUrl = sourceUrl;
    let cachedCapturedAt = capturedAt;
    let preservedExistingMesh = false;

    // Build the raw incoming asset
    const rawAsset: CapturedModelAsset = {
      provider: 'meshy',
      modelKey,
      capturedAt,
      sourceUrl,
      buffer,
      byteLength: buffer.byteLength,
      metadata: currentMetadata,
      generation: this.activeCandidate?.generation ?? this.generation,
      bufferStatus: 'ready',
    };

    const parsedDoc = parseGlbDocument(buffer);
    const isMotionClip =
      animationCount > 0 &&
      (meshCount === 0 ||
        (currentMetadata?.vertexCount ?? 0) < 2000 ||
        buffer.byteLength < 350 * 1024 ||
        Boolean(this.currentMeshAsset && (this.currentMeshAsset.metadata?.vertexCount ?? 0) > (currentMetadata?.vertexCount ?? 0) * 3) ||
        Boolean(parsedDoc?.gltf && isMotionClipDoc(parsedDoc.gltf, parsedDoc.bin.byteLength)));

    if (isMotionClip) {
      // Motion clip received (armature skeleton + animation clip, with optional preview dummy mannequin)
      const clipKey = sourceUrl || `anim_${this.currentAnimAssets.size + 1}`;
      this.currentAnimAssets.set(clipKey, rawAsset);

      // If we already have the real character mesh, merge this animation into it,
      // or preserve the existing character mesh when the clip cannot be merged.
      if (this.currentMeshAsset) {
        let mergedSuccessfully = false;
        const mergeRes = mergeGlbAnimations(this.currentMeshAsset.buffer, buffer);
        if (mergeRes.merged) {
          const val = validateGlb(mergeRes.buffer);
          if (val.valid) {
            mergedSuccessfully = true;
            activeBuffer = mergeRes.buffer;
            currentMetadata = val.metadata ?? this.currentMeshAsset.metadata;
            cachedSourceUrl = this.currentMeshAsset.sourceUrl ?? sourceUrl;
            this.currentMeshAsset = {
              ...this.currentMeshAsset,
              buffer: activeBuffer,
              byteLength: activeBuffer.byteLength,
              metadata: currentMetadata,
              capturedAt,
            };
          }
        }
        if (!mergedSuccessfully) {
          preservedExistingMesh = true;
          activeBuffer = this.currentMeshAsset.buffer;
          currentMetadata = this.currentMeshAsset.metadata;
          cachedSourceUrl = this.currentMeshAsset.sourceUrl ?? sourceUrl;
          cachedCapturedAt = this.currentMeshAsset.capturedAt;
        }
      } else if (
        meshCount === 0 &&
        this.currentGlb &&
        (this.currentGlb.metadata?.meshCount ?? 0) > 0 &&
        (!this.activeCandidate || this.activeCandidate.modelKey === modelKey)
      ) {
        // Preserve a mesh-bearing low-poly animated model if a later 0-mesh clip arrives.
        let mergedSuccessfully = false;
        const mergeRes = mergeGlbAnimations(this.currentGlb.buffer, buffer);
        if (mergeRes.merged) {
          const val = validateGlb(mergeRes.buffer);
          if (val.valid) {
            mergedSuccessfully = true;
            activeBuffer = mergeRes.buffer;
            currentMetadata = val.metadata ?? this.currentGlb.metadata;
            cachedSourceUrl = this.currentGlb.sourceUrl ?? sourceUrl;
          }
        }
        if (!mergedSuccessfully) {
          preservedExistingMesh = true;
          activeBuffer = this.currentGlb.buffer;
          currentMetadata = this.currentGlb.metadata;
          cachedSourceUrl = this.currentGlb.sourceUrl ?? sourceUrl;
          cachedCapturedAt = this.currentGlb.capturedAt;
        }
      }
    } else {
      // Real character mesh model received (character mesh, textures, skeleton)
      this.currentMeshAsset = rawAsset;

      // If animation clips were already captured for this model, merge them into the mesh!
      if (this.currentAnimAssets.size > 0) {
        let mergedBuffer = this.currentMeshAsset.buffer;
        for (const animAsset of this.currentAnimAssets.values()) {
          const mergeRes = mergeGlbAnimations(mergedBuffer, animAsset.buffer);
          if (mergeRes.merged) {
            mergedBuffer = mergeRes.buffer;
          }
        }
        const val = validateGlb(mergedBuffer);
        if (val.valid) {
          activeBuffer = mergedBuffer;
          currentMetadata = val.metadata ?? currentMetadata;
          this.currentMeshAsset = {
            ...this.currentMeshAsset,
            buffer: activeBuffer,
            byteLength: activeBuffer.byteLength,
            metadata: currentMetadata,
          };
        }
      }
    }

    const cachedAssetFields: Omit<CapturedModelAsset, 'generation' | 'bufferStatus'> = {
      provider: 'meshy',
      modelKey,
      capturedAt: cachedCapturedAt,
      sourceUrl: cachedSourceUrl,
      buffer: activeBuffer,
      byteLength: activeBuffer.byteLength,
      metadata: currentMetadata,
    };
    const cached: CachedAsset = {
      ...cachedAssetFields,
      meshBacked: this.currentMeshAsset !== null,
    };
    if (!preservedExistingMesh || !this.activeCandidate || this.activeCandidate.modelKey === modelKey) {
      this.glbCache.set(modelKey, cached);
    }
    if (this.activeCandidate && this.activeCandidate.modelKey !== modelKey) {
      this.glbCache.set(this.activeCandidate.modelKey, {
        ...cached,
        modelKey: this.activeCandidate.modelKey,
      });
    }

    if (!this.activeCandidate) {
      this.activeCandidate = {
        provider: 'meshy',
        modelKey,
        binaryUrl: cachedSourceUrl,
        detectedAt: cachedCapturedAt,
        generation: this.generation,
      };
    }

    this.currentGlb = {
      ...cachedAssetFields,
      modelKey: this.activeCandidate.modelKey,
      generation: this.activeCandidate.generation,
      bufferStatus: 'ready',
    };
    return this.currentGlb;
  }

  isCurrentAsset(asset: CapturedModelAsset | null): asset is CapturedModelAsset {
    if (!asset || asset.bufferStatus !== 'ready') return false;
    if (!this.activeCandidate) return true;
    return (
      asset.modelKey === this.activeCandidate.modelKey &&
      asset.generation === this.activeCandidate.generation
    );
  }

  addTextureUrl(modelKey: string, url: string): void {
    const list = this.textureUrls.get(modelKey) ?? new Set<string>();
    list.add(url);
    this.textureUrls.set(modelKey, list);
  }

  getTextureUrls(modelKey: string): string[] {
    return [...(this.textureUrls.get(modelKey) ?? [])];
  }

  getTextureUrl(modelKey?: string): string | undefined {
    if (!modelKey) return undefined;
    const urls = this.getTextureUrls(modelKey);
    return urls.length > 0 ? urls[0] : undefined;
  }

  resetCurrentModel(): void {
    this.generation += 1;
    this.currentGlb = null;
    this.activeCandidate = null;
    this.currentMeshAsset = null;
    this.currentAnimAssets.clear();
  }

  dispose(): void {
    this.resetCurrentModel();
    this.glbCache.clear();
    this.textureUrls.clear();
  }
}

export const meshyModelStore = new MeshyModelStore();
