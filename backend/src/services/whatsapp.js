const db = require('../db');

// Per-tenant runtime WhatsApp socket state:
// Map<number, { sock, status, qrDataUrl, connectedPhone, lastError, initializing, initPromise, reconnectTimer, flushAuth }>
const tenantSessions = new Map();

function normalizePhone(rawPhone) {
  if (!rawPhone) return '';
  const digits = String(rawPhone).replace(/\D/g, '');
  if (!digits) return '';
  const defaultCountryCode = process.env.WHATSAPP_DEFAULT_COUNTRY_CODE || '91';
  if (digits.length === 10) {
    return `${defaultCountryCode}${digits}`;
  }
  if (digits.length === 11 && digits.startsWith('0')) {
    return `${defaultCountryCode}${digits.slice(1)}`;
  }
  return digits;
}

function buildTaskWhatsAppMessage(task, companyName = 'Starco Ceramics') {
  const dateStr = task.taskDate ? String(task.taskDate).slice(0, 10) : 'Today';
  const priorityStr = (task.priority || 'normal').toUpperCase();
  const lines = [
    `📋 *New Task Assigned — ${companyName}*`,
    `Hello *${task.assignedTo?.name || 'Team Member'}*, a new task has been assigned to you:`,
    ``,
    `*Code:* ${task.code}`,
    `*Task:* ${task.title}`,
  ];
  if (task.description) {
    lines.push(`*Details:* ${task.description}`);
  }
  lines.push(`*Priority:* ${priorityStr}`);
  lines.push(`*Date:* ${dateStr}`);
  if (task.assignedBy?.name) {
    lines.push(`*Assigned by:* ${task.assignedBy.name}`);
  }
  return lines.join('\n');
}

function buildRoutineWhatsAppMessage(routine, companyName = 'Starco Ceramics') {
  const freqLabel = routine.frequency === 'monthly' ? 'Monthly Routine' : 'Daily Routine';
  const lines = [
    `🔁 *New ${freqLabel} Assigned — ${companyName}*`,
    `Hello *${routine.assignedTo?.name || 'Team Member'}*, a new ${freqLabel.toLowerCase()} task has been assigned to you:`,
    ``,
    `*Task:* ${routine.title}`,
  ];
  if (routine.description) {
    lines.push(`*Details:* ${routine.description}`);
  }
  lines.push(`*Type:* ${freqLabel}`);
  if (routine.assignedBy?.name) {
    lines.push(`*Assigned by:* ${routine.assignedBy.name}`);
  }
  return lines.join('\n');
}

function buildWhatsAppUrl(rawPhone, message) {
  const phone = normalizePhone(rawPhone);
  if (!phone) return null;
  return `https://wa.me/${phone}?text=${encodeURIComponent(message)}`;
}

function getOrCreateSessionState(tenantId) {
  const id = Number(tenantId) || 1;
  if (!tenantSessions.has(id)) {
    tenantSessions.set(id, {
      sock: null,
      status: 'disconnected', // 'disconnected' | 'connecting' | 'qr_ready' | 'connected'
      qrDataUrl: null,
      connectedPhone: null,
      lastError: null,
      initializing: false,
      initPromise: null,
      reconnectingPromise: null,
      reconnectTimer: null,
      flushAuth: null,
    });
  }
  return tenantSessions.get(id);
}

function cleanupExistingSocket(session) {
  if (session.reconnectTimer) {
    clearTimeout(session.reconnectTimer);
    session.reconnectTimer = null;
  }
  if (session.sock) {
    try {
      session.sock.ev.removeAllListeners('connection.update');
      session.sock.ev.removeAllListeners('creds.update');
      session.sock.end(undefined);
    } catch {}
    session.sock = null;
  }
}

function extractPhoneFromCreds(creds) {
  const userJid = creds?.me?.id || '';
  if (!userJid) return null;
  return userJid.split(':')[0].split('@')[0] || 'Linked';
}

