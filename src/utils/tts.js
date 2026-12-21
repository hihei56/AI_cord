const logger = require('./logger');

// 自作の音声合成サーバーに文章を渡し、音声ファイル(wav等)のBufferを受け取る。
// 自作モデルの公開の仕方はまちまちなので、よくある3通りに対応する。
//   voicevox: VOICEVOX互換API(VOICEVOX / AivisSpeech / COEIROINK等)。
//             POST /audio_query?text=&speaker= → POST /synthesis?speaker= の2段階
//   sbv2:     Style-Bert-VITS2のAPIサーバー。GET /voice?text=&model_id=&speaker_id=&style=
//   http:     汎用。POST {url} に JSON {"text": ..., "speaker": ...} を送り、本文の音声をそのまま受け取る
// 返ってきた音声はffmpegが読める形式なら何でもよい(wav/mp3/ogg)
async function synthesize(text, opts) {
  const base = String(opts.url || '').replace(/\/+$/, '');
  if (!base) throw new Error('TTS_URLが未設定です');
  const timeout = AbortSignal.timeout(opts.timeoutMs || 30000);
  const mode = opts.mode || 'voicevox';

  let res;
  if (mode === 'voicevox') {
    const speaker = encodeURIComponent(opts.speaker ?? '0');
    const q = await fetch(`${base}/audio_query?text=${encodeURIComponent(text)}&speaker=${speaker}`, { method: 'POST', signal: timeout });
    if (!q.ok) throw new Error(`audio_queryが失敗しました: HTTP ${q.status}`);
    const query = await q.json();
    if (opts.speedScale) query.speedScale = opts.speedScale;
    res = await fetch(`${base}/synthesis?speaker=${speaker}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(query),
      signal: timeout
    });
  } else if (mode === 'sbv2') {
    const params = new URLSearchParams({ text, language: 'JP' });
    if (opts.speaker !== undefined && opts.speaker !== '') params.set('model_id', String(opts.speaker));
    if (opts.style) params.set('style', opts.style);
    res = await fetch(`${base}/voice?${params}`, { signal: timeout });
  } else if (mode === 'http') {
    res = await fetch(base, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, speaker: opts.speaker }),
      signal: timeout
    });
  } else {
    throw new Error(`TTS_MODEが不明です: ${mode}(voicevox / sbv2 / http のどれか)`);
  }

  if (!res.ok) throw new Error(`音声合成が失敗しました: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 100) throw new Error(`音声合成の結果が空です(${buf.length}バイト)`);
  return buf;
}

// 読み上げると変になる部分を落とす。URL・メンション・カスタム絵文字・コードブロックは
// そのまま読ませると「エイチティーティーピーエス…」と延々喋るので消す
function toSpeakable(text, maxChars = 120) {
  let t = String(text || '')
    .replace(/```[\s\S]*?```/g, '')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/<a?:\w+:\d+>/g, '')
    .replace(/<[@#][!&]?\d+>/g, '')
    .replace(/[*_~`|>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (t.length > maxChars) t = t.slice(0, maxChars);
  return t;
}

function logTtsError(accountId, err) {
  logger.error('TTS', `[${accountId}] ${err.message}`);
}

module.exports = { synthesize, toSpeakable, logTtsError };
