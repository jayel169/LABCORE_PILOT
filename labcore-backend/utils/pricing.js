const db = require('../db');

// v8.9.50: NO built-in default service prices. The generic services
// were removed from Price Management in v8.9.13; falling back to
// hardcoded amounts here silently resurrected a cleared/deleted
// service price at billing time. No configured price = null =
// needs-pricing, and the payment gate blocks work until priced.

async function getConfiguredPrice(category, key) {
  if (!key) return null;
  const row = await db.prepare(
    'SELECT data_json FROM prices WHERE category = ? AND LOWER(key) = LOWER(?)'
  ).get(category, String(key).trim());
  if (row) {
    const data = JSON.parse(row.data_json || '{}');
    // v8.9.29 (H4): an archived price is not billable. Returning it
    // kept charging for deactivated exams/tests; null makes the line
    // needs-pricing instead of silently billing the old amount.
    if (data.archived) return null;
    const price = Number(data.price);
    return Number.isFinite(price) && price >= 0 ? price : null;
  }
  return null;
}

module.exports = { getConfiguredPrice };
