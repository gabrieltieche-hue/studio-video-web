import test from 'node:test';
import assert from 'node:assert/strict';
import { safeReadJson, uploadFileInChunks } from './chunkedUpload';

test('safeReadJson translates HTML 413/502 responses into readable French errors instead of SyntaxError', async () => {
  const html413 = new Response('<html><head><title>413 Request Entity Too Large</title></head></html>', {
    status: 413,
    headers: { 'Content-Type': 'text/html' },
  });
  await assert.rejects(() => safeReadJson(html413), /HTTP 413/);

  const html502 = new Response(' <html><head><title>502 Bad Gateway</title></head></html>', {
    status: 502,
    headers: { 'Content-Type': 'text/html' },
  });
  await assert.rejects(() => safeReadJson(html502), /Réponse HTML inattendue.*502/);
});

test('uploadFileInChunks splits files into sequential slices and invokes init, chunk, and complete', async () => {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; bytes?: number }> = [];
  const assembled: Uint8Array[] = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/init')) {
      calls.push({ url });
      return new Response(JSON.stringify({ uploadId: 'local-test-123' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('/chunk')) {
      const blob = init?.body as Blob;
      const buf = new Uint8Array(await blob.arrayBuffer());
      assembled.push(buf);
      calls.push({ url, bytes: buf.byteLength });
      return new Response(JSON.stringify({ receivedBytes: buf.byteLength }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.endsWith('/complete')) {
      calls.push({ url });
      return new Response(JSON.stringify({ source: { id: 'local-test-123', url: 'local:local-test-123' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    throw new Error(`Unexpected URL: ${url}`);
  }) as typeof fetch;

  try {
    const payload = new Uint8Array(600 * 1024);
    payload.fill(65);
    const file = new File([payload], 'demo.mp4', { type: 'video/mp4' });
    const progressMarks: number[] = [];

    const result = await uploadFileInChunks<{ source: { id: string } }>(
      file,
      {
        initUrl: '/api/clip/upload/init',
        chunkUrl: '/api/clip/upload/chunk',
        completeUrl: '/api/clip/upload/complete',
      },
      {
        chunkSize: 256 * 1024,
        onProgress: (pct) => progressMarks.push(pct),
      }
    );

    assert.equal(result.source.id, 'local-test-123');
    const chunkCalls = calls.filter((c) => c.url.includes('/chunk'));
    assert.equal(chunkCalls.length, 3);
    assert.equal(assembled.reduce((sum, b) => sum + b.byteLength, 0), payload.byteLength);
    assert.equal(progressMarks[0], 0);
    assert.equal(progressMarks[progressMarks.length - 1], 100);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
