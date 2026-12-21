const test = require('node:test');
const assert = require('node:assert');
const { hasEmoji } = require('../src/handlers/houseWatchHandler');

test('お🏡検知はスレタイに絵文字があるスレだけ', () => {
  assert.ok(hasEmoji('柏レイソル🏡'));
  assert.ok(hasEmoji('（📞・(ｪ)・）もしもし？警察ですか？'));
  assert.ok(!hasEmoji('エロ抱き枕カバーは、ぶっかけ用と保存用2枚必要だよな'));
  assert.ok(!hasEmoji('VIPって無くなったの？（笑）'));
  assert.ok(!hasEmoji('Apple®の新製品™ ©2026'));
});