// Read saved pairing metadata directly from Neon PostgreSQL (works across all serverless instances)
async function getSavedPairingFromDb(tenantId) {
  const id = Number(tenantId) || 1;
  try {
    const { rows } = await db.query(
      `SELECT data_json FROM whatsapp_sessions WHERE company_id = $1 AND key_id = 'creds'`,
      [id]
    );
    if (rows.length === 0) return { paired: false, phone: null };
    const parsed = JSON.parse(rows[0].data_json);
    const phone = extractPhoneFromCreds(parsed);
    return { paired: Boolean(parsed?.me?.id), phone };
  } catch {
    return { paired: false, phone: null };
  }
}

async function clearSavedAuthFromDb(tenantId) {
  const id = Number(tenantId) || 1;
  try {
    await db.query(`DELETE FROM whatsapp_sessions WHERE company_id = $1`, [id]);
  } catch (err) {
    console.error(`[Tenant ${id}] Failed clearing whatsapp_sessions:`, err.message);
  }
}

// PostgreSQL-backed Baileys multi-key auth state with eager load & flushable writes for serverless
async function usePostgresAuthState(tenantId, baileys) {
  const id = Number(tenantId) || 1;
  const { BufferJSON, initAuthCreds, proto } = baileys;
  const memCache = new Map();
  const pendingWrites = new Set();

  const trackWrite = (promise) => {
    const p = Promise.resolve(promise).catch((err) => {
      console.error(`[Tenant ${id}] whatsapp_sessions write error:`, err.message);
    });
    pendingWrites.add(p);
    p.finally(() => pendingWrites.delete(p));
    return p;
  };

  const upsertKey = (keyId, value) => {
    const serialized = JSON.stringify(value, BufferJSON.replacer);
    memCache.set(keyId, serialized);
    return trackWrite(
      db.query(
        `INSERT INTO whatsapp_sessions (company_id, key_id, data_json, updated_at)
         VALUES ($1, $2, $3, NOW())
         ON CONFLICT (company_id, key_id) DO UPDATE
           SET data_json = EXCLUDED.data_json,
               updated_at = NOW()`,
        [id, keyId, serialized]
      )
    );
  };

  const deleteKey = (keyId) => {
    memCache.delete(keyId);
    return trackWrite(
      db.query(`DELETE FROM whatsapp_sessions WHERE company_id = $1 AND key_id = $2`, [id, keyId])
    );
  };

  // Preload all keys for this tenant in one round-trip
  const { rows } = await db.query(
    `SELECT key_id, data_json FROM whatsapp_sessions WHERE company_id = $1`,
    [id]
  );
  for (const row of rows) {
    memCache.set(row.key_id, row.data_json);
  }

  let creds;
  if (memCache.has('creds')) {
    try {
      creds = JSON.parse(memCache.get('creds'), BufferJSON.reviver);
    } catch {
      creds = initAuthCreds();
    }
  } else {
    creds = initAuthCreds();
  }

  const flushAuth = async () => {
    while (pendingWrites.size > 0) {
      await Promise.all([...pendingWrites]);
    }
  };

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {};
          for (const itemId of ids) {
            const keyId = `${type}-${itemId}`;
            const raw = memCache.get(keyId);
            if (raw) {
              let value = JSON.parse(raw, BufferJSON.reviver);
              if (type === 'app-state-sync-key' && value) {
                value = proto.Message.AppStateSyncKeyData.fromObject(value);
              }
              data[itemId] = value;
            } else {
              data[itemId] = null;
            }
          }
          return data;
        },
        set: async (data) => {
          const ops = [];
          for (const category of Object.keys(data || {})) {
            for (const itemId of Object.keys(data[category] || {})) {
              const value = data[category][itemId];
              const keyId = `${category}-${itemId}`;
              ops.push(value ? upsertKey(keyId, value) : deleteKey(keyId));
            }
          }
          await Promise.all(ops);
        },
      },
    },
    saveCreds: async () => upsertKey('creds', creds),
    flushAuth,
  };
}

