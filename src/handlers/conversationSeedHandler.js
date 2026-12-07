const config = require('../utils/config');
const logger = require('../utils/logger');
const { generateSelfTalk, getAIResponse, planConversationTopic, recordReply, recordMemory, compressUserMemoryIfNeeded } = require('../utils/aiClient');
const { scheduleWithJitter } = require('../utils/scheduler');
const humanTiming = require('../utils/humanTiming');
const { isOwnAccount } = require('../utils/ownAccounts');
const { resolveDisplayName, textMentionsName } = require('../utils/nicknames');
const { tryFetchGenreGif } = require('../utils/klipyGif');
const { isEmojiGifOnlyMode, pickEmojiOrGif } = require('../utils/emojiGifReply');
const usageLedger = require('../utils/usageLedger');
const { getAllClients } = require('../utils/accountRegistry');
const { CROWD } = require('../utils/crowd');
const humanPresence = require('../utils/humanPresence');

// 会話履歴に「実際は何を送ったか」をそのまま積むと、GIFのURLをLLMがテキストとして
// 解釈しようとして不自然になるため、GIFを送った時の履歴には代わりにこのプレース
// ホルダーを積む。次の話者はこれを見て「相手がGIFを送ってきた」ことだけ分かればよい
const GIF_HISTORY_PLACEHOLDER = '(GIFを送った)';

// AI同士の掛け合いで、相手を生のDiscordユーザー名(ログインハンドル)ではなく
// あだ名で呼び合わせる。優先順位はresolveDisplayNameと同じ
// (config/nicknames.jsonの個別登録 > そのサーバーのニックネーム > username)
function resolveBotDisplayName(client, channel) {
  const member = channel.guild?.members.cache.get(client.user.id);
  return resolveDisplayName(client.user, member);
}

const {
  checkIntervalMs: CHECK_INTERVAL_MS,
  checkIntervalJitter: CHECK_INTERVAL_JITTER = 0.4,
  alwaysOn: ALWAYS_ON,
  alwaysOnIntervalMs: ALWAYS_ON_INTERVAL_MS,
  quietThresholdMs: QUIET_THRESHOLD_MS = 600000,
  triggerChance: TRIGGER_CHANCE,
  minTurns: MIN_TURNS,
  maxTurns: MAX_TURNS,
  continueChance: CONTINUE_CHANCE,
  turnDelayMinMs: TURN_DELAY_MIN_MS,
  turnDelayMaxMs: TURN_DELAY_MAX_MS,
  botReplyChance: BOT_REPLY_CHANCE = 0,
  botReplyCooldownMs: BOT_REPLY_COOLDOWN_MS = 600000
} = config.conversationSeed;


// チャンネルが「盛り上げ対象」かどうか。「ユーザーが一定時間会話しなかったら
// AI同士が自発的に会話する」という要件なので、直近の"人間の"発言が
// quietThresholdMs以上前かどうかで判定する(AI同士の発言はここでは見ない。
// AIが喋ってる間は"賑やか"扱いにしてしまうと、ユーザーが実際は何時間も
// 発言していなくてもAI同士のやり取りだけで延々"賑やか"と誤判定され続けてしまうため)。
// 直近フェッチした範囲に人間の発言が1件も無ければ、誰も一度も発言していない
// 完全な無人チャンネルの可能性が高く、そここそ最優先で賑やかすべき対象なので
// true(対象)扱いにする
const QUIET_CHECK_LIMIT = 20;

async function isChannelQuiet(channel) {
  try {
    // 直近20件はmessageCreateで受信済みならキャッシュにある。足りない時だけfetchする
    const recent =
      channel.messages.cache.size >= QUIET_CHECK_LIMIT ? channel.messages.cache : await channel.messages.fetch({ limit: QUIET_CHECK_LIMIT });
    const lastHuman = [...recent.values()]
      .sort((a, b) => b.createdTimestamp - a.createdTimestamp)
      .slice(0, QUIET_CHECK_LIMIT)
      .find(humanPresence.isHuman);
    if (!lastHuman) return true;
    return Date.now() - lastHuman.createdTimestamp > QUIET_THRESHOLD_MS;
  } catch (err) {
    // 判定できない時は「賑やか」扱いにして何もしない。権限不足などで毎回失敗している場合に
    // 気付けるようログは残す
    logger.error('SEED', `過疎チェックに失敗 (#${channel.name || channel.id}): ${err.message}`);
    return false;
  }
}

