import type { ModelMetadata } from '../../types';

export type TripoDetectionSource = 'api-response' | 'dom' | 'network' | 'performance';

export interface TripoAssetCandidate {
  url: string;
  modelKey: string;
  detectedAt: number;
  source: TripoDetectionSource;
  previewUrl?: string;
  metadata?: ModelMetadata;
  score: number;
}

const SOURCE_SCORE: Readonly<Record<TripoDetectionSource, number>> = {
  network: 50,
  'api-response': 30,
  dom: 20,
  performance: 10,
};

// Match animation/rig tokens on separators so words like "original" or "animal"
// do not trigger a false animation bonus and lock out newer models.
const ANIMATED_URL_PATTERN = /(?:^|[_/-])(?:anim|animation|animated|rig|rigged|rigging|motion|retarget|retargeted)(?:[_/-]|\d|\b)/i;

function isAnimatedCandidate(url: string, metadata?: ModelMetadata): boolean {
  return ANIMATED_URL_PATTERN.test(url) ||
    (metadata?.animationCount ?? 0) > 0 ||
    (metadata?.skinCount ?? 0) > 0;
}

function isCorrelatedWithHint(modelKey: string, pageHint?: string): boolean {
  const hint = pageHint?.toLowerCase();
  return Boolean(hint && hint.length >= 4 && modelKey.toLowerCase().includes(hint));
}

const GENERIC_ASSET_FILENAMES = new Set([
  'model',
  'model_file',
  'model_file_wireframe',
  'file',
  'scene',
  'mesh',
  'output',
  'final',
  'preview',
  'asset',
  'archive',
  'download',
  'data',
  'wireframe',
  'animation',
  'anim',
  'rig',
  'rigged',
  'pbr',
  'base',
  'draft',
]);

export function getTripoAssetTaskKey(url: string, baseUrl = 'https://tripo3d.ai/'): string | undefined {
  try {
    const parsed = new URL(url, baseUrl);
    const segments = parsed.pathname.split('/').filter(Boolean);
    const filename = (segments.pop() ?? '')
      .replace(/\.(?:glb|gltf|fbx|bin|osgjs|obj)(?:\.gz)?$/i, '')
      .replace(/(?:_(?:meshopt|cleaned|pbr|base|draft|rig|rigged|anim|animated|textured|hd|wireframe))+$/gi, '');
    const lowerFilename = filename.toLowerCase();
    const endsWithGenericRole = /(?:^|[_-])(?:model|model_file|file|scene)$/i.test(lowerFilename);
    let isGenericFilename = !lowerFilename || GENERIC_ASSET_FILENAMES.has(lowerFilename) || endsWithGenericRole;
    if (!isGenericFilename) {
      const modelMatch = filename.match(/(?:^|[_-])model[_-]?([a-z0-9_-]+)$/i);
      if (modelMatch?.[1]) {
        const captured = modelMatch[1].toLowerCase();
        if (GENERIC_ASSET_FILENAMES.has(captured)) {
          isGenericFilename = true;
        } else {
          return captured;
        }
      }
    }
    const uuidMatch = parsed.pathname.match(/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})/i);
    if (uuidMatch?.[1]) {
      return uuidMatch[1].toLowerCase();
    }
    if (!isGenericFilename) {
      return lowerFilename;
    }
    return segments.length > 0 ? `${parsed.origin}/${segments.join('/')}`.toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}

export function getTripoModelKey(url: string, baseUrl = 'https://tripo3d.ai/'): string | undefined {
  try {
    const parsed = new URL(url, baseUrl);
    if (!/^https?:$/.test(parsed.protocol)) return undefined;
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return undefined;
  }
}

export class TripoModelStore {
  private readonly candidates = new Map<string, TripoAssetCandidate>();
  private activeCandidate: TripoAssetCandidate | null = null;
  private generationValue = 0;

  constructor(private readonly maxCandidates = 32) {}

  get active(): TripoAssetCandidate | null { return this.activeCandidate; }
  get generation(): number { return this.generationValue; }
  get size(): number { return this.candidates.size; }

