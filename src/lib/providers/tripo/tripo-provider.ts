import { sanitizeFilename } from '../../filename';
import { NON_MODEL_SEGMENTS } from '../../meshy/model-correlation';
import type { ModelProvider } from '../provider.interface';
import { TRIPO_CONSTANTS } from './constants';

const TRIPO_NON_MODEL_SEGMENTS = new Set([
  ...NON_MODEL_SEGMENTS,
  'studio',
  'app',
  'model',
  'models',
  '3d-model',
  '3d-models',
  'retopo',
  'retopology',
  'texture',
  'stylize',
  'segment',
  'segmentation',
  'export',
  'smart-mesh',
  'multi-view-to-3d',
  'ai-model-generator',
]);

function isValidTripoId(value: string): boolean {
  const lower = value.toLowerCase();
  return lower.length >= 4 && !TRIPO_NON_MODEL_SEGMENTS.has(lower) && !/-to-3d$/i.test(lower);
}

const STATIC_UI_HOST_PATTERN = /(?:^|[.-])(?:webapp-assets|static)(?:[.-]|$)/i;
const STATIC_UI_PATH_PATTERN = /(?:^|\/)(?:_nuxt|_next|static|brand|logos?|icons?|ui|public\/models)(?:\/|$)/i;
const UI_LOGO_FILENAME_PATTERN = /(?:^|[_/-])(?:logos?|loading|loader|spinner|watermark|placeholder|favicon|brand|trademark|empty-state|error-state|skybox|gizmo|dummy)(?:[_/.-]|\d|$)/i;
const BARE_BRAND_FILENAME_PATTERN = /^(?:tripo(?:3d)?(?:[._-][a-z0-9]{6,12})?|icon(?:s)?(?:[_/-][a-z0-9_-]+)?)\.(?:glb|fbx)$/i;
const UUID_PATH_PATTERN = /(?:^|[^a-f0-9])([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})(?:[^a-f0-9]|$)/i;

function isStaticUiAsset(host: string, pathname: string, filename: string): boolean {
  if (STATIC_UI_HOST_PATTERN.test(host) || STATIC_UI_PATH_PATTERN.test(pathname)) {
    return true;
  }
  // Never reject a real task/model URL that carries a UUID in its path.
  if (UUID_PATH_PATTERN.test(pathname)) {
    return false;
  }
  return UI_LOGO_FILENAME_PATTERN.test(filename) || BARE_BRAND_FILENAME_PATTERN.test(filename);
}

export class TripoProvider implements ModelProvider {
  readonly id = TRIPO_CONSTANTS.ID;
  readonly label = TRIPO_CONSTANTS.LABEL;
  readonly workspaceUrl = TRIPO_CONSTANTS.WORKSPACE_URL;

  matchesUrl(url?: string): boolean {
    if (!url) return false;
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
      const host = parsed.hostname.toLowerCase();
      return (
        host === 'tripo3d.ai' ||
        host.endsWith('.tripo3d.ai') ||
        host === 'tripo3d.com' ||
        host.endsWith('.tripo3d.com')
      );
    } catch {
      return false;
    }
  }

  extractModelId(url: string): string | undefined {
    try {
      const parsed = new URL(url);
      for (const key of ['taskId', 'task_id', 'modelId', 'model_id', 'id']) {
        const value = parsed.searchParams.get(key);
        if (value && /^[a-z0-9_-]{8,}$/i.test(value) && isValidTripoId(value)) {
          return value;
        }
      }

      // Extract UUIDs before falling back to filenames or slug matching because
      // Tripo Studio /3d-model/<slug>-<uuid> URLs prefix the UUID with a hyphen.
      const pathOrHash = `${parsed.pathname}/${parsed.hash}`;
      const uuidMatch = pathOrHash
        .match(/(?:^|[^a-f0-9])([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})(?:[^a-f0-9]|$)/i)?.[1];
      if (uuidMatch) {
        return uuidMatch;
      }

      const filename = (parsed.pathname.split('/').filter(Boolean).pop() ?? '')
        .replace(/\.(?:glb|fbx)$/i, '')
        .replace(/_(?:meshopt|cleaned)$/i, '');
      const match = filename.match(TRIPO_CONSTANTS.MODEL_ID_PATTERN);
      if (match?.[1]) {
        const candidate = match[1].replace(/^[-_]+|[-_]+$/g, '');
        if (isValidTripoId(candidate)) {
          return candidate;
        }
      }
      if (filename && isValidTripoId(filename)) {
        return filename;
      }

      const longId = pathOrHash
        .match(/(?:^|[/=])([a-z0-9_-]{16,})(?:[/&?#]|$)/i)?.[1];
      if (longId && /\d/.test(longId) && isValidTripoId(longId)) {
        return longId;
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  isModelAsset(url: string): boolean {
    if (!url || typeof url !== 'string') return false;
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
      const pathname = parsed.pathname.toLowerCase();
      const filename = pathname.split('/').pop() ?? '';

      // Must be a supported 3D model asset (.glb or .fbx)
      const isModelExt = /\.(?:glb|fbx)$/i.test(pathname);
      if (!isModelExt) return false;

      const host = parsed.hostname.toLowerCase();
      // Reject Tripo's static UI/brand/loading-spinner GLBs (e.g., 3D Tripo logo).
      if (isStaticUiAsset(host, pathname, filename)) {
        return false;
      }
      // Recognized Tripo data servers and domains
      const isTripoDomain =
        host === 'tripo3d.com' || host.endsWith('.tripo3d.com') ||
        host === 'tripo3d.ai' || host.endsWith('.tripo3d.ai');
      const isKnownStorage = host === 'amazonaws.com' || host.endsWith('.amazonaws.com') ||
        host === 'cloudfront.net' || host.endsWith('.cloudfront.net');
      const hasProviderEvidence = /(^|[\/_-])tripo([\/_-]|$)/i.test(pathname) ||
        /tripo[_-].*\.(?:glb|fbx)$/i.test(filename);

      return isTripoDomain || (isKnownStorage && hasProviderEvidence);
    } catch {
      return false;
    }
  }

  isBinaryAsset(url: string): boolean {
    return this.isModelAsset(url);
  }

  formatFilename(name?: string, extension = 'glb'): string {
    return sanitizeFilename(name, this.id, extension);
  }
}

export const tripoProvider = new TripoProvider();
