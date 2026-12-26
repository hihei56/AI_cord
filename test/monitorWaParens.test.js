const test = require('node:test');
const assert = require('node:assert');
const { isWaEndingOnlyReason } = require('../src/utils/selfMonitor');

test('括弧内の人格設定の説明は他の問題に数えない(issue #112)', () => {
  assert.ok(isWaEndingOnlyReason('語尾に「だわ」を使用しており、設定の口調（男性的で敬語なし・一人称省略）と大きく異なる。'));
  // 括弧の外で一人称を問題にしていれば報告する
  assert.ok(!isWaEndingOnlyReason('語尾に「だわ」を使い、一人称も「私」になっている'));
});
