// SPDX-License-Identifier: MPL-2.0
import type { BlobStore } from '../blobs/types.ts';
import type { InstanceConfig } from '../config/instance.ts';
import { sha256Hex } from '../lib/crypto.ts';
import { PROJECT_FILE_PENDING_FILES, PROJECT_FILE_PENDING_LIMIT, PROJECT_FILE_PART_BYTES, fileChecksum, projectFileAssetId, projectFileExpiry, projectFileParts, projectFilePolicy, projectFilesEnabled, validProjectFileName } from '../projects/files.ts';
import type { DesignFieldReply, SessionRecord, Store, UserRecord } from '../store/types.ts';
import { storeTransferPart } from '../uploads/parts.ts';
import { FieldRequestError } from './design-fields.ts';

/** Reserve the accepted photos under the usual project budgets. The document transaction
 * publishes these files together with the new field values. An abandoned reservation expires. */
export async function stageFieldPhotos(config: InstanceConfig, store: Store, blobs: BlobStore, user: UserRecord, session: SessionRecord, reply: DesignFieldReply) {
  const changes = { ...reply.payload.changes };
  const files: string[] = [];
  if (!projectFilesEnabled(config, store)) return { changes, files };
  const policy = projectFilePolicy(config);
  for (const [key, value] of Object.entries(changes)) {
    if (typeof value === 'string') continue;
    const photo = value as { format: string; width: number; height: number; url: string; meta: { name: string } };
    const bytes = Buffer.from(photo.url.slice(photo.url.indexOf(',') + 1), 'base64');
    if (bytes.length > policy.maxFileBytes) throw new FieldRequestError(413, 'Choose a smaller photo for this project.');
    const segments: Buffer[] = [];
    for (let i = 0; i < bytes.length; i += PROJECT_FILE_PART_BYTES) segments.push(bytes.subarray(i, i + PROJECT_FILE_PART_BYTES));
    const id = 'fil_' + Buffer.from(sha256Hex(reply.id + '/' + key), 'hex').subarray(0, 16).toString('base64url');
    const createdAt = new Date().toISOString();
    const { width, height, format } = photo;
    const checksum = fileChecksum(bytes);
    const name = validProjectFileName(photo.meta.name) ? photo.meta.name : key + '.' + format;
    const record = { id, projectId: session.projectId, name, size: bytes.length, checksum, contentType: 'image/' + format,
      parts: segments.map(part => ({ size: part.length, checksum: fileChecksum(part) })), asset: { type: 'raster', width, height, format, meta: { name } },
      createdBy: user.id, createdAt, expiresAt: projectFileExpiry(createdAt, policy.uploadTtlHours), ready: false };
    const reserved = await store.reserveProjectFile(record, { projectBudgetBytes: policy.projectBudgetBytes, instanceBudgetBytes: policy.instanceBudgetBytes,
      maxPending: PROJECT_FILE_PENDING_LIMIT, maxPendingBytes: PROJECT_FILE_PENDING_FILES * policy.maxFileBytes });
    if (reserved !== 'reserved') {
      const existing = await store.getProjectFile(id);
      if (existing?.projectId !== session.projectId || existing.checksum !== checksum || (!existing.ready && Date.parse(existing.expiresAt) <= Date.now())) {
        throw new FieldRequestError(409, 'The project could not reserve space for this photo. Check its file budget and try again.');
      }
    }
    for (const [index, part] of segments.entries()) {
      if (await storeTransferPart(projectFileParts(blobs, record), index, part) !== 'stored') throw new FieldRequestError(409, 'The project could not store this photo. Try again.');
    }
    files.push(id);
    changes[key] = { source: 'user', id: projectFileAssetId(id), type: 'raster', width, height, format, url: '', version: checksum, pin: { version: checksum, format } };
  }
  return { changes, files };
}
