import { sanitizeFilename } from '../../filename';
import type { ModelProvider } from '../provider.interface';
import { POLYPIZZA_CONSTANTS } from './constants';

export class PolyPizzaProvider implements ModelProvider {
  readonly id = POLYPIZZA_CONSTANTS.ID;
  readonly label = POLYPIZZA_CONSTANTS.LABEL;
  readonly workspaceUrl = POLYPIZZA_CONSTANTS.WORKSPACE_URL;

  matchesUrl(url?: string): boolean {
    if (!url) return false;
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
      const host = parsed.hostname.toLowerCase();
      return (
        host === 'poly.pizza' ||
        host.endsWith('.poly.pizza') ||
        host === 'polypizza.net' ||
        host.endsWith('.polypizza.net')
      );
    } catch {
      return false;
    }
  }

  extractModelId(url: string): string | undefined {
    try {
      const parsed = new URL(url);
      const match = parsed.pathname.match(POLYPIZZA_CONSTANTS.MODEL_ID_PATTERN);
      if (match && match[1]) {
        return match[1];
      }
      const filename = parsed.pathname.split('/').pop() ?? '';
      return filename.replace(/\.(glb|gltf|obj)$/i, '') || undefined;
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
      const is3d = /\.(?:glb|gltf|obj)$/i.test(pathname);
      if (!is3d) return false;

      const host = parsed.hostname.toLowerCase();
      return (
        host === 'poly.pizza' || host.endsWith('.poly.pizza') ||
        host === 'polypizza.net' || host.endsWith('.polypizza.net') ||
        host === 'cloudfront.net' || host.endsWith('.cloudfront.net') ||
        host === 'amazonaws.com' || host.endsWith('.amazonaws.com')
      );
    } catch {
      return false;
    }
  }

  isBinaryAsset(url: string): boolean {
    return this.isModelAsset(url);
  }

  formatFilename(name?: string): string {
    return sanitizeFilename(name, this.id);
  }
}

export const polypizzaProvider = new PolyPizzaProvider();
