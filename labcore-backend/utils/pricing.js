const db = require('../db');

const DEFAULT_SERVICES = {
  OPD: 30,
  ER: 50,
  Consultation: 80,
  Review: 40,
  Nursing: 25,
  Pharmacy: 15,
  Radiology: 20,
  Laboratory: 10,
  Other: 0
};

async function getConfiguredPrice(category, key) {
  if (!key) return null;
  const row = await db.prepare(
    'SELECT data_json FROM prices WHERE category = ? AND LOWER(key) = LOWER(?)'
  ).get(category, String(key).trim());
  if (row) {
    const data = JSON.parse(row.data_json || '{}');
    // v8.9.27 (H4): an archived price is not billable. Returning it
    // kept charging for deactivated exams/tests; null makes the line
    // needs-pricing instead of silently billing the old amount.
    if (data.archived) return null;
    const price = Number(data.price);
    return Number.isFinite(price) && price >= 0 ? price : null;
  }
  if (category === 'services' && Object.prototype.hasOwnProperty.call(DEFAULT_SERVICES, key)) {
    return DEFAULT_SERVICES[key];
  }
  return null;
}

module.exports = { getConfiguredPrice };
