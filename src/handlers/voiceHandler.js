const fs = require('fs');
const os = require('os');
const path = require('path');
const logger = require('../utils/logger');
const { synthesize, toSpeakable, logTtsError } = require('../utils/tts');

// VCに入り、自分(このアカウント)が指定チャンネルに投稿した文章を自作TTSで読み上げる。
// AIの返信生成には手を入れず、「送信された自分の発言」を拾うだけにしているので、
// 返信・自発投稿・手動投稿のどれでも同じように喋る。
//
// 注意: discord.js-selfbot-v13 3.7.1 はDAVE(VCのエンドツーエンド暗号化)に未対応。
// DiscordがDAVEを必須にしているVCでは、音声サーバーが閉鎖コード4017で接続を切る。
// その場合ライブラリは無限に再接続を試みるので、4017を見たら抜けて二度と入り直さない

const DAVE_REQUIRED_CODE = 4017;
const JOIN_DELAY_MS = [20000, 60000]; // ログイン直後に即VC入りすると機械的なので少し待つ
const REJOIN_DELAY_MS = [60000, 180000];
const MAX_QUEUE = 3; // 喋るのが追いつかない時は古い発言から捨てる

function randBetween([min, max]) {
  return min + Math.random() * (max - min);
}

function registerVoiceHandler(client) {
  const state = client.accountState;
  const voice = state.voice;
  if (!voice) return;
  const tag = `[${state.id}]`;
  if (!voice.tts.url) {
    logger.error('VOICE', `${tag} VOICE_CHANNEL_IDはあるがTTS_URLが未設定のためVCに入りません`);
    return;
  }

  const queue = [];
  let speaking = false;
  let connection = null;
  let daveBlocked = false;
  let leaving = false;

  client.on('debug', (msg) => {
    if (daveBlocked || !msg.includes('[VOICE') || !msg.includes(`closed with code ${DAVE_REQUIRED_CODE}`)) return;
    daveBlocked = true;
    logger.error(
      'VOICE',
      `${tag} 音声サーバーがDAVE(E2EE)必須を理由に接続を切りました(4017)。このライブラリはDAVE未対応なのでVCから抜けて以後入り直しません`
    );
    leave();
  });

  async function join() {
    if (daveBlocked || connection) return;
    const channel = client.channels.cache.get(voice.channelId);
    if (!channel) {
      logger.error('VOICE', `${tag} VC ${voice.channelId} が見つかりません(サーバーに参加していないかIDの誤り)`);
      return;
    }
    try {
      connection = await client.voice.joinChannel(channel, { selfMute: false, selfDeaf: false });
      logger.log('VOICE', `${tag} VC「${channel.name}」に入りました`);
      connection.once('disconnect', () => {
        connection = null;
        if (leaving || daveBlocked) return;
        logger.log('VOICE', `${tag} VCから切断されたので、しばらくして入り直します`);
        setTimeout(join, randBetween(REJOIN_DELAY_MS)).unref();
      });
    } catch (err) {
      connection = null;
      logger.error('VOICE', `${tag} VCに入れませんでした: ${err?.message || err}`);
    }
  }

  function leave() {
    leaving = true;
    queue.length = 0;
    const conn = connection || client.voice.connection;
    connection = null;
    try {
      conn?.disconnect();
    } catch {
      // 既に切れている
    }
  }

  async function speakNext() {
    if (speaking) return;
    const text = queue.shift();
    if (!text) return;
    if (!connection) {
      queue.length = 0;
      return;
    }
    speaking = true;
    const file = path.join(os.tmpdir(), `aicord-tts-${state.id}-${Date.now()}.audio`);
    try {
      fs.writeFileSync(file, await synthesize(text, voice.tts));
      // playAudioにNodeのストリームを渡すと、ライブラリの判定(Web標準のReadableStreamかどうか)を
      // すり抜けてffmpegに入力が渡らないので、一度ファイルに書いてパスで渡す
      await new Promise((resolve) => {
        const dispatcher = connection.playAudio(file);
        dispatcher.once('finish', resolve);
        dispatcher.once('error', (err) => {
          logger.error('VOICE', `${tag} 再生に失敗しました: ${err.message}`);
          resolve();
        });
      });
    } catch (err) {
      logTtsError(state.id, err);
    } finally {
      fs.rm(file, { force: true }, () => {});
      speaking = false;
      speakNext();
    }
  }

  client.on('messageCreate', (message) => {
    if (message.author?.id !== client.user?.id) return;
    if (message.channelId !== voice.textChannelId) return;
    if (!connection || daveBlocked) return;
    if (state.commandPrefix && message.content.startsWith(state.commandPrefix)) return;
    const text = toSpeakable(message.content);
    if (!text) return;
    queue.push(text);
    while (queue.length > MAX_QUEUE) queue.shift();
    speakNext();
  });

  client.once('ready', () => {
    setTimeout(join, randBetween(JOIN_DELAY_MS)).unref();
  });
}

module.exports = { registerVoiceHandler };
