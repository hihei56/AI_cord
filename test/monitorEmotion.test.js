const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { isEmotionOnlyFalseAlarm } = require('../src/utils/selfMonitor');

const realCorpus = fs.readFileSync(path.join(__dirname, '..', 'config', 'corpus', 'default.txt'), 'utf-8').split('\n').filter(Boolean);

test('本人も感情表現を使うなら「感情的すぎる」だけの指摘は報告しない(issue #108)', () => {
  const st = { corpusLines: realCorpus };
  assert.ok(isEmotionOnlyFalseAlarm('感情的すぎてシニカルな口調と合わない', st));
  // 口調の具体的な食い違いも挙げていれば報告する
  assert.ok(!isEmotionOnlyFalseAlarm('感情的で敬語になっている', st));
  // 感情表現をほぼ使わない本人なら報告する
  const dry = { corpusLines: Array.from({ length: 200 }, (_, i) => `それはそう${i}`) };
  assert.ok(!isEmotionOnlyFalseAlarm('感情的すぎてシニカルな口調と合わない', dry));
  // コーパスが無ければ判定役を信じる
  assert.ok(!isEmotionOnlyFalseAlarm('感情的すぎてシニカルな口調と合わない', {}));
});
