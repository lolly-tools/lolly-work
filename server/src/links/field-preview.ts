import sharp from 'sharp';
import type { Store, SessionRecord } from '../store/types.ts';
import type { BlobStore } from '../blobs/types.ts';
import { MEDIA_FORMATS } from '../catalog/sniff.ts';
import { projectFileParts } from '../projects/files.ts';
import { readTransfer } from '../uploads/parts.ts';

export async function fieldPreview(store: Store, blobs: BlobStore, session: SessionRecord, value: unknown, catalog: (id: string) => Promise<Buffer | null>): Promise<Buffer | null> {
  const ref = value as { id?: unknown; url?: unknown; meta?: { baked?: boolean } } | null;
  const id = typeof value === 'string' ? value : ref?.id;
  if (typeof id !== 'string') return null;
  let bytes: Buffer | null;
  if (id.startsWith('user/team/')) {
    const file = await store.getProjectFile(id.slice('user/team/'.length));
    if (!file?.ready || file.projectId !== session.projectId) return null;
    const untypedRaster = file.contentType === 'application/octet-stream' && file.asset.type === 'raster';
    if (!untypedRaster && !/^image\/(png|jpeg|webp|avif|svg\+xml)$/.test(file.contentType)) return null;
    const data = await readTransfer(projectFileParts(blobs, file), 16 * 1024 * 1024);
    if (untypedRaster && ![MEDIA_FORMATS.png, MEDIA_FORMATS.jpg, MEDIA_FORMATS.webp].some(format => format.opens(data))) return null;
    bytes = data;
  } else if (id.startsWith('baked/')) {
    if (!ref?.meta?.baked || typeof ref.url !== 'string' || ref.url.length > 4 * 1024 * 1024) return null;
    const encoded = /^data:image\/(?:png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(ref.url);
    bytes = encoded ? Buffer.from(encoded[1]!, 'base64') : null;
    if (bytes) {
      try { if (!['png','jpeg','webp'].includes((await sharp(bytes, { limitInputPixels: 40_000_000 }).metadata()).format ?? '')) return null; }
      catch { return null; }
    }
  } else {
    bytes = await catalog(id);
  }
  if (!bytes) return null;
  try {
    // Imported document pages can keep a placed picture inside a vector wrapper.
    const options = { limitInputPixels: 40_000_000 };
    if ((await sharp(bytes, options).metadata()).format === 'svg') {
      const { cleanSvg } = await import('../programmes/logo-checks.ts');
      const cleaned = await cleanSvg(bytes.toString('utf8'));
      if (!cleaned.svg || cleaned.active.length || cleaned.external.length) return null;
      bytes = Buffer.from(cleaned.svg);
    }
    return await sharp(bytes, options).autoOrient().resize({ width: 640, height: 400, fit: 'inside', withoutEnlargement: true }).png().toBuffer();
  }
  catch { return null; }
}
