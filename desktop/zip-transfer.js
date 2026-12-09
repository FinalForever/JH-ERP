const DEFAULT_ZIP_CHUNK_BYTES = 4 * 1024 * 1024;

function asByteView(value) {
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value) && value.BYTES_PER_ELEMENT === 1) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return null;
}

/** Send one ZIP through bounded, sequential IPC messages. The main process owns the file. */
async function transferZipBytesInChunks(payload, transport, chunkBytes = DEFAULT_ZIP_CHUNK_BYTES) {
  const bytes = asByteView(payload && payload.bytes);
  const filename = payload && payload.filename;
  if (!bytes || bytes.byteLength < 4 || !Number.isSafeInteger(chunkBytes) || chunkBytes < 1) {
    return { ok: false, error: 'ZIP 数据或分块配置无效' };
  }
  if (!transport || typeof transport.begin !== 'function' || typeof transport.append !== 'function'
      || typeof transport.finish !== 'function' || typeof transport.abort !== 'function') {
    return { ok: false, error: 'ZIP 分块传输通道不可用' };
  }

  let transferId = null;
  try {
    const started = await transport.begin({ filename, totalBytes: bytes.byteLength });
    if (!started || !started.ok || typeof started.transferId !== 'string' || !started.transferId) {
      return started || { ok: false, error: '无法开始 ZIP 分块传输' };
    }
    transferId = started.transferId;

    let sequence = 0;
    for (let offset = 0; offset < bytes.byteLength; offset += chunkBytes) {
      const chunk = bytes.slice(offset, Math.min(bytes.byteLength, offset + chunkBytes));
      const result = await transport.append({ transferId, sequence, bytes: chunk });
      if (!result || !result.ok) throw new Error((result && result.error) || 'ZIP 分块写入失败');
      sequence += 1;
    }

    const result = await transport.finish({ transferId, totalBytes: bytes.byteLength, chunkCount: sequence });
    if (!result || !result.ok) throw new Error((result && result.error) || 'ZIP 文件保存失败');
    transferId = null;
    return result;
  } catch (error) {
    if (transferId) {
      try { await transport.abort({ transferId }); } catch { /* main process also expires abandoned sessions */ }
    }
    return { ok: false, error: String(error && error.message || error || 'ZIP 分块传输失败') };
  }
}

module.exports = { DEFAULT_ZIP_CHUNK_BYTES, transferZipBytesInChunks };