async function getWhatsAppStatus(tenantId = 1) {
  const id = Number(tenantId) || 1;
  const session = getOrCreateSessionState(id);

  // If a post-QR 515 handshake is currently completing, give it a moment to finish saving keys to Postgres
  if (session.reconnectingPromise) {
    await Promise.race([
      session.reconnectingPromise,
      new Promise((resolve) => setTimeout(resolve, 4000)),
    ]);
  }

  // If this serverless instance has an active socket/QR state, return it
  if (session.sock && session.status === 'connected') {
    return {
      tenantId: id,
      status: 'connected',
      qrDataUrl: null,
      connectedPhone: session.connectedPhone,
      error: session.lastError,
    };
  }

  // Otherwise consult PostgreSQL so any serverless container sees the company's live pairing
  const dbPairing = await getSavedPairingFromDb(id);
  if (dbPairing.paired) {
    session.status = 'connected';
    session.qrDataUrl = null;
    session.connectedPhone = dbPairing.phone;
    session.lastError = null;

    // Warm up socket in persistent Node environments without blocking HTTP poll
    if (!process.env.VERCEL && !session.initializing && !session.sock) {
      initWhatsAppClient(id, false).catch(() => {});
    }

    return {
      tenantId: id,
      status: 'connected',
      qrDataUrl: null,
      connectedPhone: dbPairing.phone,
      error: null,
    };
  }

  return {
    tenantId: id,
    status: session.status,
    qrDataUrl: session.qrDataUrl,
    connectedPhone: session.connectedPhone,
    error: session.lastError,
  };
}

