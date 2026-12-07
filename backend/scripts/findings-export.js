/**
 * Read-only export of anonymised test results, for findings posts.
 *
 * No names, no DOB, no phone numbers leave the database: each athlete is a
 * short hash so repeat tests can be grouped. Writes JSON to the path given
 * (default /home/peakai/pp-findings.json) and prints a short summary.
 *
 * Usage: node scripts/findings-export.js [outPath]
 */
require('dotenv').config();
const fs = require('fs');
const crypto = require('crypto');
const mongoose = require('mongoose');
const Report = require('../models/Report.model');

const OUT = process.argv[2] || '/home/peakai/pp-findings.json';
const num = v => (v === null || v === undefined || v === '' || Number.isNaN(Number(v)) ? null : Number(v));
const hash = s => crypto.createHash('sha256').update(String(s || '').trim().toLowerCase()).digest('hex').slice(0, 10);

// Every {lsi, joint|test|label|name} pair anywhere in the report.
const findLsi = (obj, out = [], depth = 0) => {
  if (!obj || typeof obj !== 'object' || depth > 8) return out;
  if (Array.isArray(obj)) { obj.forEach(o => findLsi(o, out, depth + 1)); return out; }
  const lsi = num(obj.lsi);
  if (lsi !== null && lsi > 0 && lsi <= 100) {
    out.push({ test: String(obj.joint || obj.test || obj.label || obj.name || obj.key || '?'), lsi });
  }
  for (const v of Object.values(obj)) if (v && typeof v === 'object') findLsi(v, out, depth + 1);
  return out;
};

const stats = r => {
  const out = {};
  for (const s of r.reportContent?.ovrScores || []) if (num(s.score)) out[s.name] = num(s.score);
  for (const [k, v] of Object.entries(r.scoring?.stats || {})) if (num(v?.value) !== null) out[k] = num(v.value);
  return out;
};

const INJ = ['knee', 'acl', 'ankle', 'back', 'spine', 'shoulder', 'hamstring', 'hip', 'groin', 'wrist', 'elbow', 'neck', 'calf', 'achilles', 'quad'];

(async () => {
  await mongoose.connect(process.env.MONGODB_URI);
  const reports = await Report.find({}).lean();
  const rows = reports.map(r => {
    const lsis = findLsi([r.reportContent, r.scoring]);
    const inj = String(r.knownInjuries || '').toLowerCase();
    return {
      id: hash(r.athleteName),
      likelyTest: /\b(test|demo|sample|dummy)\b/i.test(r.athleteName || ''),
      sport: r.scoringSport || r.reportContent?.sport || r.sport,
      age: num(r.age),
      sex: r.sex || null,
      level: r.trainingLevel,
      testDate: r.testDate,
      createdAt: r.createdAt,
      bodyweightKg: num(r.bodyweightKg) ?? num(String(r.weight || '').replace(/[^\d.]/g, '')),
      injuryAreas: INJ.filter(k => inj.includes(k)),
      hasInjuryNote: inj.trim().length > 2 && !/^(none|no|nil|n\/a|-)$/.test(inj.trim()),
      ovr: num(r.scoring?.ovr?.value) ?? num(r.reportContent?.overallOVR),
      stats: stats(r),
      lsi: lsis,
      flags: (r.scoring?.flags || []).map(f => ({ type: f.type, test: f.test, level: f.level, value: num(f.value) })),
      devPriority: r.reportContent?.fieldMeaning?.developmentPriority || null
    };
  });
  fs.writeFileSync(OUT, JSON.stringify(rows, null, 1));
  try { fs.chownSync(OUT, ...['uid', 'gid'].map(k => fs.statSync('/home/peakai')[k])); } catch (_) {}

  const real = rows.filter(r => !r.likelyTest);
  const people = new Set(real.map(r => r.id)).size;
  const withLsi = real.filter(r => r.lsi.length);
  const gap = withLsi.filter(r => Math.min(...r.lsi.map(x => x.lsi)) < 90).length;
  const bySport = real.reduce((a, r) => ((a[r.sport] = (a[r.sport] || 0) + 1), a), {});
  console.log(`reports=${rows.length} real=${real.length} athletes=${people}`);
  console.log(`withSymmetryData=${withLsi.length} anySideGapOver10pct=${gap}`);
  console.log('bySport', JSON.stringify(bySport));
  console.log(`WROTE ${OUT}`);
  await mongoose.disconnect();
})().catch(e => { console.error(e); process.exit(1); });
