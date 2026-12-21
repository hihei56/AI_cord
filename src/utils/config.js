const fs = require('fs');
const path = require('path');
const logger = require('./logger');

const CONFIG_DIR = path.join(__dirname, '..', '..', 'config');

function readText(relativePath) {
  return fs.readFileSync(path.join(CONFIG_DIR, relativePath), 'utf-8').trim();
}

const settings = JSON.parse(readText('settings.json'));
const selfTalkPrompt = readText(path.join('prompts', 'self_talk.txt'));

// personaNameがnull/空文字(人格を設定しないアカウント)ならファイルを読まず空文字を返す。
// CORPUS_FILE[_N]は拡張子込みで書く仕様なのに対しPERSONA[_N]は拡張子無しの仕様なので、
// 混同して".txt"を付けて指定されても二重拡張子(*.txt.txt)にならないよう吸収する
function readPersona(personaName) {
  if (!personaName) return '';
  const fileName = personaName.endsWith('.txt') ? personaName : `${personaName}.txt`;
  return readText(path.join('personas', fileName));
}

// PERSONA[_N]を明示的に空文字か"none"にすると人格無し(null)になる。
// 環境変数自体が未指定(undefined)の時だけ既定の'default'にフォールバックする。
// このフォールバックは今まで完全にサイレントだったため、複数アカウント運用時に
// PERSONA_Nの書き忘れ・タイプミスで意図せずdefaultペルソナのまま動いてしまい、
// 「そのアカウントだけ人格が違う/消えた」ように見える実例が確認された
// (pm2ログを見るだけでは気づけない)。envVarLabelを渡してもらい、起動時ログに
// 警告として残すことで、同じ調査を毎回チャットで行わずに済むようにする
function resolvePersonaName(envVal, envVarLabel) {
  if (envVal === undefined) {
    if (envVarLabel) {
      logger.log('CONFIG', `⚠️ ${envVarLabel}が.envに未設定のため、既定のdefaultペルソナで起動します(意図した動作でなければ.envに${envVarLabel}を追加してください)`);
    }
    return 'default';
  }
  if (envVal === '' || envVal.toLowerCase() === 'none') return null;
  return envVal;
}

function corpusPathFor(corpusFile) {
  return path.join(CONFIG_DIR, 'corpus', corpusFile || settings.markov?.corpusFile || 'default.txt');
}

function presenceFor(presenceFile) {
  return JSON.parse(readText(path.join('presence', presenceFile || settings.presenceFile || 'default.json')));
}

function numEnv(name) {
  return process.env[name] !== undefined ? Number(process.env[name]) : undefined;
}

function boolEnv(name) {
  if (process.env[name] === undefined) return undefined;
  return process.env[name].toLowerCase() === 'true' || process.env[name] === '1';
}

function idListEnv(envVal) {
  if (!envVal) return [];
  return envVal.split(',').map((id) => id.trim()).filter(Boolean);
}

// !pause/!set channel等をロール経由で実行できる既定のロールID。サーバーによって
// 持ってるロールが違うので複数許可する。ロールIDは秘密情報ではないのでハードコードしてよく、
// .envで ALLOWED_COMMAND_ROLE_ID[_N] にカンマ区切りで指定すれば上書きできる
// 全アカウント共通で動作させるサーバー(.envのALLOWED_GUILD_ID[_N]に加えて掛け持ちする)。
// 初回起動時の初期値で、以降は !guild add/remove で変更する(data/guilds-<id>.jsonに保存)
const DEFAULT_GUILD_IDS = ['1551952305958424616'];

function resolveGuildIds(envVal) {
  return [...new Set([...idListEnv(envVal), ...DEFAULT_GUILD_IDS])];
}

const DEFAULT_COMMAND_ROLE_IDS = ['1495971497016164492', '1543226849788825620'];

// アカウントごとに返信の言語を固定する(.envのREPLY_LANGUAGE[_N])。未設定・offなら
// 固定せず日本語で喋る。以前は未設定の全アカウントがタミル語(アカウント2はヒンディー語)に
// なる既定値があったが、不要になったので既定では固定しない
function resolveReplyLanguage(envVal) {
  if (!envVal || envVal.toLowerCase() === 'off') return null;
  return envVal;
}

function resolveCommandRoleIds(envVal) {
  if (!envVal) return DEFAULT_COMMAND_ROLE_IDS;
  return envVal.split(',').map((id) => id.trim()).filter(Boolean);
}

// 起動時点のAIモード。!set mode で切り替えても再起動でmarkovに戻ってしまうので、
// finetuneモードを常用したいアカウントは AI_MODE[_N]=finetune を設定しておく
function resolveAiMode(envVal) {
  return envVal === 'finetune' ? 'finetune' : 'markov';
}

// アカウントごとにコマンドprefixを分ける(同じ!だとどのアカウント宛てか紛らわしいため)。
// .envで COMMAND_PREFIX[_N] を設定すれば上書きできる
const DEFAULT_COMMAND_PREFIXES = { 1: 'toku!', 2: 'sui!', 3: 'mi!', 4: 'ren!', 5: 'aka!', 6: 'yuki!' };