async function initWhatsAppClient(tenantId = 1, forceNew = false, forceReconnectSocket = false) {
  const id = Number(tenantId) || 1;
  const session = getOrCreateSessionState(id);

  if (session.status === 'connected' && session.sock && !forceNew && !forceReconnectSocket) {
    return getWhatsAppStatus(id);
  }

  // Deduplicate concurrent init calls unless forcing fresh/reconnect
  if (session.initPromise && !forceNew && !forceReconnectSocket) {
    await session.initPromise;
    return getWhatsAppStatus(id);
  }

  const runInit = async () => {
    if (forceNew || forceReconnectSocket) {
      cleanupExistingSocket(session);
      session.qrDataUrl = null;
      session.lastError = null;
      if (forceNew) {
        const dbPairing = await getSavedPairingFromDb(id);
        if (!dbPairing.paired) {
          await clearSavedAuthFromDb(id);
        }
      }
    }

    session.initializing = true;
    if (session.status !== 'connected') {
      session.status = 'connecting';
    }
    session.lastError = null;

    try {
      const baileys = await import('@whiskeysockets/baileys');
      const makeWASocket = baileys.default?.default || baileys.default || baileys.makeWASocket;
      const { DisconnectReason, fetchLatestBaileysVersion } = baileys;
      const QRCode = require('qrcode');
      const pino = require('pino');

      const { state, saveCreds, flushAuth } = await usePostgresAuthState(id, baileys);
      session.flushAuth = flushAuth;

      let version;
      try {
        const latest = await Promise.race([
          fetchLatestBaileysVersion(),
          new Promise((_, reject) => setTimeout(() => reject(new Error('version_timeout')), 2500)),
        ]);
        version = latest?.version;
      } catch {
        version = undefined;
      }

      const sock = makeWASocket({
        version,
        auth: state,
        printQRInTerminal: false,
        logger: pino({ level: 'silent' }),
        browser: [`StudioTasks-${id}`, 'Chrome', '1.0.0'],
        connectTimeoutMs: 20000,
        syncFullHistory: false,
      });

      session.sock = sock;

      sock.ev.on('creds.update', async () => {
        await saveCreds();
        if (state.creds?.me?.id) {
          session.connectedPhone = extractPhoneFromCreds(state.creds);
        }
      });

      // Wait up to 9s for QR code, 'open', or immediate 515 restart after QR pairing
      await new Promise((resolve) => {
        let settled = false;
        const finish = () => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve();
          }
        };
        const timer = setTimeout(finish, 9000);

        sock.ev.on('connection.update', async (update) => {
          if (session.sock !== sock) return;
          const { connection, lastDisconnect, qr } = update;

          if (qr) {
            try {
              session.qrDataUrl = await QRCode.toDataURL(qr, { margin: 2, width: 240 });
              session.status = 'qr_ready';
              session.lastError = null;
              finish();
            } catch (err) {
              console.error(`[Tenant ${id}] QR generation failed:`, err.message);
              session.lastError = 'Failed to generate QR image.';
              finish();
            }
          }

          if (connection === 'open') {
            await saveCreds();
            await flushAuth();
            session.status = 'connected';
            session.qrDataUrl = null;
            session.lastError = null;
            const userJid = sock?.user?.id || '';
            session.connectedPhone =
              userJid.split(':')[0].split('@')[0] || extractPhoneFromCreds(state.creds) || 'Linked';
            console.log(`✔ [Tenant ${id}] WhatsApp connected (${session.connectedPhone})`);
            finish();
          }

          if (connection === 'close') {
            await flushAuth();
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const loggedOut = statusCode === DisconnectReason.loggedOut; // 401
            const restartRequired = statusCode === DisconnectReason.restartRequired; // 515 (standard post-QR handshake)
            const hasPairing = Boolean(state.creds?.me?.id) || (await getSavedPairingFromDb(id)).paired;

            session.qrDataUrl = null;

            if (loggedOut) {
              // Explicit unlink from phone or WhatsApp server revocation (401)
              session.status = 'disconnected';
              session.connectedPhone = null;
              session.sock = null;
              session.lastError = 'WhatsApp session logged out. Click Link WhatsApp to scan again.';
              await clearSavedAuthFromDb(id);
              finish();
            } else if (restartRequired || hasPairing) {
              // Standard post-QR 515 restart or transient drop on an already-paired session:
              // NEVER wipe saved credentials! Reconnect cleanly in-place.
              session.status = hasPairing ? 'connected' : 'connecting';
              session.connectedPhone = extractPhoneFromCreds(state.creds);
              session.sock = null;
              if (restartRequired) {
                const reconnectTask = Promise.resolve().then(() =>
                  initWhatsAppClient(id, false, true).catch(() => {})
                );
                session.reconnectingPromise = reconnectTask;
                reconnectTask.finally(() => {
                  if (session.reconnectingPromise === reconnectTask) {
                    session.reconnectingPromise = null;
                  }
                });
              } else if (!process.env.VERCEL) {
                session.reconnectTimer = setTimeout(() => {
                  initWhatsAppClient(id, false, true).catch(() => {});
                }, 2000);
              }
              finish();
            } else {
              // Unpaired QR timed out before anyone scanned it
              session.status = 'disconnected';
              session.connectedPhone = null;
              session.sock = null;
              await clearSavedAuthFromDb(id);
              finish();
            }
          }
        });
      });

      await flushAuth();
    } catch (err) {
      console.error(`[Tenant ${id}] WhatsApp client init error:`, err.message);
      if (session.status !== 'connected') {
        session.status = 'disconnected';
      }
      session.lastError = err.message || 'Could not initialize WhatsApp client.';
    } finally {
      session.initializing = false;
      session.initPromise = null;
    }
  };

  session.initPromise = runInit();
  await session.initPromise;
  return getWhatsAppStatus(id);
}

async function disconnectWhatsAppClient(tenantId = 1) {
  const id = Number(tenantId) || 1;
  const session = getOrCreateSessionState(id);

  try {
    if (session.sock) {
      await session.sock.logout().catch(() => {});
    }
  } finally {
    cleanupExistingSocket(session);
    await clearSavedAuthFromDb(id);
    session.status = 'disconnected';
    session.qrDataUrl = null;
    session.connectedPhone = null;
    session.lastError = null;
    session.initializing = false;
    session.initPromise = null;
    session.flushAuth = null;
  }
  return getWhatsAppStatus(id);
}