  consider(input: Omit<TripoAssetCandidate, 'modelKey' | 'score'>, pageHint?: string): { activated: boolean; changed: boolean; candidate: TripoAssetCandidate } | null {
    const modelKey = getTripoModelKey(input.url);
    if (!modelKey) return null;
    const correlated = isCorrelatedWithHint(modelKey, pageHint);
    const isAnimated = isAnimatedCandidate(input.url, input.metadata);
    const animationBonus = isAnimated ? 60 : 0;
    const pbrBonus = /(?:^|[_/-])pbr(?:[_/-]|$)/i.test(input.url) ? 5 : 0;
    const score = SOURCE_SCORE[input.source] + (correlated ? 100 : 0) + animationBonus + pbrBonus;
    const previous = this.candidates.get(modelKey);
    const candidate: TripoAssetCandidate = {
      ...previous,
      ...input,
      previewUrl: input.previewUrl ?? previous?.previewUrl,
      metadata: input.metadata ?? previous?.metadata,
      modelKey,
      score: Math.max(score, previous?.score ?? 0),
    };
    this.candidates.delete(modelKey);
    this.candidates.set(modelKey, candidate);
    while (this.candidates.size > this.maxCandidates) this.candidates.delete(this.candidates.keys().next().value!);

    if (this.activeCandidate?.modelKey === modelKey) {
      this.activeCandidate = candidate;
      return { activated: true, changed: false, candidate };
    }

    if (!this.activeCandidate) {
      this.activeCandidate = candidate;
      this.generationValue += 1;
      return { activated: true, changed: true, candidate };
    }

    const active = this.activeCandidate;
    const currentCorrelated = isCorrelatedWithHint(active.modelKey, pageHint);
    const currentIsAnimated = isAnimatedCandidate(active.url, active.metadata);
    const currentTaskKey = getTripoAssetTaskKey(active.url);
    const candidateTaskKey = getTripoAssetTaskKey(candidate.url);
    const sameTask = Boolean(currentTaskKey && candidateTaskKey && currentTaskKey === candidateTaskKey);

    let shouldActivate = false;
    if (correlated && !currentCorrelated) {
      // Explicit match with the active page route always wins over an uncorrelated asset.
      shouldActivate = true;
    } else if (currentCorrelated && !correlated) {
      // Never replace a route-correlated asset with an unrelated asset.
      shouldActivate = false;
    } else if (sameTask) {
      // Within the same task, prefer animated/rigged and PBR variants over base variants.
      shouldActivate = (isAnimated && !currentIsAnimated) ||
        (candidate.score > active.score) ||
        (candidate.score === active.score && candidate.detectedAt > active.detectedAt);
    } else if (candidate.source === 'network' && candidate.detectedAt > active.detectedAt) {
      // A live viewer fetch for a different task represents what the user just opened,
      // even if an older task had a higher variant/API score.
      shouldActivate = true;
    } else if (active.source === 'network' && candidate.source !== 'network') {
      // Do not let background API metadata or old performance entries override the viewer's fetch.
      shouldActivate = false;
    } else {
      shouldActivate = (isAnimated && !currentIsAnimated && candidate.source !== 'performance') ||
        (candidate.score > active.score) ||
        (candidate.score === active.score && candidate.detectedAt > active.detectedAt);
    }
    if (!shouldActivate) return { activated: false, changed: false, candidate };

    this.activeCandidate = candidate;
    this.generationValue += 1;
    return { activated: true, changed: true, candidate };
  }

  updateMetadata(modelKey: string, generation: number, metadata: ModelMetadata): boolean {
    if (!this.activeCandidate || this.activeCandidate.modelKey !== modelKey || this.generationValue !== generation) return false;
    this.activeCandidate = { ...this.activeCandidate, metadata };
    this.candidates.set(modelKey, this.activeCandidate);
    return true;
  }

  clear(): void {
    this.activeCandidate = null;
    this.candidates.clear();
    this.generationValue += 1;
  }
}
