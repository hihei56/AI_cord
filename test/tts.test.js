const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { synthesize, toSpeakable } = require('../src/utils/tts');

function mockServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

test('toSpeakable: URL・メンション・カスタム絵文字・コードを読まない', () => {
  assert.strictEqual(toSpeakable('見て https://x.com/a <@123> <:w:456> `a` ```js\nx\n``` だよ'), '見て a だよ');
  assert.strictEqual(toSpeakable('あ'.repeat(200), 120).length, 120);
});

test('voicevox: audio_query→synthesisの2段階で音声を返す', async () => {
  const calls = [];
  const server = await mockServer((req, res) => {
    calls.push(req.url);
    if (req.url.startsWith('/audio_query')) return res.end(JSON.stringify({ speedScale: 1 }));
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      assert.strictEqual(JSON.parse(body).speedScale, 1.2);
      res.end(Buffer.alloc(500, 1));
    });
  });
  const url = `http://127.0.0.1:${server.address().port}/`;
  const buf = await synthesize('こんにちは', { url, mode: 'voicevox', speaker: '3', speedScale: 1.2 });
  server.close();
  assert.strictEqual(buf.length, 500);
  assert.match(calls[0], /^\/audio_query\?text=%E3%81%93.*&speaker=3$/);
  assert.strictEqual(calls[1], '/synthesis?speaker=3');
});

test('sbv2: GET /voice にmodel_idとstyleを付ける', async () => {
  let got;
  const server = await mockServer((req, res) => {
    got = new URL(req.url, 'http://x');
    res.end(Buffer.alloc(300));
  });
  await synthesize('やあ', { url: `http://127.0.0.1:${server.address().port}`, mode: 'sbv2', speaker: '1', style: 'Happy' });
  server.close();
  assert.strictEqual(got.pathname, '/voice');
  assert.strictEqual(got.searchParams.get('text'), 'やあ');
  assert.strictEqual(got.searchParams.get('model_id'), '1');
  assert.strictEqual(got.searchParams.get('style'), 'Happy');
});

test('失敗・空の応答はエラーにする', async () => {
  const server = await mockServer((req, res) => {
    res.statusCode = req.url.startsWith('/bad') ? 500 : 200;
    res.end('');
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  await assert.rejects(synthesize('a', { url: `${base}/bad`, mode: 'http' }), /HTTP 500/);
  await assert.rejects(synthesize('a', { url: `${base}/ok`, mode: 'http' }), /空です/);
  server.close();
});
