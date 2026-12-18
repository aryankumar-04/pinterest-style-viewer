export interface ThumbnailWorkerRequest {
  requestId: number;
  file: File;
  maxWidth?: number;
}

export type ThumbnailWorkerResponse =
  | {
      requestId: number;
      ok: true;
      blob: Blob;
      width: number;
      height: number;
    }
  | {
      requestId: number;
      ok: false;
      error: string;
    };

interface WorkerScope {
  onmessage: ((event: MessageEvent<ThumbnailWorkerRequest>) => void) | null;
  postMessage: (message: ThumbnailWorkerResponse) => void;
}

const DEFAULT_MAX_WIDTH = 480;
const WEBP_QUALITY = 0.82;

const workerSelf = self as unknown as WorkerScope;

async function decodeImageBitmap(file: File): Promise<ImageBitmap> {
  try {
    return await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    return await createImageBitmap(file);
  }
}

workerSelf.onmessage = async (event: MessageEvent<ThumbnailWorkerRequest>) => {
  const { requestId, file, maxWidth = DEFAULT_MAX_WIDTH } = event.data;

  let bitmap: ImageBitmap | null = null;
  try {
    bitmap = await decodeImageBitmap(file);

    const srcWidth = bitmap.width;
    const srcHeight = bitmap.height;
    if (srcWidth <= 0 || srcHeight <= 0) {
      throw new Error('Decoded image has invalid dimensions.');
    }

    const targetWidth = Math.max(1, Math.min(srcWidth, maxWidth));
    const targetHeight = Math.max(1, Math.round((srcHeight * targetWidth) / srcWidth));

    const canvas = new OffscreenCanvas(targetWidth, targetHeight);
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Failed to obtain OffscreenCanvas 2D context.');
    }

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bitmap, 0, 0, targetWidth, targetHeight);

    const blob = await canvas.convertToBlob({
      type: 'image/webp',
      quality: WEBP_QUALITY,
    });

    workerSelf.postMessage({
      requestId,
      ok: true,
      blob,
      width: srcWidth,
      height: srcHeight,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to generate thumbnail.';
    workerSelf.postMessage({
      requestId,
      ok: false,
      error: message,
    });
  } finally {
    if (bitmap) {
      bitmap.close();
    }
  }
};