function pickPair(clients) {
  const shuffled = [...clients].sort(() => Math.random() - 0.5);
  return [shuffled[0], shuffled[1]];
}

// alwaysOnモード用: ランダムではなく全アカウントを順繰りに回す。
// (0,1) → (1,2) → (2,3) → (3,0) → ... と隣接ペアを巡回することで、
// 特定のアカウントだけ喋り続けて他が放置される偏りを防ぎ、全アカウントが
// 均等に参加している「過熱感」を出す
let rotationIndex = 0;
function pickRotationPair(clients) {
  const a = clients[rotationIndex % clients.length];
  const b = clients[(rotationIndex + 1) % clients.length];
  rotationIndex = (rotationIndex + 1) % clients.length;
  return [a, b];
}

function sharedChannels(clientA, clientB) {
  return clientA.accountState.channelStore
    .listChannels()
    .filter((id) => clientB.accountState.channelStore.isAllowedChannel(id));
}

function randomTurnCount() {
  return MIN_TURNS + Math.floor(Math.random() * (MAX_TURNS - MIN_TURNS + 1));
}

function turnDelay() {
  return TURN_DELAY_MIN_MS + Math.random() * (TURN_DELAY_MAX_MS - TURN_DELAY_MIN_MS);
}

// typing表示を出してから即座に送信すると、応答が速い時は一瞬で消えて実質見えないため、
// 最低限これだけは表示され続けるよう間を空ける
const TYPING_MIN_VISIBLE_MS = 1500;

async function showTyping(channel, accountId) {
  try {
    await channel.sendTyping();
    await new Promise((r) => setTimeout(r, TYPING_MIN_VISIBLE_MS));
  } catch (err) {
    logger.error('SEED', `[${accountId}] typing表示に失敗: ${err.message}`);
  }
}

// sinceTimestamp以降に人間の発言が無いか確認する(掛け合いの途中でユーザーが
// 割り込んできたら打ち切って人間の話に譲るため)
async function humanInterruptedSince(client, channelId, sinceTimestamp) {
  const channel = client.channels.cache.get(channelId);
  if (!channel) return false;
  // sinceTimestamp以降に届いたメッセージはすべてmessageCreateでキャッシュに入っている。
  // 以前は掛け合いの1ターンごとにfetchしていた(1会話で最大10回前後のAPI呼び出し)
  return [...channel.messages.cache.values()].some((m) => m.createdTimestamp > sinceTimestamp && humanPresence.isHuman(m));
}

// 進行中の掛け合いがあるチャンネルID。alwaysOnモードは短い間隔で次のfn()が
// 発火するが、1回の掛け合いは複数ターン×turnDelayぶん時間がかかるため、
// このロックが無いと同じチャンネルで2つの掛け合いが同時進行してしまい、
// 互いのlastSentMsgが入れ替わって「直近メッセージではない古いメッセージへの
// リプライ」が発生する(Aの返信を送った直後にBが割り込んで投稿し、その後
// Aの次のターンが本来の直前メッセージ=Aの前回発言に返信すると、実際の
// チャンネル最新メッセージはB由来のものになっているため見た目がズレる)
const activeChannels = new Set();