// 特別な呼び方をしたい相手だけ config/nicknames.json に { "ユーザーID": "呼び名" }
// で個別登録する。登録が無いユーザーは今まで通りDiscordのusernameで呼ぶ
function loadNicknames() {
  try {
    return JSON.parse(readText('nicknames.json'));
  } catch {
    return {};
  }
}

// VCに入って自作の音声合成で喋る機能(src/handlers/voiceHandler.js)の設定。
// VOICE_CHANNEL_ID[_N]が無いアカウントはVCに一切入らない(オプトイン)。
// TTS_URL等は番号付きが無ければ無印を全アカウント共通で使う
function resolveVoice(suffix) {
  const env = (name) => process.env[`${name}${suffix}`] ?? process.env[name];
  const channelId = process.env[`VOICE_CHANNEL_ID${suffix}`];
  if (!channelId) return null;
  return {
    channelId,
    // 読み上げるのはこのチャンネルでの自分の発言。未指定ならVC付属のテキストチャット
    textChannelId: process.env[`VOICE_TEXT_CHANNEL_ID${suffix}`] || channelId,
    tts: {
      url: env('TTS_URL'),
      mode: env('TTS_MODE') || 'voicevox',
      speaker: env('TTS_SPEAKER'),
      style: env('TTS_STYLE'),
      speedScale: env('TTS_SPEED') !== undefined ? Number(env('TTS_SPEED')) : undefined
    }
  };
}

