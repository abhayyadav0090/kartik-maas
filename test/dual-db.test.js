// Dual-database separation tests: shared nexos identity (MONGO_URI) + isolated kartik_maas data (KARTIK_MONGO_URI).
const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const webpush = require('web-push');
const { OAuth2Client } = require('google-auth-library');

const keys = webpush.generateVAPIDKeys();
Object.assign(process.env, {
  VAPID_PUBLIC_KEY: keys.publicKey,
  VAPID_PRIVATE_KEY: keys.privateKey,
  VAPID_SUBJECT: 'mailto:test@example.com',
  JWT_SECRET: 'dual-db-test-secret',
  GOOGLE_CLIENT_ID: 'dual-db-google-client',
});
delete process.env.MONGO_URI;
delete process.env.KARTIK_MONGO_URI;

const app = require('../server');
const I = app.internals;
const { identityConn, kartikConn } = I.connections;
const { User, KartikState, KartikAlert, PushSubscription } = I.models;

function makeQuery(resolveValue) {
  const q = {
    select() { return q; },
    lean() { return q; },
    then(onFulfilled, onRejected) { return Promise.resolve().then(resolveValue).then(onFulfilled, onRejected); },
    catch(onRejected) { return q.then(undefined, onRejected); },
  };
  return q;
}

function setConnReadyState(conn, state) {
  Object.defineProperty(conn, 'readyState', { value: state, configurable: true, writable: true });
}

function restoreDescriptors(targets) {
  for (const [obj, prop, desc] of targets) {
    if (desc) Object.defineProperty(obj, prop, desc);
    else delete obj[prop];
  }
}

test('model ownership and schema isolation across identityConn and kartikConn', () => {
  assert.notEqual(identityConn, kartikConn);
  assert.notEqual(identityConn, mongoose.connection);
  assert.notEqual(kartikConn, mongoose.connection);

  // User lives strictly on identityConn (nexos.users)
  assert.equal(User.db, identityConn);
  assert.equal(User.collection.name, 'users');
  assert.equal(User.schema.options.strict, true);
  assert.equal(kartikConn.models.User, undefined);

  // Kartik models and PushSubscription live strictly on kartikConn (kartik_maas)
  assert.equal(KartikState.db, kartikConn);
  assert.equal(KartikState.collection.name, 'kartikstates');
  assert.equal(KartikAlert.db, kartikConn);
  assert.equal(KartikAlert.collection.name, 'kartikalerts');
  assert.equal(PushSubscription.db, kartikConn);
  assert.equal(PushSubscription.collection.name, 'pushsubscriptions');

  assert.equal(identityConn.models.KartikState, undefined);
  assert.equal(identityConn.models.KartikAlert, undefined);
  assert.equal(identityConn.models.PushSubscription, undefined);

  // Required indexes and PushSubscription app enum preserved
  const userIndexes = User.schema.indexes().map(([spec, opts]) => ({ spec, unique: Boolean(opts && opts.unique) }));
  assert.ok(userIndexes.some(i => i.spec.googleId === 1 && i.unique));

  const stateIndexes = KartikState.schema.indexes().map(([spec, opts]) => ({ spec, unique: Boolean(opts && opts.unique) }));
  assert.ok(stateIndexes.some(i => i.spec.userId === 1 && i.unique));
  assert.ok(stateIndexes.some(i => i.spec['data.vows.reminder.enabled'] === 1));

  const alertIndexes = KartikAlert.schema.indexes().map(([spec, opts]) => ({ spec, unique: Boolean(opts && opts.unique) }));
  assert.ok(alertIndexes.some(i => i.spec.userId === 1 && i.unique));

  const pushIndexes = PushSubscription.schema.indexes().map(([spec, opts]) => ({ spec, unique: Boolean(opts && opts.unique) }));
  assert.ok(pushIndexes.some(i => i.spec.endpoint === 1 && i.unique));
  assert.ok(pushIndexes.some(i => i.spec.userId === 1));
  assert.ok(pushIndexes.some(i => i.spec.app === 1));
  assert.ok(pushIndexes.some(i => i.spec.userId === 1 && i.spec.updatedAt === -1));
  assert.deepEqual(PushSubscription.schema.path('app').options.enum, ['kartik']);
});