// 掛け合いの2ターン目以降を担う共通ループ。過疎チェック起点のseedConversation
// (最初の1通はgenerateSelfTalkで新規に切り出す)と、兄弟BOTの発言に割り込む
// reactToSiblingMessage(最初の1通は割り込み先へのリプライ)の両方から、
// 「最初の1往復を終えた状態」を渡して呼び出す
// 2人で交互に話すだけだと「botが2体いる」以上に見えないため、参加者(participants)が
// 3人以上いる時は、次の話者を直前の話者以外からランダムに選ぶ(順番が決まっていない
// グループの雑談のようにする)。さらに一定確率で、次に話しそうな別のアカウントも
// 同時に入力中表示を出し、「〇〇と△△が入力中…」という複数人の気配を作る
// 次の話者の選び方はSillyTavernのグループチャット(natural/pooled order)を参考にした:
// 1) 直前の発言で名前を呼ばれた参加者がいればその人(呼ばれたのに別の人が答えると不自然)
// 2) この会話でまだ喋っていない参加者を優先(同じ2人だけで回り続けるのを防ぐ)
// 3) それ以外は「喋りやすさ」(役割のtalkativeness、無ければアカウントの返信確率倍率)で重み付けして抽選
function talkativeness(client) {
  const st = client.accountState;
  return Math.max(0.05, config.roles?.[st.charRole]?.talkativeness ?? st.replyChanceMultiplier ?? 1);
}

function nextSpeaker(participants, current, { lastText = '', spoken = null, channelId = null } = {}) {
  const others = participants.filter((c) => c !== current && !c.accountState.lockedDown);
  if (others.length === 0) return null;

  if (lastText && channelId) {
    const called = others.find((c) => {
      const ch = c.channels.cache.get(channelId);
      const name = ch ? resolveBotDisplayName(c, ch) : c.user?.username;
      return textMentionsName(lastText, name);
    });
    if (called) return called;
  }

  const notYet = spoken ? others.filter((c) => !spoken.has(c.accountState.id)) : [];
  const pool = notYet.length ? notYet : others;
  const total = pool.reduce((a, c) => a + talkativeness(c), 0);
  let r = Math.random() * total;
  for (const c of pool) {
    if ((r -= talkativeness(c)) <= 0) return c;
  }
  return pool.at(-1);
}

