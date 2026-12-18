'use strict';

const loadTime = require('./load-time');
const originals = require('./originals');

function initialize(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS collection_runs (
    id TEXT PRIMARY KEY, started_at TEXT NOT NULL, completed_at TEXT NOT NULL,
    report_json TEXT NOT NULL, notification_id TEXT NOT NULL UNIQUE
  )`);
}

function reviewReason(job) {
  let decision = {};
  try { decision = JSON.parse(job.decision_json || '{}'); } catch { /* use safe default */ }
  if (job.status === 'error') return 'ошибка обработки; оригинал сохранён';
  if (decision.verification) return 'проверка не подтвердила точность результата';
  if (/Brak wyodrębnionych dowodów/u.test(decision.reason_pl || '')) return 'не удалось извлечь подтверждающие фрагменты';
  return 'не удалось надёжно определить применимость к вашему классу';
}

function build(db, report) {
  const counts = report.counts || {};
  const ids = [...new Set(report.announcementIds || [])];
  const jobs = ids.map(id => db.prepare('SELECT status,decision_json,source_json FROM announcement_jobs WHERE source_id=?').get(id))
    .filter(Boolean);
  const states = {};
  for (const job of jobs) states[job.status] = (states[job.status] || 0) + 1;
  const stamp = loadTime.normalizeTimestamp(report.startedAt);
  const local = stamp ? new Intl.DateTimeFormat('ru-RU', { timeZone: loadTime.TIME_ZONE,
    dateStyle: 'short', timeStyle: 'short' }).format(new Date(stamp.replace(' ', 'T') + 'Z')) : '—';
  const monitoring = report.monitoring || {};
  const warning = report.processingError || ['review','error','pending','processing'].some(status => states[status]) ||
    !['ok','baseline'].includes(monitoring.attendance?.status) || monitoring.calendar?.status !== 'ok';
  const resultCount = (value, label) => Number.isInteger(value) ? `${label} ${value}` : 'не проверено';
  const lines = [`${warning ? '⚠️' : '✅'} Проверка Librus · ${local} (Варшава)`,
    `Сообщения: ${resultCount(counts.messages, 'новых')}.`,
    `Оценки: ${resultCount(counts.grades, 'изменений по предметам')}${Number.isInteger(counts.gradeSubjects) ? `; проверено предметов ${counts.gradeSubjects}` : ''}.`,
    `Объявления: ${resultCount(counts.announcements, 'новых')}.`];
  if (counts.reprocessedAnnouncements) lines.push(`Повторно обработано ранее полученных объявлений: ${counts.reprocessedAnnouncements}.`);
  if (counts.gradeRepairs) lines.push(`После исправления считывания восстановлены полные списки оценок по предметам: ${counts.gradeRepairs}. Это не число новых оценок.`);
  if (jobs.length) {
    lines.push(`Обработка объявлений: подготовлено для дайджеста ${['ready','queued','sent'].reduce((n,s) => n + (states[s] || 0), 0)}, исключено ${states.excluded || 0}, требуют проверки ${states.review || 0}, ошибок ${states.error || 0}.`);
    const pending = ['pending','processing'].reduce((n,s) => n + (states[s] || 0), 0);
    if (pending) lines.push(`Обработка ещё не завершена: ${pending}.`);
    const held = jobs.filter(j => ['review','error'].includes(j.status));
    for (const job of held.slice(0, 8)) {
      let source = {};
      try { source = JSON.parse(job.source_json); } catch { /* no source title */ }
      lines.push(`• ${String(source.title || 'Объявление').replace(/[\r\n]+/g, ' ').slice(0, 180)} — ${reviewReason(job)}.`);
    }
    if (held.length > 8) lines.push(`Ещё требуют проверки: ${held.length - 8}.`);
    if (held.length) lines.push('Оригиналы доступны по кнопке у карточки объявлений или через /originals.');
  }
  const heldTotal = db.prepare("SELECT count(*) n FROM announcement_jobs WHERE status IN ('review','error')").get().n;
  if (heldTotal) lines.push(`Всего сохранённых объявлений, ожидающих проверки: ${heldTotal}.`);
  const attendance = monitoring.attendance;
  if (attendance?.status === 'baseline') lines.push(`Посещаемость: начальная база сохранена (${attendance.total || 0} записей); старые записи не рассылаются.`);
  else if (attendance?.status === 'ok') lines.push(`Посещаемость: новых записей ${attendance.new || 0}, исправлений ${attendance.changed || 0}.`);
  else lines.push('⚠️ Посещаемость: проверить не удалось; отсутствие новых записей не подтверждено.');
  const calendar = monitoring.calendar;
  if (calendar?.status === 'ok') lines.push(`На завтра, ${calendar.date}: событий ${calendar.events || 0}${calendar.events ? `; новых уведомлений ${calendar.new || 0}` : ''}.`);
  else lines.push('⚠️ Terminarz: проверить завтра не удалось; отсутствие событий не подтверждено.');
  if (report.processingError) lines.push('⚠️ Обработка или доставка завершилась с ошибкой. Сохранённые данные и очередь оставлены для проверки.');
  return lines.join('\n');
}

function enqueue(db, report) {
  initialize(db);
  if (!report.runId || !loadTime.normalizeTimestamp(report.startedAt) || !loadTime.normalizeTimestamp(report.completedAt)) {
    throw new Error('Collection summary requires a run ID and valid timestamps');
  }
  return db.transaction(() => {
    const id = `collection-summary:${report.runId}`;
    if (db.prepare('SELECT 1 FROM collection_runs WHERE id=?').get(report.runId)) return id;
    const text = build(db, report);
    db.prepare('INSERT INTO collection_runs(id,started_at,completed_at,report_json,notification_id) VALUES (?,?,?,?,?)')
      .run(report.runId, report.startedAt, report.completedAt, JSON.stringify(report), id);
    db.prepare('INSERT INTO telegram_notifications(id,kind,source_id,text) VALUES (?,?,?,?)')
      .run(id, 'collection_summary', report.runId, text);
    originals.bindForSources(db, id, report.announcementIds || []);
    return id;
  })();
}

module.exports = { initialize, enqueue, build, reviewReason };