test('health endpoint, connection deduplication, readiness gating, and clean shutdown', async (t) => {
  const saved = [
    [identityConn, 'readyState', Object.getOwnPropertyDescriptor(identityConn, 'readyState')],
    [kartikConn, 'readyState', Object.getOwnPropertyDescriptor(kartikConn, 'readyState')],
    [identityConn, 'asPromise', Object.getOwnPropertyDescriptor(identityConn, 'asPromise')],
    [kartikConn, 'asPromise', Object.getOwnPropertyDescriptor(kartikConn, 'asPromise')],
    [identityConn, 'openUri', Object.getOwnPropertyDescriptor(identityConn, 'openUri')],
    [kartikConn, 'openUri', Object.getOwnPropertyDescriptor(kartikConn, 'openUri')],
    [identityConn, 'close', Object.getOwnPropertyDescriptor(identityConn, 'close')],
    [kartikConn, 'close', Object.getOwnPropertyDescriptor(kartikConn, 'close')],
  ];
  const prevMongo = process.env.MONGO_URI;
  const prevKartik = process.env.KARTIK_MONGO_URI;

  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;

  t.after(async () => {
    await I.closeDBs();
    restoreDescriptors(saved);
    if (prevMongo === undefined) delete process.env.MONGO_URI; else process.env.MONGO_URI = prevMongo;
    if (prevKartik === undefined) delete process.env.KARTIK_MONGO_URI; else process.env.KARTIK_MONGO_URI = prevKartik;
    server.closeAllConnections?.();
    await new Promise(r => server.close(r));
  });

  // 1. Both unconfigured/disconnected -> 503 degraded, authenticated routes blocked
  setConnReadyState(identityConn, 0);
  setConnReadyState(kartikConn, 0);
  let r = await fetch(`${base}/api/health`, { headers: { connection: 'close' } });
  assert.equal(r.status, 503);
  let body = await r.json();
  assert.equal(body.status, 'degraded');
  assert.equal(body.ready, false);
  assert.equal(body.databases.identity.ready, false);
  assert.equal(body.databases.kartik.ready, false);

  const secretIdentityUri = 'mongodb+srv://secretUser:secretPass@cluster0.internal.net/nexos?retryWrites=true';
  const secretKartikUri = 'mongodb+srv://kartikUser:kartikPass@cluster0.internal.net/kartik_maas?retryWrites=true';
  process.env.MONGO_URI = secretIdentityUri;
  process.env.KARTIK_MONGO_URI = secretKartikUri;

  let identityOpenCalls = 0;
  let kartikOpenCalls = 0;
  let failKartik = true;
  let failIdentity = false;

  identityConn.openUri = async (uri) => {
    identityOpenCalls++;
    assert.equal(uri, secretIdentityUri);
    await new Promise(res => setTimeout(res, 15));
    if (failIdentity) throw new Error(`failed to connect ${secretIdentityUri}`);
    setConnReadyState(identityConn, 1);
    return identityConn;
  };
  kartikConn.openUri = async (uri) => {
    kartikOpenCalls++;
    assert.equal(uri, secretKartikUri);
    await new Promise(res => setTimeout(res, 15));
    if (failKartik) throw new Error(`failed to connect ${secretKartikUri}`);
    setConnReadyState(kartikConn, 1);
    return kartikConn;
  };
  let identityClosed = 0;
  let kartikClosed = 0;
  identityConn.close = async () => { identityClosed++; setConnReadyState(identityConn, 0); };
  kartikConn.close = async () => { kartikClosed++; setConnReadyState(kartikConn, 0); };

  // 2. Identity connects, Kartik fails -> /api/health MUST report 503 degraded without leaking URIs/secrets
  await assert.rejects(() => I.connectDB(), /failed to connect/);
  assert.equal(identityConn.readyState, 1);
  assert.equal(kartikConn.readyState, 0);

  r = await fetch(`${base}/api/health`, { headers: { connection: 'close' } });
  assert.equal(r.status, 503);
  const rawHealthText = await r.text();
  assert.ok(!rawHealthText.includes('secretUser') && !rawHealthText.includes('secretPass') && !rawHealthText.includes('kartikPass') && !rawHealthText.includes('cluster0.internal.net') && !rawHealthText.includes('mongodb+srv://'));
  body = JSON.parse(rawHealthText);
  assert.equal(body.status, 'degraded');
  assert.equal(body.ready, false);
  assert.equal(body.databases.identity.ready, true);
  assert.equal(body.databases.kartik.ready, false);

  // Authenticated routes and scheduler must stay blocked while Kartik DB is down
  const gatedRes = await fetch(`${base}/api/kartik`, { headers: { connection: 'close' } });
  assert.equal(gatedRes.status, 503);
  await assert.rejects(() => I.startAlertScheduler());
  assert.deepEqual(await I.sweepAlerts(), { skipped: true });
  assert.deepEqual(await I.sweepVowReminders(), { skipped: true });

  // 3. Kartik connects, Identity fails -> /api/health MUST still report 503 degraded
  setConnReadyState(identityConn, 0);
  setConnReadyState(kartikConn, 0);
  failKartik = false;
  failIdentity = true;
  await assert.rejects(() => I.connectDB(), /failed to connect/);
  r = await fetch(`${base}/api/health`, { headers: { connection: 'close' } });
  assert.equal(r.status, 503);
  body = await r.json();
  assert.equal(body.status, 'degraded');
  assert.equal(body.ready, false);
  assert.equal(body.databases.identity.ready, false);
  assert.equal(body.databases.kartik.ready, true);

  // 4. Concurrent connectDB() calls deduplicate openUri and make both ready
  setConnReadyState(identityConn, 0);
  setConnReadyState(kartikConn, 0);
  failIdentity = false;
  failKartik = false;
  identityOpenCalls = 0;
  kartikOpenCalls = 0;
  await Promise.all([I.connectDB(), I.connectDB(), I.connectDB()]);
  assert.equal(identityOpenCalls, 1);
  assert.equal(kartikOpenCalls, 1);
  assert.equal(I.connectionsReady(), true);

  r = await fetch(`${base}/api/health`, { headers: { connection: 'close' } });
  assert.equal(r.status, 200);
  body = await r.json();
  assert.equal(body.status, 'ok');
  assert.equal(body.ready, true);
  assert.equal(body.databases.identity.ready, true);
  assert.equal(body.databases.kartik.ready, true);

  // 5. Concurrent failing connectDB() callers receive consistent rejection, promise clears, and later retry succeeds
  setConnReadyState(identityConn, 0);
  setConnReadyState(kartikConn, 0);
  failIdentity = false;
  failKartik = true;
  identityOpenCalls = 0;
  kartikOpenCalls = 0;
  const concurrentResults = await Promise.allSettled([I.connectDB(), I.connectDB(), I.connectDB()]);
  assert.equal(concurrentResults.every(res => res.status === 'rejected'), true);
  assert.equal(identityOpenCalls, 1);
  assert.equal(kartikOpenCalls, 1);

  failKartik = false;
  await I.connectDB();
  assert.equal(kartikOpenCalls, 2);
  assert.equal(I.connectionsReady(), true);

  // 6. readyState === 2 (already opening): awaits asPromise(), updates connErrors on failure, and clears promise
  setConnReadyState(identityConn, 1);
  setConnReadyState(kartikConn, 2);
  kartikOpenCalls = 0;
  kartikConn.asPromise = async () => { throw new Error('external reconnect failed'); };
  await assert.rejects(() => I.connectDB(), /external reconnect failed/);
  assert.equal(kartikOpenCalls, 0);
  r = await fetch(`${base}/api/health`, { headers: { connection: 'close' } });
  assert.equal(r.status, 503);
  assert.equal((await r.json()).databases.kartik.error, 'KARTIK_MONGO_URI connection failed');

  kartikConn.asPromise = async () => { setConnReadyState(kartikConn, 1); return kartikConn; };
  await I.connectDB();
  assert.equal(kartikOpenCalls, 0);
  assert.equal(I.connectionsReady(), true);
  r = await fetch(`${base}/api/health`, { headers: { connection: 'close' } });
  assert.equal(r.status, 200);

  // 7. readyState === 3 (disconnecting): never calls openUri(), reports degraded, and retries cleanly once disconnected
  setConnReadyState(kartikConn, 3);
  kartikOpenCalls = 0;
  await assert.rejects(() => I.connectDB(), /disconnecting/);
  assert.equal(kartikOpenCalls, 0);
  r = await fetch(`${base}/api/health`, { headers: { connection: 'close' } });
  assert.equal(r.status, 503);
  body = await r.json();
  assert.equal(body.databases.kartik.state, 'disconnecting');
  assert.equal(body.databases.kartik.error, 'KARTIK_MONGO_URI connection failed');

  setConnReadyState(kartikConn, 0);
  await I.connectDB();
  assert.equal(kartikOpenCalls, 1);
  assert.equal(I.connectionsReady(), true);

  // 8. closeDBs() cleanly closes both connections
  await I.closeDBs();
  assert.equal(identityClosed, 1);
  assert.equal(kartikClosed, 1);
  assert.equal(I.connectionsReady(), false);
});