async function runTurns({ channelId, speaker, listener, history, lastMsg, lastSentMsg, lastActionAt, topicHint, totalTurns, roleOf, participants = null }) {
  const group = participants && participants.length > 2 ? participants : null;
  const spoken = new Set([listener.accountState.id]);
  for (let turn = 1; turn < totalTurns; turn++) {
    if (speaker.accountState.lockedDown) break;
    // 最低ターン数を超えたら確率で切り上げる(毎回律儀に上限まで続くと不自然)。
    // ai-townのleaveConversation同様、最後の発言は一定確率で「切り上げの一言」にして
    // 会話がぶつ切りで終わらないようにする(そのため終わるかどうかを発言の前に決める)
    const isLast = turn === totalTurns - 1 || (turn + 1 >= MIN_TURNS && Math.random() > CONTINUE_CHANCE);
    const closing = isLast && Math.random() < (CROWD.closingChance ?? 0.5);

    await new Promise((r) => setTimeout(r, turnDelay()));

    if (await humanInterruptedSince(speaker, channelId, lastActionAt)) {
      logger.log('SEED', `[${speaker.accountState.id}] ユーザーの発言を検知したため掛け合いを中断`);
      break;
    }

    const channel = speaker.channels.cache.get(channelId);
    if (!channel) break;

    if (group && Math.random() < (CROWD.overlapTypingChance ?? 0.5)) {
      const bystander = nextSpeaker(group, speaker, { spoken });
      bystander?.channels.cache.get(channelId)?.sendTyping().catch(() => {});
    }
    await showTyping(channel, speaker.accountState.id);

    // 絵文字/GIFのみモードでは常にどちらか一方だけを送る(LLMは一切呼ばない)。
    // 通常モードでは一定確率(turnChance、opener/選定より控えめ)でテキスト生成をせず
    // GIFだけの返信にする。掛け合いの途中に挟まることで「LLM生成の言葉の
    // 応酬」一色にならず、ぎこちなさが和らぐ
    const turnGifUrl = isEmojiGifOnlyMode()
      ? null
      : await tryFetchGenreGif(speaker.accountState, config.gif?.turnChance, config.gif?.chanceJitter);

    let reply;
    if (isEmojiGifOnlyMode()) {
      const content = await pickEmojiOrGif(speaker.accountState, lastMsg);
      lastSentMsg = await channel.send({
        content,
        reply: { messageReference: lastSentMsg.id, failIfNotExists: false }
      });
      reply = content;
      logger.log('SEED', `[${speaker.accountState.id}] (絵文字/GIF) ${content}`);
    } else if (turnGifUrl) {
      lastSentMsg = await channel.send({
        content: turnGifUrl,
        reply: { messageReference: lastSentMsg.id, failIfNotExists: false }
      });
      reply = GIF_HISTORY_PLACEHOLDER;
      logger.log('SEED', `[${speaker.accountState.id}] (GIF) ${turnGifUrl}`);
    } else {
      // 相手(listener)は人間ではなく別のAIアカウントなので、それをプロンプトに明示する。
      // 呼びかける名前は生のusernameではなくあだ名(サーバーニックネーム等)を使う
      reply = await getAIResponse(speaker.accountState, lastMsg, history, null, {
        partnerIsAi: true,
        speakerLabelOverride: resolveBotDisplayName(listener, channel),
        topicHint,
        role: closing ? 'closing' : roleOf(speaker),
        // 相手(AI)とのこれまでのやり取りの記憶を使う(ai-townの「前回の会話」と同じ考え方)
        partnerUserId: listener.user?.id
      });
      if (!reply) break;

      // 直前のメッセージへのリプライとして送る(失敗しても普通の投稿として送れれば良いので
      // failIfNotExists: falseにし、参照先が既に削除されていてもエラーにしない)
      lastSentMsg = await channel.send({
        content: reply,
        reply: { messageReference: lastSentMsg.id, failIfNotExists: false }
      });
      recordReply(speaker.accountState, reply);
      logger.log('SEED', `[${speaker.accountState.id}] ${reply}${closing ? '(切り上げ)' : ''}`);

      // AI同士のやり取りも記憶する(次に同じ相手と話す時に前の話題を拾えるように)
      const partnerName = resolveBotDisplayName(listener, channel);
      if (listener.user?.id) {
        recordMemory(speaker.accountState, listener.user.id, partnerName, lastMsg, reply);
        compressUserMemoryIfNeeded(speaker.accountState, listener.user.id, partnerName).catch((err) => logger.error('MEMORY', err));
      }
    }

    spoken.add(speaker.accountState.id);
    history.push({ author: { username: resolveBotDisplayName(speaker, channel) }, content: reply });
    lastMsg = reply;
    lastActionAt = Date.now();

    if (isLast) break;

    if (group) {
      const next = nextSpeaker(group, speaker, { lastText: reply, spoken, channelId });
      if (!next) break;
      [speaker, listener] = [next, speaker];
    } else {
      [speaker, listener] = [listener, speaker];
    }
  }
}

// 過疎ぎみのチャンネルでAI同士に何度か掛け合いをさせて連投気味に会話を起こす。
// 通常のmessageCreateトリガーは経由しない(お互いに際限なく反応し合うのを防ぐため)。
// 途中でユーザーが発言してきたら打ち切り、通常のmessageHandler(人間には普通に反応する)に譲る
async function seedConversation(clientA, clientB, channelId) {
  if (activeChannels.has(channelId)) return;
  if (!usageLedger.canStartBackground()) return;

  const channelA = clientA.channels.cache.get(channelId);
  if (!channelA) return;

  activeChannels.add(channelId);
  try {
    await usageLedger.runBackground(() => runSeedConversation(clientA, clientB, channelId, channelA));
  } finally {
    activeChannels.delete(channelId);
  }
}