// Reconnect all tenants that already have a completed pairing in PostgreSQL (persistent servers)
async function initAllSavedWhatsAppClients() {
  try {
    const { rows } = await db.query(
      `SELECT company_id, data_json FROM whatsapp_sessions WHERE key_id = 'creds'`
    );
    for (const row of rows) {
      try {
        const creds = JSON.parse(row.data_json);
        if (creds?.me?.id) {
          initWhatsAppClient(row.company_id, false).catch((err) =>
            console.error(`[Tenant ${row.company_id}] Auto-reconnect error:`, err.message)
          );
        }
      } catch {}
    }
  } catch (err) {
    console.error('WhatsApp saved sessions scan error:', err.message);
  }
}

async function dispatchWithSocket(sock, phone, message) {
  let targetJid = `${phone}@s.whatsapp.net`;
  try {
    const [result] = await sock.onWhatsApp(phone);
    if (result?.exists && result?.jid) {
      targetJid = result.jid;
    }
  } catch {}

  await sock.sendMessage(targetJid, { text: message });
}

// Send a WhatsApp message strictly using the specified tenant's PostgreSQL-backed session
async function sendWhatsAppNotification(tenantId, rawPhone, message) {
  const id = Number(tenantId) || 1;
  const phone = normalizePhone(rawPhone);
  const whatsappUrl = buildWhatsAppUrl(rawPhone, message);

  if (!phone) {
    return { sent: false, reason: 'missing_phone', whatsappUrl: null };
  }

  const session = getOrCreateSessionState(id);

  // On cold serverless containers, restore the connected socket from Neon PostgreSQL on demand
  if (!session.sock || session.status !== 'connected') {
    const dbPairing = await getSavedPairingFromDb(id);
    if (!dbPairing.paired) {
      return { sent: false, provider: 'not_connected', tenantId: id, whatsappUrl };
    }
    await initWhatsAppClient(id, false);
  }

  const finishDelivery = async () => {
    // Allow Signal ratchet acks / keys.set / creds.update to settle and flush to PostgreSQL
    await new Promise((r) => setTimeout(r, 450));
    if (typeof session.flushAuth === 'function') {
      await session.flushAuth();
    }
    // In Vercel Serverless, release the transient WebSocket gracefully (without logout) after
    // persisting updated Signal keys so future containers don't hit 440 connectionReplaced conflicts
    if (process.env.VERCEL) {
      cleanupExistingSocket(session);
      session.status = 'disconnected';
    }
  };

  if (session.sock && session.status === 'connected') {
    try {
      await dispatchWithSocket(session.sock, phone, message);
      await finishDelivery();
      return { sent: true, provider: 'whatsapp_direct', tenantId: id, whatsappUrl };
    } catch (err) {
      console.warn(`[Tenant ${id}] Stale WhatsApp socket, reconnecting once:`, err.message);
      try {
        await initWhatsAppClient(id, false, true);
        if (session.sock && session.status === 'connected') {
          await dispatchWithSocket(session.sock, phone, message);
          await finishDelivery();
          return { sent: true, provider: 'whatsapp_direct', tenantId: id, whatsappUrl };
        }
      } catch (retryErr) {
        console.error(`[Tenant ${id}] WhatsApp retry send error:`, retryErr.message);
      }
    }
  }

  return { sent: false, provider: 'not_connected', tenantId: id, whatsappUrl };
}

module.exports = {
  normalizePhone,
  buildTaskWhatsAppMessage,
  buildRoutineWhatsAppMessage,
  buildWhatsAppUrl,
  initWhatsAppClient,
  initAllSavedWhatsAppClients,
  disconnectWhatsAppClient,
  getWhatsAppStatus,
  sendWhatsAppNotification,
};
