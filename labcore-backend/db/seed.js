// db/seed.js — creates the default admin + a few departments
const db = require('./index');
const bcrypt = require('bcryptjs');
const { v4: uuid } = require('uuid');

async function main() {
await db.ready;
if (db.postgres || process.env.NODE_ENV === 'production') {
  throw new Error('The demo seed is disabled for PostgreSQL and production; use npm run admin:bootstrap.');
}
const now = new Date().toISOString();

// Default admin:  admin@labcore.local  /  PIN 1789
const adminPinHash = bcrypt.hashSync('1789', 10);

const existing = await db.prepare("SELECT id FROM staff WHERE email = ?").get('admin@labcore.local');

if (!existing) {
  await db.prepare(`
    INSERT INTO staff (id, employee_id, name, role, department, email, pin_hash,
                       status, created_at, created_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, 'seed')
  `).run(
    uuid(),
    'EMP-00001',
    'System Administrator',
    'admin',
    'Administration',
    'admin@labcore.local',
    adminPinHash,
    now
  );
  console.log('✅ Default admin created: admin@labcore.local / PIN 1789');
} else {
  console.log('ℹ️  Admin already exists');
}

// Seed empty settings row
const settingsRow = await db.prepare("SELECT key FROM settings WHERE key = 'facility'").get();
if (!settingsRow) {
  await db.prepare("INSERT INTO settings (key, value) VALUES ('facility', ?)")
    .run(JSON.stringify({
      facilityName: '',
      facilityShort: '',
      currency: 'GHS',
      defaultTatHours: 24,
      dateFormat: 'DD/MM/YYYY',
      timeFormat: '24h',
      brandPrimary: '#2A2656',
      brandAccent: '#C23B6A'
    }));
  console.log('✅ Default settings seeded');
}
async function seedImagingProcedures() {
  const existing = await db.prepare('SELECT COUNT(*) AS n FROM imaging_exams').get();
  if (Number(existing.n) > 0) return;

  const procedures = [
    { name: 'X-Ray Chest PA', modality: 'XR', bodyPart: 'Chest', code: 'XR-CHEST-PA' },
    { name: 'X-Ray Chest AP', modality: 'XR', bodyPart: 'Chest', code: 'XR-CHEST-AP' },
    { name: 'X-Ray Chest Lateral', modality: 'XR', bodyPart: 'Chest', code: 'XR-CHEST-LAT' },
    { name: 'X-Ray Skull AP/Lateral', modality: 'XR', bodyPart: 'Head', code: 'XR-SKULL' },
    { name: 'X-Ray Spine Cervical', modality: 'XR', bodyPart: 'Cervical spine', code: 'XR-CSPINE' },
    { name: 'X-Ray Spine Lumbar', modality: 'XR', bodyPart: 'Lumbar spine', code: 'XR-LSPINE' },
    { name: 'X-Ray Abdomen Erect', modality: 'XR', bodyPart: 'Abdomen', code: 'XR-ABD' },
    { name: 'X-Ray Pelvis', modality: 'XR', bodyPart: 'Pelvis', code: 'XR-PELVIS' },
    { name: 'X-Ray Upper Limb', modality: 'XR', bodyPart: 'Limb', code: 'XR-ULIMB' },
    { name: 'X-Ray Lower Limb', modality: 'XR', bodyPart: 'Limb', code: 'XR-LLIMB' },
    { name: 'CT Scan Head', modality: 'CT', bodyPart: 'Head', code: 'CT-HEAD' },
    { name: 'CT Scan Chest', modality: 'CT', bodyPart: 'Chest', code: 'CT-CHEST' },
    { name: 'CT Scan Abdomen', modality: 'CT', bodyPart: 'Abdomen', code: 'CT-ABD' },
    { name: 'MRI Brain', modality: 'MRI', bodyPart: 'Brain', code: 'MRI-BRAIN' },
    { name: 'MRI Spine', modality: 'MRI', bodyPart: 'Spine', code: 'MRI-SPINE' },
    { name: 'Mammogram Bilateral', modality: 'MG', bodyPart: 'Breast', code: 'MG-BILAT' },
    { name: 'Fluoroscopy Barium Swallow', modality: 'FL', bodyPart: 'Oesophagus', code: 'FL-BARIUM' },
    { name: 'Obstetric Ultrasound', modality: 'US', bodyPart: 'Obstetric', code: 'US-OBS' },
    { name: 'Abdominal Ultrasound', modality: 'US', bodyPart: 'Abdomen', code: 'US-ABD' },
    { name: 'Pelvic Ultrasound', modality: 'US', bodyPart: 'Pelvis', code: 'US-PELVIS' },
    { name: 'Transvaginal Ultrasound', modality: 'US', bodyPart: 'Pelvis', code: 'US-TV' },
    { name: 'Thyroid Ultrasound', modality: 'US', bodyPart: 'Neck', code: 'US-THYROID' },
    { name: 'Breast Ultrasound', modality: 'US', bodyPart: 'Breast', code: 'US-BREAST' },
    { name: 'Scrotal Ultrasound', modality: 'US', bodyPart: 'Scrotum', code: 'US-SCROTAL' },
    { name: 'Doppler Ultrasound', modality: 'US', bodyPart: 'Vascular', code: 'US-DOPPLER' },
    { name: 'Echocardiogram', modality: 'US', bodyPart: 'Cardiac', code: 'US-ECHO' }
  ];

  const now = new Date().toISOString();
  for (const p of procedures) {
    await db.prepare(`
      INSERT INTO imaging_exams (id, name, modality, body_part, code, active, sort_order, created_at, updated_at)
      VALUES (?,?,?,?,?,1,0,?,?)
    `).run('PROC-' + crypto.randomUUID(), p.name, p.modality, p.bodyPart, p.code, now, now);
  }
  console.log('[seed] imaging_exams:', procedures.length, 'procedures');
}

console.log('🎉 Seed complete');
}
main().catch(error => {
  console.error('[seed] failed:', error.message);
  process.exitCode = 1;
}).finally(() => db.close());