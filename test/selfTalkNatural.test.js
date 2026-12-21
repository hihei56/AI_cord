const test = require('node:test');
const assert = require('node:assert');
const { isTooSimilarToRecent, isHypotheticalJoke } = require('../src/utils/aiClient');
const humanTiming = require('../src/utils/humanTiming');
const { availableActions } = require('../src/handlers/agentHandler');

test('仮定の作り話を「〜わ」終わりでも弾く', () => {
  assert.ok(isHypotheticalJoke('ガソリンがまた上がったらドライブ行く気失せるわ'));
  assert.ok(!isHypotheticalJoke('ガソリンまた上がってるわ'));
});

test('本人がほぼ使わない語尾を連発させない', () => {
  const corpusLines = Array.from({ length: 200 }, (_, i) => (i < 1 ? 'まじかわ' : `それはそうだよね${i}`));
  const st = { corpusLines };
  const recent = ['電車乗り遅れまくって笑えるわ'];
  assert.ok(isTooSimilarToRecent('最近ガチャで時間溶けたわ', recent, st));
  assert.ok(!isTooSimilarToRecent('最近ガチャで時間溶けたよね', recent, st));
  // コーパスがなければ直近3回までは許す
  assert.ok(!isTooSimilarToRecent('最近ガチャで時間溶けたわ', recent, null));
});

test('人間が最近話しているチャンネルでは独り言を出さない', () => {
  const now = Date.now();
  const human = { createdTimestamp: now - 5 * 60000, author: { bot: false, id: 'h' }, webhookId: null };
  const ch = { messages: { cache: new Map([['1', human]]) } };
  assert.ok(humanTiming.humansRecentlyActive(ch, now));
  human.createdTimestamp = now - 60 * 60000;
  assert.ok(!humanTiming.humansRecentlyActive(ch, now));
});

test('人間が話している間はエージェントも話題振りをしない', () => {
  const client = { guilds: { cache: new Map() }, channels: { cache: new Map() } };
  assert.deepStrictEqual(availableActions(client, 'c', { minutesSinceHuman: 5 }), ['wait', 'reply']);
});
