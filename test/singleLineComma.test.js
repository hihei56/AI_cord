const test = require('node:test');
const assert = require('node:assert');
const { toSingleLine } = require('../src/utils/aiClient');

test('文頭の感動詞の後の読点は空白にする(issue #110)', () => {
  assert.equal(toSingleLine('お、結構上がったね💸'), 'お 結構上がったね💸');
  assert.equal(toSingleLine('まあ、そうだね'), 'まあ そうだね');
  assert.equal(toSingleLine('今日は寒いね。で、どうする'), '今日は寒いね で どうする');
  // 文中の読点はこれまでどおり消す
  assert.equal(toSingleLine('昨日の試合、結構おもろかった'), '昨日の試合結構おもろかった');
});
