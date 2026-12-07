/**
 * Read-only export of every VALD Hub test (Dynamo + HumanTrak), anonymised,
 * for findings posts.
 *
 * Uses the backend's existing VALD API credentials (.env). Names never leave
 * the server: each VALD profile becomes a short hash. Age at test is worked
 * out from the date of birth, then the DOB is dropped. Sport and level come
 * from our own reports where the athlete was linked ("Pull from VALD").
 *
 * Usage: node scripts/vald-export.js [outPath]   (default /home/peakai/pp-vald.json)
 */
require('dotenv').config();
process.env.VALD_LOOKBACK_DAYS = process.env.VALD_EXPORT_DAYS || '3650';
const fs = require('fs');
const crypto = require('crypto');
const mongoose = require('mongoose');
const { createValdClient } = require('../services/vald/valdClient');
const { normalize } = require('../services/vald/valdSearch');
const ValdLink = require('../models/ValdLink.model');
const Report = require('../models/Report.model');

const OUT = process.argv[2] || '/home/peakai/pp-vald.json';
const hash = s => crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 10);
const PII = /name|email|phone|dob|dateofbirth|externalid/i;

// Copy a test, dropping anything that could name the athlete.
const scrub = (v, depth = 0) => {
  if (Array.isArray(v)) return v.map(x => scrub(x, depth + 1));
  if (!v || typeof v !== 'object' || depth > 12) return v;
  const out = {};
  for (const [k, x] of Object.entries(v)) {
    if (PII.test(k) && !/testtype|metric|test_name|testname/i.test(k)) continue;
    if (/^(profileId|athleteId)$/i.test(k)) { out[k] = hash(x); continue; }
    out[k] = scrub(x, depth + 1);
  }
  return out;
};

const ageAt = (dob, when) => {
  if (!dob || !when) return null;
  const a = (new Date(when) - new Date(dob)) / (365.25 * 86400000);
  return Number.isFinite(a) && a > 3 && a < 90 ? Math.floor(a) : null;
};
const when = t => t.startTimeUTC || t.testDateUtc || t.startDateUtc || t.recordedDateUtc || t.modifiedDateUtc || null;

(async () => {
  const vald = createValdClient();
  console.log('VALD', JSON.stringify(await vald.status()));
  const profiles = await vald.listProfiles();
  const dob = new Map(profiles.map(p => [p.profileId, p.dateOfBirth]));

  // Sport / level / sex from our reports, via the saved VALD links.
  const ours = new Map();
  try {
    await mongoose.connect(process.env.MONGODB_URI);
    const links = await ValdLink.find({}).lean();
    const reports = await Report.find({}, { athleteName: 1, sport: 1, scoringSport: 1, trainingLevel: 1, sex: 1 }).lean();
    const byName = new Map(reports.map(r => [normalize(r.athleteName), r]));
    for (const l of links) {
      const r = byName.get(l.nameKey);
      if (r) ours.set(l.valdProfileId, { sport: r.scoringSport || r.sport, level: r.trainingLevel, sex: r.sex || null });
    }
  } catch (e) { console.log('reports not joined:', e.message); }

  const rows = [];
  for (const device of ['dynamo', 'humantrak']) {
    const tests = await vald.allTests(device);
    for (const t of tests) {
      const pid = t.athleteId || t.profileId;
      rows.push({
        device,
        athlete: pid ? hash(pid) : null,
        date: when(t),
        age: ageAt(dob.get(pid), when(t)),
        ...(ours.get(pid) || {}),
        test: scrub(t)
      });
    }
    console.log(`${device}: ${tests.length} tests`);
  }

  if (!process.argv.includes('--dry')) {
    fs.writeFileSync(OUT, JSON.stringify({ exportedAt: new Date().toISOString(), profiles: profiles.length, rows }));
    try { const s = fs.statSync('/home/peakai'); fs.chownSync(OUT, s.uid, s.gid); } catch (_) {}
  }
  const athletes = new Set(rows.map(r => r.athlete).filter(Boolean)).size;
  console.log(`profiles=${profiles.length} athletesWithTests=${athletes} tests=${rows.length} withSport=${rows.filter(r => r.sport).length}`);
  console.log(`WROTE ${OUT} (${Math.round(fs.existsSync(OUT) ? fs.statSync(OUT).size / 1024 : 0)} KB)`);
  await mongoose.disconnect().catch(() => {});
})().catch(e => { console.error('FAILED:', e.message); process.exit(1); });
