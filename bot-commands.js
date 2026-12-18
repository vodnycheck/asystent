'use strict';

const crypto = require('node:crypto');
const settings = require('./bot-settings');
const originals = require('./originals');
const loadTime = require('./load-time');

const menu = [
  { command: 'help', description: 'Команды и возможности бота' },
  { command: 'model', description: 'Выбранная модель: local или openrouter' },
  { command: 'originals', description: 'Оригиналы: последняя проверка или YYYY-MM-DD' },
];

function modelText(db, config, env, changed = false) {
  const effective = settings.effectiveEnv(db, { ...env, TELEGRAM_CHAT_ID: String(config.chatId) });
  const mode = effective.SUMMARY_BACKEND;
  const label = mode === 'local' ? 'локальная' : 'OpenRouter';
  const model = mode === 'local' ? (env.OLLAMA_SUMMARY_MODEL || 'qwen3:8b') :
    (env.OPENROUTER_SUMMARY_MODEL || 'google/gemini-3.8-flash');
  return [`🧠 Режим обработки объявлений: ${label}`, `Модель: ${model}`,
    'Фильтрация, сокращение на польском и перевод на русский используют эту модель.',
    'Автоматического переключения провайдера или модели нет.',
    changed ? 'Выбор сохранён и действует для следующих запусков обработки.' : ''].filter(Boolean).join('\n');
}

function helpText() {
  return ['Команды бота:', '/help — эта справка', '/model — текущий режим обработки объявлений',
    '/model local — фильтрация, сокращение и перевод только локально', '/model openrouter — обработка через OpenRouter',
    '/model default — вернуть режим из локального env-файла',
    '/originals — TXT с оригиналами всех новых объявлений последней проверки, включая отфильтрованные',
    '/originals YYYY-MM-DD — все оригиналы за дату загрузки, например /originals 2026-12-14 (время Варшавы)', '',
    'Выбранный режим сохраняется после перезапуска. Сообщения и оценки приходят без LLM обработки.',
    'После проверки приходит итог: новые сообщения, изменения оценок, обработка объявлений, посещаемость и события на завтра.',
    'Новые опоздания/отсутствия и события Terminarz приходят отдельными уведомлениями без LLM. Старые записи посещаемости при первом сборе не рассылаются.',
    'На дайджесте есть кнопки «Загрузить исключённые сообщения» и «Загрузить все сообщения». Исключённые выгружаются с причинами исключения; обе кнопки относятся к этой проверке.',
    'Если все объявления исключены, карточка с кнопками приходит отдельно.',
    'Бот работает, когда компьютер включён и подключён к сети.'].join('\n');
}

function acceptUpdate(db, update, { config, env = process.env, stateKey = 'default', username } = {}) {
  if (update.callback_query) return originals.acceptUpdate(db, update, { config, stateKey });
  if (!Number.isSafeInteger(update.update_id) || update.update_id < 0) throw new Error('Invalid Telegram update ID');
  return db.transaction(() => {
    if (update.update_id < originals.nextOffset(db, stateKey)) return { accepted: false, duplicate: true };
    db.prepare(`INSERT INTO telegram_receiver_state(id,next_offset) VALUES (?,?) ON CONFLICT(id)
      DO UPDATE SET next_offset=max(next_offset,excluded.next_offset)`).run(stateKey, update.update_id + 1);
    const message = update.message;
    if (message?.chat?.type !== 'private' || String(message.chat.id) !== String(config.chatId) ||
        String(message.from?.id) !== String(config.chatId) || message.from?.is_bot || typeof message.text !== 'string' || message.text.length > 256) return { accepted: false };
    const parsed = /^\/(help|start|model|originals)(?:@([A-Za-z0-9_]+))?(?:\s+([^\n]*))?\s*$/.exec(message.text);
    if (!parsed || (parsed[2] && parsed[2].toLowerCase() !== (username || '').toLowerCase())) return { accepted: false };
    const command = parsed[1]; const argument = (parsed[3] || '').trim().toLowerCase();
    const notificationId = `bot-reply:${crypto.createHash('sha256').update(`${stateKey}:${update.update_id}`).digest('hex')}`;
    let text; let kind = 'bot_reply'; let sourceId = String(update.update_id);
    if (command === 'model') {
      const mode = argument === 'openrouter' ? 'cloud' : argument;
      if (!argument) text = modelText(db, config, env);
      else if (['local','cloud','default'].includes(mode)) {
        settings.set(db, config.chatId, mode);
        text = modelText(db, config, env, true);
      } else if (mode === 'auto') text = 'Автоматический режим удалён. Выбери /model local или /model openrouter. Текущий выбор сохранён.';
      else text = 'Используй /model local, /model openrouter или /model default.';
    } else if (command === 'originals') {
      const collection = argument ? null : db.prepare('SELECT id FROM announcement_collections ORDER BY created_at DESC,rowid DESC LIMIT 1').get();
      if (argument && !loadTime.validDate(argument)) text = 'Укажи дату загрузки в формате YYYY-MM-DD: /originals 2026-12-14. Часовой пояс — Europe/Warsaw.';
      else if (!argument && !collection) text = 'Пока нет сохранённой проверки с новыми объявлениями.';
      else {
        const exportId = argument ? `date:${argument}` : collection.id;
        const pending = db.prepare("SELECT id FROM telegram_notifications WHERE kind='announcement_originals' AND source_id=? AND delivered_at IS NULL LIMIT 1").get(exportId);
        if (pending) text = 'Запрос оригиналов уже принят. При неопределённом результате отправки потребуется проверка доставки.';
        else {
          const document = argument ? originals.exportDateText(db, argument) : originals.exportText(db, collection.id);
          if (document) { text = document; kind = 'announcement_originals'; sourceId = exportId; }
          else text = `За дату загрузки ${argument} (Europe/Warsaw) объявлений нет.`;
        }
      }
    } else text = helpText();
    db.prepare('INSERT OR IGNORE INTO telegram_notifications(id,kind,source_id,text) VALUES (?,?,?,?)').run(notificationId, kind, sourceId, text);
    return { accepted: true, command, notificationId };
  })();
}

module.exports = { menu, modelText, helpText, acceptUpdate };