async function runSeedConversation(clientA, clientB, channelId, channelA) {
  const participants = [clientA, clientB, ...pickExtraParticipants(clientA, clientB, channelId)];
  if (participants.length > 2) logger.log('SEED', `グループ会話: ${participants.map((c) => c.accountState.id).join(', ')}`);
  await showTyping(channelA, clientA.accountState.id);

  // 絵文字/GIFのみモードでは話題決め自体が不要(お題はLLMへのプロンプト材料でしかないため)
  const topicHint = isEmojiGifOnlyMode()
    ? null
    : await planConversationTopic(clientA.accountState.persona, clientB.accountState.persona);
  if (topicHint) logger.log('SEED', `[${clientA.accountState.id}⇄${clientB.accountState.id}] お題: ${topicHint}`);

  // この会話での役割分担: 両者が同じように話題を出そうとして噛み合わなかったり、
  // 逆にお互い相槌ばかりで話が広がらなかったりするのを防ぐため、話を切り出す側
  // (clientA=opener)を「話題を広げる中心役」、受け止める側(clientB)を
  // 「聞き役・相槌役」に固定する。ペア自体はpickPair/pickRotationPairで毎回
  // 入れ替わるため、長期的にはどのアカウントも両方の役を経験する
  const roleOf = (client) => (client === clientA ? 'center' : 'reactor');

  let opener, openerMsg;
  if (isEmojiGifOnlyMode()) {
    opener = await pickEmojiOrGif(clientA.accountState, null);
    openerMsg = await channelA.send(opener);
    logger.log('SEED', `[${clientA.accountState.id}] (絵文字/GIF) ${opener}`);
  } else {
    // LLM生成のテキストが続くとどうしてもぎこちなくなりがちなので、切り出し役の
    // アカウントにGIF_GENRE[_N]の設定があれば一定確率で、話し始めをテキストではなく
    // Klipy検索したGIFそのものにする(LLM呼び出しをしない)
    const openerGifUrl = await tryFetchGenreGif(clientA.accountState, config.gif?.chance, config.gif?.chanceJitter);
    if (openerGifUrl) {
      openerMsg = await channelA.send(openerGifUrl);
      opener = GIF_HISTORY_PLACEHOLDER;
      logger.log('SEED', `[${clientA.accountState.id}] (GIF) ${openerGifUrl}`);
    } else {
      opener = await generateSelfTalk(clientA.accountState, topicHint, 'center');
      if (!opener) return;
      openerMsg = await channelA.send(opener);
      recordReply(clientA.accountState, opener);
      logger.log('SEED', `[${clientA.accountState.id}] ${opener}`);
    }
  }

  const history = [{ author: { username: resolveBotDisplayName(clientA, channelA) }, content: opener }];

  await runTurns({
    channelId,
    speaker: clientB,
    listener: clientA,
    history,
    lastMsg: opener,
    // 直前に送信したメッセージ。次のターンでDiscordのリプライ機能を使って
    // 参照することで、AI同士の掛け合いも実際の会話らしく繋がって見えるようにする
    lastSentMsg: openerMsg,
    lastActionAt: Date.now(),
    topicHint,
    // 3人以上の時は全員に出番が回るよう少しターンを増やす
    totalTurns: randomTurnCount() + (participants.length - 2) * 2,
    roleOf,
    participants
  });
}

// 掛け合いに途中参加させる3人目以降。同じチャンネルを担当している兄弟アカウントから
// groupJoinChanceの確率で1人ずつ(最大groupMaxSize人まで)加える
function pickExtraParticipants(clientA, clientB, channelId) {
  const extra = [];
  const pool = getAllClients().filter(
    (c) => c !== clientA && c !== clientB && c.user && !c.accountState.lockedDown && c.accountState.channelStore.isAllowedChannel(channelId)
  );
  for (const c of pool.sort(() => Math.random() - 0.5)) {
    if (2 + extra.length >= (CROWD.groupMaxSize ?? 4)) break;
    if (Math.random() < (CROWD.groupJoinChance ?? 0.5)) extra.push(c);
  }
  return extra;
}

// チャンネルごとに、直近いつ「割り込みリプライ」を発火させたか。botReplyChance自体は
// 兄弟BOTの発言のたびに判定するが、これが無いと1つの掛け合いが終わった直後に
// 別の割り込みがまた始まり…と連鎖して、想定より頻繁にAI同士が喋り続けてしまう
const lastReactiveTriggerAt = new Map();

