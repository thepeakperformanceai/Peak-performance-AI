const dns = require('dns');
dns.setServers(['8.8.8.8', '1.1.1.1']);
const express = require('express');
require('dotenv').config();
const db = require('./config/db');
const errorHandler = require('./middleware/errorHandler');
const { protect } = require('./middleware/auth.middleware');
const authRoutes = require('./routes/auth.routes');
const reportRoutes = require('./routes/report.routes');
const exerciseRoutes = require('./routes/exercise.routes');
const valdRoutes = require('./routes/vald.routes');
const Exercise = require('./models/Exercise.model');
const exercises = require('./seed/exercises.json');
const seedAdminUser = require('./seed/seedAdmin');
const serviceAuth = require('./middleware/serviceAuth');
const upload = require('./middleware/multer');
const reportController = require('./controllers/report.controller');

const app = express();
const cors = require('cors');

// FRONTEND_URL can be a single origin or a comma-separated list
// (e.g. "https://ai-report-flax.vercel.app,http://localhost:3000").
// Trailing slashes are stripped because the browser's Origin header
// never includes one — a mismatch here is a silent CORS failure.
const stripTrailingSlash = (url) => url.trim().replace(/\/+$/, '');

const envOrigins = (process.env.FRONTEND_URL || '')
  .split(',')
  .map(stripTrailingSlash)
  .filter(Boolean);

const allowedOrigins = [
  ...new Set([
    'http://localhost:3000',
    'https://ai-report-flax.vercel.app',
    ...envOrigins,
  ]),
];

app.use(cors({
  origin: function (origin, callback) {
    // allow requests with no origin (like mobile apps, curl, Postman)
    if (!origin || allowedOrigins.includes(stripTrailingSlash(origin))) {
      callback(null, true);
    } else {
      callback(new Error('Not allowed by CORS'));
    }
  },
  credentials: true, // needed if you're sending cookies/auth headers
}));

// Keep the raw bytes too: Meta's WhatsApp webhook signature is checked against them.
app.use(express.json({ verify: (req, res, buf) => { req.rawBody = buf; } }));
app.use(express.urlencoded({ extended: true }));

// Database connection
db();

// Auto-seed exercises on startup
const seedExercises = async () => {
  try {
    const count = await Exercise.countDocuments();
    if (count === 0) {
      await Exercise.insertMany(exercises);
      console.log(`✓ Auto-seeded ${exercises.length} exercises`);
    }
  } catch (error) {
    console.error('Auto-seed failed:', error.message);
  }
};

setTimeout(seedExercises, 1000);
setTimeout(seedAdminUser, 1500);

// Health check
// Also reports which commit is running (Render sets RENDER_GIT_COMMIT) and
// whether this build has football scoring, so a deploy can be checked at a glance.
const { config_version: scoringConfigVersion } = require('./scoring/scoring').loadConfig();
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    commit: (process.env.RENDER_GIT_COMMIT || '').slice(0, 7) || 'local',
    footballScoring: true,
    padelScoring: true,
    scoringConfig: scoringConfigVersion,
    padelScoringConfig: require('./scoring/scoring').loadConfig('padel').config_version,
    cricketScoring: true,
    cricketScoringConfig: require('./scoring/scoring').loadConfig('cricket').config_version,
    // Client cards from a VALD Hub PDF (POST /api/report/vald-pdf card=client, /api/report/client).
    clientCards: require('./scoring/machineCard').loadMachineConfig().config_version
  });
});

// Routes
app.use('/api/auth', authRoutes);

// Service-to-service report generation (no user session) — MUST be above the
// global `protect` guard so it authenticates via x-service-key instead of a JWT.
app.post('/api/report/generate-content',
  serviceAuth,
  upload.array('files', 10),
  reportController.generateReportContent);

// Public: "How we score" pages and private breakdown links (no login).
const methodologyController = require('./controllers/methodology.controller');
app.get('/api/methodology', methodologyController.listSports);
app.get('/api/methodology/:sport', methodologyController.getMethodology);
app.get('/api/breakdown/:token', methodologyController.getSharedBreakdown);

// Public: the Wallet card's strip image (Passcreator downloads it; random 192-bit token).
app.get('/api/wallet/strip/:token', require('./controllers/walletPass.controller').publicStrip);

// Public: Meta's WhatsApp webhook for Hassan (checked by Meta's signature, not a login).
const hassan = require('./hassan');
app.use('/api/whatsapp/webhook', hassan.webhookRouter);

app.use('/api', protect);
app.use('/api/report', reportRoutes);
app.use('/api/exercises', exerciseRoutes);
app.use('/api/vald', valdRoutes);
app.use('/api/hassan', require('./middleware/auth.middleware').inboxAccess, hassan.inboxRouter);
hassan.startScheduler();

// Error handling middleware (must be last)
app.use(errorHandler);

// 404 handler
app.use((req, res) => {
  res.status(404).json({ error: 'Route not found' });
});

const PORT = process.env.PORT || 5000;
// HOST is optional. Set HOST=127.0.0.1 to accept connections from this
// server only (e.g. a private preview copy); unset, it listens as before.
const HOST = process.env.HOST;
const onListen = () => {
  console.log(`PeakPerformance backend running on ${HOST ? `${HOST}:` : 'port '}${PORT}`);
  console.log(`AI Provider: ${process.env.AI_PROVIDER}`);
};
if (HOST) app.listen(PORT, HOST, onListen);
else app.listen(PORT, onListen);

module.exports = app;