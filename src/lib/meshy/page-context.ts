import { meshyModelStore } from './model-state';
import { meshyProvider } from '../providers/meshy/meshy-provider';

const GENERIC_MESHY_TITLES = /^(?:workspace|text\s+to\s+3d|image\s+to\s+3d|text\s+to\s+texture|remesh|animate|animation|rigging|auto-rigging|auto\s+rigging|recent\s+projects|community|comments?|\d+\s+comments?)$/i;
const GREETING_TITLE_PATTERN = /^hi[,!\s]|what\s+will\s+you\s+create/i;
const IGNORED_IMAGE_PATTERN = /avatar|logo|default-og|website_og|landing-assets\/og-images|matcap|coins-small|like-|holiday/i;

function extractMeshyPostUuid(pageUrl: string): string | undefined {
  try {
    const parsed = new URL(pageUrl);
    if (!/^\/posts\//i.test(parsed.pathname)) return undefined;
    return parsed.pathname.match(/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})/i)?.[1]?.toLowerCase();
  } catch {
    return undefined;
  }
}

function extractMeshyPostSlugTitle(pageUrl: string): string | undefined {
  try {
    const parsed = new URL(pageUrl);
    const match = parsed.pathname.match(/\/posts\/([^/]+)/i);
    if (!match?.[1]) return undefined;
    const withoutUuid = match[1]
      .replace(/-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i, '')
      .replace(/[-_]+/g, ' ')
      .trim();
    if (withoutUuid.length >= 2 && !GENERIC_MESHY_TITLES.test(withoutUuid)) {
      return withoutUuid.charAt(0).toUpperCase() + withoutUuid.slice(1);
    }
  } catch {
    // ignore
  }
  return undefined;
}

function isUsableMeshyTitle(text: string): boolean {
  return text.length > 0 && text.length < 80 && !GENERIC_MESHY_TITLES.test(text) && !GREETING_TITLE_PATTERN.test(text);
}

export function extractMeshyModelName(): string | undefined {
  try {
    // Prefer a modal/dialog title first because SPA /posts/ modals render over
    // the background home/community page ("Hi, <user>! What will you create...").
    const dialogHeading = document.querySelector('[role="dialog"] h1, [role="dialog"] [data-testid="model-title"]');
    if (dialogHeading?.textContent) {
      const text = dialogHeading.textContent.trim();
      if (isUsableMeshyTitle(text)) return text;
    }

    const postSlugTitle = extractMeshyPostSlugTitle(window.location.href);
    if (postSlugTitle) return postSlugTitle;

    // Check for explicit title or prompt inputs in Meshy workspace
    const titleInput = document.querySelector(
      'input[placeholder*="Name"], input[aria-label*="Name"]',
    ) as HTMLInputElement | null;
    if (titleInput?.value && titleInput.value.trim().length > 0) {
      return titleInput.value.trim();
    }

    // Check header or active model heading
    const heading = document.querySelector('main h1, main h2, [data-testid="model-title"]');
    if (heading?.textContent) {
      const text = heading.textContent.trim();
      if (isUsableMeshyTitle(text)) {
        return text;
      }
    }

    // Fall back to taskId from URL
    const taskId = meshyProvider.extractModelId(window.location.href);
    if (taskId) {
      return `meshy-${taskId}`;
    }
  } catch {
    // ignore
  }

  return undefined;
}

export function extractMeshyThumbnailUrl(): string | undefined {
  try {
    const postUuid = extractMeshyPostUuid(window.location.href);
    const routeModelId = meshyProvider.extractModelId(window.location.href);
    const correlationHint = routeModelId && !routeModelId.includes('://') ? routeModelId.toLowerCase() : undefined;

    // 0. Community /posts/ pages host the post preview under /community-post/<postUuid>/
    if (postUuid) {
      const postImg = Array.from(document.querySelectorAll('img')).find(
        (img) => img.src && img.src.toLowerCase().includes(postUuid) && !IGNORED_IMAGE_PATTERN.test(img.src),
      );
      if (postImg?.src) return postImg.src;
    }

    // 1. Look for rendered model preview or thumbnail images in the DOM
    const imgSelectors = [
      '[role="dialog"] img[src*="community-post"]',
      'img[src*="community-post"]',
      '[data-testid="model-preview"] img',
      '.model-card.active img',
      'img[src*="thumbnail"]',
      'img[src*="preview"]',
      'img[src*="render"]',
      'img[src*="cover"]',
      'img[src*="/tasks/"]',
      '[role="dialog"] img[src*="meshy"]',
      'main img[src*="meshy"]',
    ];

    for (const selector of imgSelectors) {
      const selectorIdentifiesActivePreview =
        selector.includes('model-preview') ||
        selector.includes('model-card.active') ||
        selector.includes('community-post');
      const imgs = Array.from(document.querySelectorAll(selector)) as HTMLImageElement[];
      for (const img of imgs) {
        if (img?.src && img.src.startsWith('http') && !IGNORED_IMAGE_PATTERN.test(img.src)) {
          if (correlationHint && !selectorIdentifiesActivePreview && !img.src.toLowerCase().includes(correlationHint)) continue;
          return img.src;
        }
      }
    }

    // 2. Check OpenGraph image meta tag (skipping Meshy's generic landing banner)
    const ogImage = document.querySelector('meta[property="og:image"]')?.getAttribute('content');
    if (ogImage && ogImage.startsWith('http') && !IGNORED_IMAGE_PATTERN.test(ogImage) &&
      (!correlationHint || ogImage.toLowerCase().includes(correlationHint))) {
      return ogImage;
    }

    // 3. Fallback to captured texture URL
    const modelKey = meshyModelStore.currentModelKey;
    const texture = modelKey ? meshyModelStore.getTextureUrls(modelKey)[0] : undefined;
    if (texture) {
      return texture;
    }

    // 4. Fallback to 3D canvas snapshot
    const canvas = document.querySelector('main canvas, [data-testid*="viewer"] canvas, canvas') as HTMLCanvasElement | null;
    if (canvas && canvas.width >= 64 && canvas.height >= 64) {
      try {
        const dataUrl = canvas.toDataURL('image/webp', 0.8);
        if (dataUrl && dataUrl.length > 500) {
          return dataUrl;
        }
      } catch {
        // canvas might be tainted or context not preserved
      }
    }
  } catch {
    // ignore
  }

  return undefined;
}