test('auth uses nexos.users, preserves User._id and NexOS fields, and isolates Kartik data & push subscriptions', async (t) => {
  const existingUserId = new mongoose.Types.ObjectId();
  const nexosUsers = new Map([[String(existingUserId), {
    _id: existingUserId,
    googleId: 'google-sub-12345',
    email: 'old@example.com',
    name: 'Custom Prabhu Name',
    nameCustom: true,
    picture: 'https://example.com/old.png',
    sessionsValidAfter: new Date('2026-01-01T00:00:00Z'),
    nexosOnlyMeta: { plan: 'pro' },
  }]]);

  // Simulated NexOS push subscriptions in nexos.pushsubscriptions (must remain untouched by Kartik!)
  const nexosPushRecords = [{
    _id: new mongoose.Types.ObjectId(),
    userId: existingUserId,
    endpoint: 'https://fcm.googleapis.com/fcm/send/nexos-device-1',
    keys: { p256dh: 'nx-p', auth: 'nx-a' },
    app: 'nexos',
  }];
  const nexosPushSnapshot = JSON.stringify(nexosPushRecords);

  const kartikStates = [];
  const kartikAlerts = [];
  const kartikPushRecords = [];

  const saved = [
    [identityConn, 'readyState', Object.getOwnPropertyDescriptor(identityConn, 'readyState')],
    [kartikConn, 'readyState', Object.getOwnPropertyDescriptor(kartikConn, 'readyState')],
    [OAuth2Client.prototype, 'verifyIdToken', Object.getOwnPropertyDescriptor(OAuth2Client.prototype, 'verifyIdToken')],
    [User, 'findOne', Object.getOwnPropertyDescriptor(User, 'findOne')],
    [User, 'create', Object.getOwnPropertyDescriptor(User, 'create')],
    [User, 'findOneAndUpdate', Object.getOwnPropertyDescriptor(User, 'findOneAndUpdate')],
    [User, 'findById', Object.getOwnPropertyDescriptor(User, 'findById')],
    [User, 'findByIdAndUpdate', Object.getOwnPropertyDescriptor(User, 'findByIdAndUpdate')],
    [User, 'exists', Object.getOwnPropertyDescriptor(User, 'exists')],
    [KartikState, 'findOne', Object.getOwnPropertyDescriptor(KartikState, 'findOne')],
    [KartikState, 'create', Object.getOwnPropertyDescriptor(KartikState, 'create')],
    [KartikState, 'findOneAndUpdate', Object.getOwnPropertyDescriptor(KartikState, 'findOneAndUpdate')],
    [KartikState, 'find', Object.getOwnPropertyDescriptor(KartikState, 'find')],
    [KartikAlert, 'findOne', Object.getOwnPropertyDescriptor(KartikAlert, 'findOne')],
    [KartikAlert, 'findOneAndUpdate', Object.getOwnPropertyDescriptor(KartikAlert, 'findOneAndUpdate')],
    [KartikAlert, 'find', Object.getOwnPropertyDescriptor(KartikAlert, 'find')],
    [KartikAlert, 'updateOne', Object.getOwnPropertyDescriptor(KartikAlert, 'updateOne')],
    [PushSubscription, 'findOneAndUpdate', Object.getOwnPropertyDescriptor(PushSubscription, 'findOneAndUpdate')],
    [PushSubscription, 'deleteOne', Object.getOwnPropertyDescriptor(PushSubscription, 'deleteOne')],
    [PushSubscription, 'countDocuments', Object.getOwnPropertyDescriptor(PushSubscription, 'countDocuments')],
    [PushSubscription, 'find', Object.getOwnPropertyDescriptor(PushSubscription, 'find')],
  ];

  setConnReadyState(identityConn, 1);
  setConnReadyState(kartikConn, 1);

  OAuth2Client.prototype.verifyIdToken = async ({ idToken }) => {
    assert.equal(idToken, 'valid-google-id-token');
    return {
      getPayload: () => ({
        sub: 'google-sub-12345',
        email: 'updated@example.com',
        email_verified: true,
        name: 'Google Overwrite Attempt',
        picture: 'https://example.com/new.png',
      }),
    };
  };

  let authExistsChecks = 0;
  User.findOne = (filter) => makeQuery(() => [...nexosUsers.values()].find(u => u.googleId === filter.googleId) || null);
  User.create = async (doc) => {
    const created = { _id: new mongoose.Types.ObjectId(), nameCustom: false, ...doc };
    nexosUsers.set(String(created._id), created);
    return created;
  };
  User.findOneAndUpdate = (filter, update) => makeQuery(() => {
    assert.ok(update && update.$set && !update.$unset, 'User update must use $set only so NexOS fields survive');
    const doc = nexosUsers.get(String(filter._id));
    if (!doc) return null;
    Object.assign(doc, update.$set);
    return { ...doc };
  });
  User.findById = (id) => makeQuery(() => {
    const doc = nexosUsers.get(String(id));
    return doc ? { _id: doc._id, name: doc.name, email: doc.email, picture: doc.picture } : null;
  });
  User.findByIdAndUpdate = (id, update) => makeQuery(() => {
    assert.ok(update && update.$set && !update.$unset, 'Profile rename must use $set only');
    const doc = nexosUsers.get(String(id));
    if (!doc) return null;
    Object.assign(doc, update.$set);
    return { _id: doc._id, name: doc.name, email: doc.email, picture: doc.picture };
  });
  User.exists = (filter) => makeQuery(() => {
    authExistsChecks++;
    return nexosUsers.has(String(filter._id)) ? { _id: filter._id } : null;
  });

  KartikState.findOne = (filter) => makeQuery(() => kartikStates.find(s => String(s.userId) === String(filter.userId)) || null);
  KartikState.create = async (doc) => {
    const created = { _id: new mongoose.Types.ObjectId(), ...doc, userId: new mongoose.Types.ObjectId(String(doc.userId)) };
    kartikStates.push(created);
    return created;
  };
  KartikState.findOneAndUpdate = (filter, update) => makeQuery(() => {
    const doc = kartikStates.find(s => String(s.userId) === String(filter.userId));
    if (!doc) return null;
    Object.assign(doc, update.$set);
    return doc;
  });
  KartikState.find = () => makeQuery(() => kartikStates.filter(s => (s.data?.vows || []).some(v => v.reminder?.enabled)));

  KartikAlert.findOne = (filter) => makeQuery(() => kartikAlerts.find(a => (filter._id ? String(a._id) === String(filter._id) : String(a.userId) === String(filter.userId))) || null);
  KartikAlert.findOneAndUpdate = (filter, update, opts = {}) => makeQuery(() => {
    let doc = kartikAlerts.find(a => (filter._id ? String(a._id) === String(filter._id) : String(a.userId) === String(filter.userId)));
    if (filter.lastSentFor && filter.lastSentFor.$ne && doc && doc.lastSentFor === filter.lastSentFor.$ne) return null;
    if (!doc && opts.upsert) {
      doc = { _id: new mongoose.Types.ObjectId(), userId: new mongoose.Types.ObjectId(String(filter.userId)), enabled: false, hour: 18, minute: 0, tz: 'Asia/Kolkata', lastSentFor: '', vowSent: {} };
      kartikAlerts.push(doc);
    }
    if (!doc) return null;
    const prev = { ...doc };
    if (update.$set) Object.assign(doc, update.$set);
    return opts.new === false ? prev : { ...doc };
  });
  KartikAlert.find = (filter) => makeQuery(() => kartikAlerts.filter(a => (filter.enabled !== undefined ? a.enabled === filter.enabled : true)));
  KartikAlert.updateOne = async () => ({ acknowledged: true });

  PushSubscription.findOneAndUpdate = (filter, update) => makeQuery(() => {
    assert.equal(update.$set.app, 'kartik');
    let doc = kartikPushRecords.find(p => p.endpoint === filter.endpoint);
    if (!doc) {
      doc = { _id: new mongoose.Types.ObjectId(), ...update.$set };
      kartikPushRecords.push(doc);
    } else {
      Object.assign(doc, update.$set);
    }
    return doc;
  });
  PushSubscription.deleteOne = (filter) => makeQuery(() => {
    assert.equal(filter.app, 'kartik', 'Kartik deleteOne must scope to app: kartik');
    const idx = kartikPushRecords.findIndex(p => (filter._id ? String(p._id) === String(filter._id) : p.endpoint === filter.endpoint && String(p.userId) === String(filter.userId)));
    if (idx !== -1) kartikPushRecords.splice(idx, 1);
    return { deletedCount: idx !== -1 ? 1 : 0 };
  });
  PushSubscription.countDocuments = (filter) => makeQuery(() => kartikPushRecords.filter(p => String(p.userId) === String(filter.userId) && p.app === 'kartik').length);
  PushSubscription.find = (filter) => makeQuery(() => kartikPushRecords.filter(p => String(p.userId) === String(filter.userId) && p.app === 'kartik'));

  const sentPushes = [];
  let pushErrorStatus = null;
  const realSend = I.webpush.sendNotification;
  I.webpush.sendNotification = async (sub, payload) => {
    if (pushErrorStatus) { const e = new Error('push err'); e.statusCode = pushErrorStatus; throw e; }
    sentPushes.push({ endpoint: sub.endpoint, payload: JSON.parse(payload) });
    return { statusCode: 201 };
  };

  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;

  t.after(async () => {
    I.webpush.sendNotification = realSend;
    restoreDescriptors(saved);
    server.closeAllConnections?.();
    await new Promise(r => server.close(r));
  });

  // 1. Google login updates nexos.users via $set, preserves User._id, nameCustom, and NexOS-only fields
  const loginRes = await fetch(`${base}/api/auth/google`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', connection: 'close' },
    body: JSON.stringify({ credential: 'valid-google-id-token' }),
  });
  assert.equal(loginRes.status, 200);
  const loginJson = await loginRes.json();
  assert.equal(loginJson.name, 'Custom Prabhu Name');
  assert.equal(loginJson.email, 'updated@example.com');

  const storedUser = nexosUsers.get(String(existingUserId));
  assert.equal(String(storedUser._id), String(existingUserId));
  assert.equal(storedUser.googleId, 'google-sub-12345');
  assert.equal(storedUser.sessionsValidAfter.toISOString(), '2026-01-01T00:00:00.000Z');
  assert.deepEqual(storedUser.nexosOnlyMeta, { plan: 'pro' });

  const setCookie = loginRes.headers.get('set-cookie') || '';
  const tokenMatch = setCookie.match(/token=([^;]+)/);
  assert.ok(tokenMatch, 'JWT cookie must be issued');
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=Lax/i);
  const decoded = jwt.verify(tokenMatch[1], process.env.JWT_SECRET);
  assert.equal(decoded.id, String(existingUserId));

  // 2. Existing JWT cookie resolves against nexos.users and keeps NexOS fields on PUT /api/me
  const cookie = `token=${tokenMatch[1]}`;
  const renameRes = await fetch(`${base}/api/me`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', cookie, connection: 'close' },
    body: JSON.stringify({ name: 'Renamed Devotee' }),
  });
  assert.equal(renameRes.status, 200);
  assert.ok(authExistsChecks >= 1);
  assert.equal(storedUser.name, 'Renamed Devotee');
  assert.equal(storedUser.sessionsValidAfter.toISOString(), '2026-01-01T00:00:00.000Z');

  // 3. Kartik state & push subscriptions write to kartikConn with the same User._id; NexOS subscriptions stay untouched
  const putState = await fetch(`${base}/api/kartik`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', cookie, connection: 'close' },
    body: JSON.stringify({ revision: 0, state: { lang: 'en', vows: [{ id: 'v0', t: 'Morning Japa', on: true }], log: {} } }),
  });
  assert.equal(putState.status, 200);
  assert.equal(kartikStates.length, 1);
  assert.equal(String(kartikStates[0].userId), String(existingUserId));

  const subRes = await fetch(`${base}/api/push/subscribe`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie, connection: 'close' },
    body: JSON.stringify({ subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/kartik-device-1', keys: { p256dh: 'k-p', auth: 'k-a' } } }),
  });
  assert.equal(subRes.status, 200);
  assert.equal(kartikPushRecords.length, 1);
  assert.equal(kartikPushRecords[0].app, 'kartik');

  const alertRes = await fetch(`${base}/api/kartik/alerts`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', cookie, connection: 'close' },
    body: JSON.stringify({ enabled: true, hour: 18, minute: 0, tz: 'Asia/Kolkata' }),
  });
  assert.equal(alertRes.status, 200);
  assert.equal((await alertRes.json()).devices, 1);

  // 4. Scheduler uses Kartik models and only touches Kartik subscriptions
  const sweepStats = await I.sweepAll(new Date(Date.UTC(2026, 9, 27, 12, 35))); // 18:05 IST on Day 2
  assert.equal(sweepStats.sent, 1);
  assert.equal(sentPushes.length, 1);
  assert.equal(sentPushes[0].endpoint, 'https://fcm.googleapis.com/fcm/send/kartik-device-1');

  // Expired 410 subscription removes only the Kartik subscription, never NexOS
  kartikAlerts[0].lastSentFor = '';
  pushErrorStatus = 410;
  await I.sweepAlerts(new Date(Date.UTC(2026, 9, 27, 12, 36)));
  pushErrorStatus = null;
  assert.equal(kartikPushRecords.length, 0);
  assert.equal(JSON.stringify(nexosPushRecords), nexosPushSnapshot);

  // 5. Deleting/missing user in nexos.users rejects JWT in requireAuth with 401
  nexosUsers.delete(String(existingUserId));
  const missingUserRes = await fetch(`${base}/api/kartik`, { headers: { cookie, connection: 'close' } });
  assert.equal(missingUserRes.status, 401);
  assert.match(missingUserRes.headers.get('set-cookie') || '', /token=;/);

  // 6. New Google sign-in creates user in nexos.users (never kartik_maas)
  OAuth2Client.prototype.verifyIdToken = async () => ({
    getPayload: () => ({
      sub: 'google-sub-brand-new',
      email: 'newdevotee@example.com',
      email_verified: true,
      name: 'New Devotee',
      picture: 'https://example.com/brandnew.png',
    }),
  });
  const newLogin = await fetch(`${base}/api/auth/google`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', connection: 'close' },
    body: JSON.stringify({ credential: 'brand-new-token' }),
  });
  assert.equal(newLogin.status, 200);
  assert.equal((await newLogin.json()).name, 'New Devotee');
  const createdUser = [...nexosUsers.values()].find(u => u.googleId === 'google-sub-brand-new');
  assert.ok(createdUser);
  assert.equal(kartikConn.models.User, undefined);
});
