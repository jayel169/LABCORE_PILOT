'use strict';
// v8.5: panel TAT set at test-panel creation is the monitoring target.
// Stored in tat_targets (existing table, SQLite+Postgres) keyed by panel
// name; blank panel TAT falls back to the facility global default.
const db = require('../db');
const { writeAudit } = require('./audit');

function parsePanelTat(p) {
  // Accept tatValue+tatUnit (minutes|hours) or legacy tatHours.
  let value = p.tatValue;
  let unit = String(p.tatUnit || 'hours').trim().toLowerCase();
  if (['minute', 'min', 'mins'].includes(unit)) unit = 'minutes';
  if (['hour', 'hr', 'hrs'].includes(unit)) unit = 'hours';
  if (value == null || value === '') {
    if (p.tatHours == null || p.tatHours === '') return { hours: null, value: null, unit: 'hours' };
    value = p.tatHours; unit = 'hours';
  }
  if (!['minutes', 'hours'].includes(unit)) return { error: 'TAT unit must be minutes or hours.' };
  const n = Number(value);
  const hours = unit === 'minutes' ? n / 60 : n;
  if (!Number.isFinite(n) || n <= 0 || hours > 720) {
    return { error: 'Enter a TAT greater than 0 and no more than 720 hours.' };
  }
  return { hours: Math.round(hours * 10000) / 10000, value: n, unit };
}

async function syncPanelTat(req, panelName, tat, previousName) {
  const name = String(panelName || '').trim();
  if (!name) return;
  // Panel renamed: its target follows the panel, the old name must not
  // linger as an orphan target on the dashboards.
  const prevName = String(previousName || '').trim();
  if (prevName && prevName.toLowerCase() !== name.toLowerCase()) {
    await db.prepare('DELETE FROM tat_targets WHERE LOWER(panel)=LOWER(?)').run(prevName);
  }
  const prev = await db.prepare(
    'SELECT panel, target_hours FROM tat_targets WHERE LOWER(panel)=LOWER(?)').get(name);
  if (tat.hours == null) {
    if (prev) {
      await db.prepare('DELETE FROM tat_targets WHERE LOWER(panel)=LOWER(?)').run(name);
      await writeAudit(req, 'tat.target.updated', { entity: 'tat_target', entityId: name,
        before: { targetHours: prev.target_hours }, after: { targetHours: null },
        note: 'Panel TAT cleared; global default applies' });
    }
    return;
  }
  const conflict = db.postgres ? 'ON CONFLICT (LOWER(panel))' : 'ON CONFLICT(panel)';
  await db.prepare(`INSERT INTO tat_targets (panel, target_hours, updated_at, updated_by)
    VALUES (?, ?, ?, ?) ${conflict} DO UPDATE SET target_hours=excluded.target_hours,
    updated_at=excluded.updated_at, updated_by=excluded.updated_by`)
    .run(name, tat.hours, new Date().toISOString(), req.user.name);
  await writeAudit(req, 'tat.target.updated', { entity: 'tat_target', entityId: name,
    before: prev ? { targetHours: prev.target_hours } : null,
    after: { targetHours: tat.hours },
    note: 'Panel TAT set at test configuration: ' + tat.value + ' ' + tat.unit });
}

async function removePanelTat(req, panelName) {
  const name = String(panelName || '').trim();
  if (!name) return;
  const prev = await db.prepare(
    'SELECT panel, target_hours FROM tat_targets WHERE LOWER(panel)=LOWER(?)').get(name);
  if (!prev) return;
  await db.prepare('DELETE FROM tat_targets WHERE LOWER(panel)=LOWER(?)').run(name);
  await writeAudit(req, 'tat.target.updated', { entity: 'tat_target', entityId: name,
    before: { targetHours: prev.target_hours }, after: { targetHours: null },
    note: 'Panel deleted; TAT target removed' });
}

async function globalDefaultHours() {
  try {
    const row = await db.prepare("SELECT value FROM settings WHERE key='facility'").get();
    const n = row && row.value ? Number(JSON.parse(row.value).defaultTatHours) : NaN;
    if (Number.isFinite(n) && n > 0 && n <= 720) return n;
  } catch (e) { /* fall through */ }
  return 24;
}

module.exports = { parsePanelTat, syncPanelTat, removePanelTat, globalDefaultHours };
