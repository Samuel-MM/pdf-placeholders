import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');

export interface RenderedPage {
  width: number;
  height: number;
  /** Pixels per PDF point. */
  scale: number;
  /** RGBA, row by row from the top. */
  data: Uint8ClampedArray;
}

interface CanvasTarget {
  canvas: { width: number; height: number } | null;
  context: unknown;
}

/** Renders a page with PDF.js, to compare what a reader sees. Text extraction cannot tell clipping or drawing order apart. */
export async function renderPage(pdf: Uint8Array, pageIndex = 0, scale = 2): Promise<RenderedPage> {
  const canvasModule = await import('@napi-rs/canvas');
  const scope = globalThis as unknown as Record<string, unknown>;
  scope.DOMMatrix ??= canvasModule.DOMMatrix;
  scope.Path2D ??= canvasModule.Path2D;
  scope.ImageData ??= canvasModule.ImageData;
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.js');
  const canvasFactory = {
    create: (width: number, height: number) => {
      const created = canvasModule.createCanvas(width, height);
      return { canvas: created, context: created.getContext('2d') };
    },
    reset: (target: CanvasTarget, width: number, height: number) => {
      if (!target.canvas) return;
      target.canvas.width = width;
      target.canvas.height = height;
    },
    destroy: (target: CanvasTarget) => {
      if (target.canvas) {
        target.canvas.width = 0;
        target.canvas.height = 0;
      }
      target.canvas = null;
      target.context = null;
    },
  };
  const loaded = await pdfjs.getDocument({
    data: new Uint8Array(pdf),
    canvasFactory,
    standardFontDataUrl: `${path.join(root, 'node_modules', 'pdfjs-dist', 'standard_fonts')}/`,
    verbosity: 0,
    isEvalSupported: false,
  } as never).promise;
  try {
    const page = await loaded.getPage(pageIndex + 1);
    const viewport = page.getViewport({ scale });
    const width = Math.ceil(viewport.width);
    const height = Math.ceil(viewport.height);
    const canvas = canvasModule.createCanvas(width, height);
    const context = canvas.getContext('2d');
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, width, height);
    await page.render({ canvasContext: context, viewport } as never).promise;
    return { width, height, scale, data: context.getImageData(0, 0, width, height).data };
  } finally {
    await loaded.destroy();
  }
}

/** The pixels of a rectangle given in PDF points, with the origin at the bottom left of the page. */
export function pixelsIn(image: RenderedPage, left: number, bottom: number, right: number, top: number): Uint8ClampedArray {
  const x0 = Math.max(0, Math.floor(left * image.scale));
  const x1 = Math.min(image.width, Math.ceil(right * image.scale));
  const y0 = Math.max(0, Math.floor(image.height - top * image.scale));
  const y1 = Math.min(image.height, Math.ceil(image.height - bottom * image.scale));
  const rowLength = (x1 - x0) * 4;
  const pixels = new Uint8ClampedArray(rowLength * (y1 - y0));
  for (let y = y0; y < y1; y += 1) {
    pixels.set(image.data.subarray((y * image.width + x0) * 4, (y * image.width + x1) * 4), (y - y0) * rowLength);
  }
  return pixels;
}

/** How many pixels of a region are not white, to check that a comparison looks at something. */
export function inkIn(pixels: Uint8ClampedArray): number {
  let ink = 0;
  for (let index = 0; index < pixels.length; index += 4) {
    if (pixels[index] < 250 || pixels[index + 1] < 250 || pixels[index + 2] < 250) ink += 1;
  }
  return ink;
}
