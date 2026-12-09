import test from 'node:test';
import assert from 'node:assert/strict';
import { downloadFile } from '../dist/index.js';

const session = { accessToken: 'test-token', accountId: 'account-1' };
const ref = { fileId: 'file-abc', conversationId: 'conv-1', type: 'attachment' };
const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

function stubFetch(t, handler) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  t.after(() => { globalThis.fetch = original; });
}

test('downloadFile reports a permanent HTTP failure as a typed unavailable result', async (t) => {
  let calls = 0;
  stubFetch(t, async () => {
    calls += 1;
    return json({ detail: 'not found' }, 404);
  });
  const result = await downloadFile(session, ref);
  assert.deepEqual(result, { unavailable: true, reason: 'http-404' });
  assert.equal(calls, 1, 'a 404 is never retried');
});

test('downloadFile reports a semantically failed metadata payload as unavailable', async (t) => {
  stubFetch(t, async () => json({ status: 'failed' }));
  const result = await downloadFile(session, ref);
  assert.deepEqual(result, { unavailable: true, reason: 'metadata-failed' });
});

test('downloadFile reports missing metadata status as unavailable', async (t) => {
  stubFetch(t, async () => json({}));
  const result = await downloadFile(session, ref);
  assert.deepEqual(result, { unavailable: true, reason: 'metadata-missing' });
});

test('downloadFile keeps unknown metadata states retryable by throwing', async (t) => {
  stubFetch(t, async () => json({ status: 'unavailable' }));
  await assert.rejects(() => downloadFile(session, ref), /File metadata status: unavailable/);
});

test('downloadFile returns bytes for a successful download', async (t) => {
  stubFetch(t, async (input) => {
    const url = new URL(String(input), 'https://chatgpt.com');
    if (url.pathname.startsWith('/backend-api/files/download/')) {
      return json({ status: 'success', download_url: 'https://files.example.invalid/file-abc.txt', file_name: 'file-abc.txt' });
    }
    return new Response('DOCUMENT-CONTENT', { headers: { 'content-type': 'text/plain' } });
  });
  const result = await downloadFile(session, ref);
  assert.ok('data' in result);
  assert.equal(Buffer.from(result.data).toString(), 'DOCUMENT-CONTENT');
  assert.equal(result.fileName, 'file-abc.txt');
});