// アカウントは .env の DISCORD_TOKEN(無印、後方互換用) と
// DISCORD_TOKEN_2, DISCORD_TOKEN_3... (2つ目以降)から読み込む。
// 無印だけならこれまで通り単一アカウントとして動く。
function loadAccounts() {
  const accounts = [];

  if (process.env.DISCORD_TOKEN) {
    accounts.push({
      id: '1',
      discordToken: process.env.DISCORD_TOKEN,
      allowedGuildIds: resolveGuildIds(process.env.ALLOWED_GUILD_ID),
      allowedChannelId: process.env.ALLOWED_CHANNEL_ID,
      testChannelId: process.env.TEST_CHANNEL_ID,
      allowedReplyUserIds: idListEnv(process.env.ALLOWED_REPLY_USER_IDS),
      personaName: resolvePersonaName(process.env.PERSONA, 'PERSONA'),
      corpusFile: process.env.CORPUS_FILE,
      presenceFile: process.env.PRESENCE_FILE,
      // アカウント単位でAIモデルを上書きしたい場合(同じプロバイダ内で複数モデルを
      // 使い分けたい時など)。未指定ならプロバイダの既定モデルをそのまま使う
      chatModel: process.env.CHAT_MODEL,
      cooldownSecondsOverride: numEnv('COOLDOWN_SECONDS'),
      replyChanceMultiplierOverride: numEnv('REPLY_CHANCE_MULTIPLIER'),
      commandRoleIds: resolveCommandRoleIds(process.env.ALLOWED_COMMAND_ROLE_ID),
      // ロールを持っていなくても、ここに書いたユーザーIDならコマンドを実行できる
      commandUserIds: idListEnv(process.env.ALLOWED_COMMAND_USER_IDS),
      commandPrefix: process.env.COMMAND_PREFIX || DEFAULT_COMMAND_PREFIXES[1] || settings.commandPrefix || '!',
      finetuneBaseUrl: process.env.FINETUNE_BASE_URL,
      finetuneApiKey: process.env.FINETUNE_API_KEY,
      finetuneModel: process.env.FINETUNE_MODEL,
      aiMode: resolveAiMode(process.env.AI_MODE),
      // trueにすると、返信生成でLLMによる言い換えよりマルコフ連鎖の下書きを
      // 優先する(下書きの言い回しをできるだけ活かし、人格の口調は軽く添える
      // 程度に留める+下書きをそのまま採用する確率/最低文字数も緩和される)。
      // ペルソナの指示をできるだけ削り、コーパスの口調自体を主役にしたい
      // アカウント(discord_cutiest等)向け
      markovPriority: boolEnv('MARKOV_PRIORITY') ?? false,
      markovDirectReplyChanceOverride: numEnv('MARKOV_DIRECT_REPLY_CHANCE'),
      markovDirectReplyMinLengthOverride: numEnv('MARKOV_DIRECT_REPLY_MIN_LENGTH'),
      // 自発投稿(selfTalk)・AI同士の掛け合いの一部を、LLM生成のテキストの代わりに
      // Klipyで検索したGIFをそのまま貼るだけの投稿にする機能用。カンマ区切りで
      // 複数指定でき、投稿のたびにランダムに1つ選んで検索する。未指定ならこの
      // アカウントはGIF投稿を一切しない(オプトイン)
      gifGenres: idListEnv(process.env.GIF_GENRE),
      // trueにすると、他機能の有効/無効に関係なく単独で一定間隔ごとに、直近の
      // ニュース見出しをネタにした自発投稿(newsPostHandler.js)をする
      newsPostEnabled: boolEnv('NEWS_POST') ?? false,
      // 会話での役割(knower=物知り / tsukkomi=ツッコミ / boke=ボケ / listener=聞き役)。
      // settings.jsonのrolesに定義がある名前だけ有効。未指定なら役割なし(従来通り)
      charRole: process.env.ROLE || null,
      replyLanguage: resolveReplyLanguage(process.env.REPLY_LANGUAGE),
      voice: resolveVoice('')
    });
  }

  let i = accounts.length > 0 ? 2 : 1;
  while (process.env[`DISCORD_TOKEN_${i}`]) {
    accounts.push({
      id: String(i),
      discordToken: process.env[`DISCORD_TOKEN_${i}`],
      allowedGuildIds: resolveGuildIds(process.env[`ALLOWED_GUILD_ID_${i}`]),
      allowedChannelId: process.env[`ALLOWED_CHANNEL_ID_${i}`],
      testChannelId: process.env[`TEST_CHANNEL_ID_${i}`],
      allowedReplyUserIds: idListEnv(process.env[`ALLOWED_REPLY_USER_IDS_${i}`]),
      personaName: resolvePersonaName(process.env[`PERSONA_${i}`], `PERSONA_${i}`),
      corpusFile: process.env[`CORPUS_FILE_${i}`],
      presenceFile: process.env[`PRESENCE_FILE_${i}`],
      chatModel: process.env[`CHAT_MODEL_${i}`],
      cooldownSecondsOverride: numEnv(`COOLDOWN_SECONDS_${i}`),
      replyChanceMultiplierOverride: numEnv(`REPLY_CHANCE_MULTIPLIER_${i}`),
      commandRoleIds: resolveCommandRoleIds(process.env[`ALLOWED_COMMAND_ROLE_ID_${i}`]),
      // 番号付きが未設定なら無印のALLOWED_COMMAND_USER_IDSを全アカウント共通で使う
      commandUserIds: idListEnv(process.env[`ALLOWED_COMMAND_USER_IDS_${i}`] ?? process.env.ALLOWED_COMMAND_USER_IDS),
      commandPrefix: process.env[`COMMAND_PREFIX_${i}`] || DEFAULT_COMMAND_PREFIXES[i] || settings.commandPrefix || '!',
      finetuneBaseUrl: process.env[`FINETUNE_BASE_URL_${i}`],
      finetuneApiKey: process.env[`FINETUNE_API_KEY_${i}`],
      finetuneModel: process.env[`FINETUNE_MODEL_${i}`],
      aiMode: resolveAiMode(process.env[`AI_MODE_${i}`]),
      markovPriority: boolEnv(`MARKOV_PRIORITY_${i}`) ?? false,
      markovDirectReplyChanceOverride: numEnv(`MARKOV_DIRECT_REPLY_CHANCE_${i}`),
      markovDirectReplyMinLengthOverride: numEnv(`MARKOV_DIRECT_REPLY_MIN_LENGTH_${i}`),
      gifGenres: idListEnv(process.env[`GIF_GENRE_${i}`]),
      newsPostEnabled: boolEnv(`NEWS_POST_${i}`) ?? false,
      charRole: process.env[`ROLE_${i}`] || null,
      replyLanguage: resolveReplyLanguage(process.env[`REPLY_LANGUAGE_${i}`]),
      voice: resolveVoice(`_${i}`)
    });
    i++;
  }

  // アカウントごとに少しずつ挙動をずらす(明示的に指定されていれば手動の値を優先)。
  // 全アカウントが全く同じタイミング・確率で動くと機械的に見えるため、
  // 何も設定しなくてもインデックスに応じて自動でクールダウンと返信確率をずらす。
  return accounts.map((acc, index) => ({
    ...acc,
    cooldownSeconds: acc.cooldownSecondsOverride ?? settings.cooldownSeconds + index * 15,
    replyChanceMultiplier: acc.replyChanceMultiplierOverride ?? 1 - index * 0.1,
    // markovPriorityが有効なアカウントは、明示上書きが無ければ下書きをそのまま
    // 採用する確率/最低文字数も緩め(既定0.5/2文字)、他アカウントの設定
    // (config/settings.jsonのmarkov.directReplyChance等)には影響しない
    markovDirectReplyChance:
      acc.markovDirectReplyChanceOverride ?? (acc.markovPriority ? 0.5 : settings.markov?.directReplyChance ?? 0),
    markovDirectReplyMinLength:
      acc.markovDirectReplyMinLengthOverride ?? (acc.markovPriority ? 2 : settings.markov?.directReplyMinLength ?? 0)
  }));
}

module.exports = {
  ...settings,
  selfTalkPrompt,
  readPersona,
  corpusPathFor,
  presenceFor,
  resolveCommandRoleIds,
  nicknames: loadNicknames(),
  accounts: loadAccounts()
};