function canTriggerReactive(channelId) {
  const last = lastReactiveTriggerAt.get(channelId) || 0;
  return Date.now() - last >= BOT_REPLY_COOLDOWN_MS;
}

// 兄弟BOTの発言(自発投稿・通常の返信・別の掛け合いの一言、いずれも)を見て、
// 別のアカウントが一定確率でDiscordのリプライとして割り込み、そのまま短い
// 掛け合いに発展させる。過疎チェック起点のseedConversationとは別のトリガーだが、
// 進行中の掛け合いと衝突しないよう同じactiveChannelsロックを共有する
async function reactToSiblingMessage(replierClient, posterClient, channelId, triggerMsg) {
  if (activeChannels.has(channelId)) return;
  const channel = replierClient.channels.cache.get(channelId);
  if (!channel) return;

  activeChannels.add(channelId);
  lastReactiveTriggerAt.set(channelId, Date.now());
  try {
    await showTyping(channel, replierClient.accountState.id);

    const history = [{ author: { username: resolveBotDisplayName(posterClient, channel) }, content: triggerMsg.content }];

    let reply, sentMsg;
    if (isEmojiGifOnlyMode()) {
      const content = await pickEmojiOrGif(replierClient.accountState, triggerMsg.content);
      sentMsg = await channel.send({
        content,
        reply: { messageReference: triggerMsg.id, failIfNotExists: false }
      });
      reply = content;
      logger.log('SEED', `[${replierClient.accountState.id}] (割り込み絵文字/GIF) ${content}`);
    } else {
      // 割り込みリプライもGIF_GENRE設定があれば一定確率でGIFだけの反応にする
      const interruptGifUrl = await tryFetchGenreGif(replierClient.accountState, config.gif?.turnChance, config.gif?.chanceJitter);
      if (interruptGifUrl) {
        sentMsg = await channel.send({
          content: interruptGifUrl,
          reply: { messageReference: triggerMsg.id, failIfNotExists: false }
        });
        reply = GIF_HISTORY_PLACEHOLDER;
        logger.log('SEED', `[${replierClient.accountState.id}] (割り込みGIF) ${interruptGifUrl}`);
      } else {
        reply = await getAIResponse(replierClient.accountState, triggerMsg.content, history, null, {
          partnerIsAi: true,
          speakerLabelOverride: resolveBotDisplayName(posterClient, channel),
          role: 'reactor'
        });
        if (!reply) return;

        sentMsg = await channel.send({
          content: reply,
          reply: { messageReference: triggerMsg.id, failIfNotExists: false }
        });
        recordReply(replierClient.accountState, reply);
        logger.log('SEED', `[${replierClient.accountState.id}] (割り込み) ${reply}`);
      }
    }

    history.push({ author: { username: resolveBotDisplayName(replierClient, channel) }, content: reply });

    await runTurns({
      channelId,
      speaker: posterClient,
      listener: replierClient,
      history,
      lastMsg: reply,
      lastSentMsg: sentMsg,
      lastActionAt: Date.now(),
      topicHint: null,
      totalTurns: randomTurnCount(),
      roleOf: (client) => (client === replierClient ? 'reactor' : 'center')
    });
  } catch (err) {
    logger.error('SEED', err);
  } finally {
    activeChannels.delete(channelId);
  }
}

// 兄弟BOTの発言を監視し、botReplyChanceの確率で割り込みリプライを発火させる。
// 人間の発言には一切反応しない(通常のmessageHandlerが対応するため)
function registerBotReplyTrigger(clients) {
  if (!BOT_REPLY_CHANCE) return;

  for (const client of clients) {
    client.on('messageCreate', (msg) => {
      if (msg.author?.id === client.user.id) return;
      if (!isOwnAccount(msg.author?.id)) return;
      if (client.accountState.lockedDown) return;
      if (!client.accountState.guildStore.isAllowedGuild(msg.guild?.id)) return;
      if (!client.accountState.channelStore.isAllowedChannel(msg.channel.id)) return;
      if (activeChannels.has(msg.channel.id)) return;
      if (!canTriggerReactive(msg.channel.id)) return;
      // AI同士の割り込み会話は「人間が少ない時の代わり」なので、人間が2人以上いる時はしない
      if (!['empty', 'few'].includes(humanPresence.level(msg.channel))) return;
      if (Math.random() > BOT_REPLY_CHANCE) return;

      const posterClient = clients.find((c) => c.user?.id === msg.author?.id);
      if (!posterClient) return;

      if (!usageLedger.canStartBackground()) return;
      usageLedger
        .runBackground(() => reactToSiblingMessage(client, posterClient, msg.channel.id, msg))
        .catch((err) => logger.error('SEED', err));
    });
  }
}

