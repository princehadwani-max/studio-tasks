require('dotenv').config();
const fs = require('fs');
const path = require('path');
const express = require('express');
const cors = require('cors');
const db = require('./db');

const authRoutes = require('./routes/auth.routes');
const userRoutes = require('./routes/user.routes');
const taskRoutes = require('./routes/task.routes');
const routineRoutes = require('./routes/routine.routes');
const whatsappRoutes = require('./routes/whatsapp.routes');
const tenantRoutes = require('./routes/tenant.routes');
const pushRoutes = require('./routes/push.routes');
const { initAllSavedWhatsAppClients } = require('./services/whatsapp');
const { startReminderScheduler } = require('./services/push');

const app = express();

const extraOrigins = (process.env.CORS_ORIGIN || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const corsOptions = {
  origin: [
    ...extraOrigins,
    'https://studio-tasks-frontend.vercel.app',
    'https://tasks.nexolabss.com',
    'http://tasks.nexolabss.com',
    /^https?:\/\/([a-zA-Z0-9-]+\.)?nexolabss\.com$/,
    /^https:\/\/[a-zA-Z0-9-]+\.vercel\.app$/,
    /^http:\/\/localhost:\d+$/,
    /^http:\/\/127\.0\.0\.1:\d+$/,
  ],
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Company-Id'],
};

app.use(cors(corsOptions));
app.use(express.json());

app.get('/api/health', (req, res) => res.json({ ok: true }));

app.use('/api/auth', authRoutes);
app.use('/api/users', userRoutes);
app.use('/api/tasks', taskRoutes);
app.use('/api/routines', routineRoutes);
app.use('/api/whatsapp', whatsappRoutes);
app.use('/api/tenants', tenantRoutes);
app.use('/api/push', pushRoutes);

// Fallback error handler
app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: 'Something went wrong on the server.' });
});

app.use((req, res) => {
  res.status(404).json({ error: 'Not found.' });
});

const PORT = process.env.PORT || 4000;
app.listen(PORT, async () => {
  console.log(`Studio Tasks API listening on port ${PORT}`);
  if (!process.env.VERCEL) {
    initAllSavedWhatsAppClients().catch((err) =>
      console.error('WhatsApp auto-init error:', err.message)
    );
    startReminderScheduler();
  }
  try {
    const schema = fs.readFileSync(path.join(__dirname, '../db/schema.sql'), 'utf8');
    await db.query(schema);
    // Ensure any existing users without a phone number receive a default fallback phone
    await db.query(`
      UPDATE users
      SET phone = '98765432' || LPAD(id::text, 2, '0')
      WHERE phone IS NULL OR TRIM(phone) = ''
    `);
  } catch (err) {
    console.error('Schema sync warning:', err.message);
  }
});

module.exports = app;
