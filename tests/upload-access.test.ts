import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isRecentUploadOwner, readUploadedFile, saveValidatedUpload } from '../src/lib/upload';

test('upload preview access is limited to the uploader, tenant and active session window', async () => {
  const previousUploadDir = process.env.UPLOAD_DIR;
  const uploadDir = await mkdtemp(path.join(os.tmpdir(), 'jh-erp-upload-access-'));
  process.env.UPLOAD_DIR = uploadDir;
  const schema = 'jh_t_uploadtest_abcdef';

  try {
    // The upload validator checks the JPEG magic signature and minimum header length;
    // image decoding is covered separately by the Sharp variant tests.
    const jpegHeader = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
    const saved = await saveValidatedUpload(jpegHeader, schema, 'uploader-1');
    assert.equal(await isRecentUploadOwner(saved.filename, schema, 'uploader-1'), true);
    assert.equal(await isRecentUploadOwner(saved.filename, schema, 'uploader-2'), false);
    assert.equal(await isRecentUploadOwner(saved.filename, 'jh_t_other_abcdef', 'uploader-1'), false);
    assert.deepEqual(await readFile(path.join(uploadDir, schema, saved.filename)), jpegHeader);

    const metadataPath = path.join(uploadDir, schema, '.upload-auth', `${saved.filename}.json`);
    await writeFile(metadataPath, JSON.stringify({ userId: 'uploader-1', uploadedAt: Date.now() - 13 * 60 * 60 * 1000 }));
    assert.equal(await isRecentUploadOwner(saved.filename, schema, 'uploader-1'), false);
  } finally {
    if (previousUploadDir === undefined) delete process.env.UPLOAD_DIR;
    else process.env.UPLOAD_DIR = previousUploadDir;
    await rm(uploadDir, { recursive: true, force: true });
  }
});

test('upload helpers reject missing or invalid schema instead of falling back to public', async () => {
  const jpegHeader = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
  const missingSchema = undefined as unknown as string;
  const missingFilename = '00000000-0000-4000-8000-000000000000.jpg';
  await assert.rejects(saveValidatedUpload(jpegHeader, missingSchema), /缺失或非法的上传账套 schema/);
  await assert.rejects(readUploadedFile(missingFilename, missingSchema), /缺失或非法的上传账套 schema/);
  await assert.rejects(isRecentUploadOwner(missingFilename, 'public;drop', 'user-1'), /缺失或非法的上传账套 schema/);
});