// AIだけで常時チャットを動かす(config/settings.jsonのconversationSeed.alwaysOn)モード。
// 有効な場合、trigger確率を無視して、より短い間隔(alwaysOnIntervalMs)でチェックする。
// ただし「ユーザーが一定時間会話しなかったらAI同士が自発的に会話する」という
// 要件自体はalwaysOnかどうかに関わらず常に適用する(以前はalwaysOn時に
// isChannelQuietの判定ごと丸ごとスキップしていたため、ユーザーが実際に
// 会話中でもお構いなしにAI同士が割り込んで喋り続けてしまっていた)。
// alwaysOnはあくまで「チェックの頻度を上げ、ダイス判定(triggerChance)を
// 省略する」ことだけを意味し、ユーザーの発言を待つかどうかには関与しない
function registerConversationSeedHandler(clients) {
  if (clients.length < 2) return;
  // aiPosting.enabled=falseならAI同士の掛け合い・割り込みリプライも起動しない
  if (config.aiPosting?.enabled === false) return;

  registerBotReplyTrigger(clients);

  const intervalMs = ALWAYS_ON ? ALWAYS_ON_INTERVAL_MS || CHECK_INTERVAL_MS : CHECK_INTERVAL_MS;

  // setIntervalの完全固定周期だとチェックタイミングが規則的になるため、
  // ここも毎回ランダムな待機時間で次回をスケジュールする
  const schedule = ALWAYS_ON ? (fn) => scheduleWithJitter(intervalMs, CHECK_INTERVAL_JITTER, fn) : (fn) => humanTiming.scheduleHumanLike(intervalMs, fn);
  schedule(async () => {
    if (!ALWAYS_ON && Math.random() > TRIGGER_CHANCE) return;
    // 上限到達後に過疎チェック(履歴fetch)だけ空回りさせない
    if (!usageLedger.canStartBackground()) return;

    const [clientA, clientB] = ALWAYS_ON ? pickRotationPair(clients) : pickPair(clients);
    if (!clientA?.user || !clientB?.user) return;
    if (clientA.accountState.lockedDown || clientB.accountState.lockedDown) return;

    const channels = sharedChannels(clientA, clientB);
    for (const channelId of channels) {
      const channel = clientA.channels.cache.get(channelId);
      if (!channel) continue;
      // 人がいない時間帯に延々AI同士で話していると機械的に見えるので、時間帯の活動量で間引く。
      // 自分たちの最後の発言に誰も反応していない所でも、新しい会話を始めない
      if (!ALWAYS_ON && (!humanTiming.activeNow(channel.guild?.id) || humanTiming.waitingForReply(channel))) continue;
      if (await isChannelQuiet(channel)) {
        // awaitせずファイア&フォーゲットにする: ここでawaitすると1つの掛け合いが
        // 終わるまで次のスケジュールが始まらず直列になってしまい、alwaysOnで
        // 短い間隔を設定しても複数の掛け合いが同時進行せず賑やかさが出ない
        seedConversation(clientA, clientB, channelId).catch((err) => logger.error('SEED', err));
        break;
      }
    }
  });
}

// 自律エージェント(agentHandler)が「AI同士の掛け合いを始める」を行動として選んだ時に使う
function isSeedActive(channelId) {
  return activeChannels.has(channelId);
}

module.exports = { registerConversationSeedHandler, seedConversation, isSeedActive };
