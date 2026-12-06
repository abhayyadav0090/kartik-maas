const RESERVED_DB_NAMES = new Set([
  'nexos',
  'kartik_maas',
  'jan_samadhan',
  'admin',
  'local',
  'config',
  'test',
]);

const ALLOWED_LOCAL_HOSTS = new Set([
  '127.0.0.1',
  'localhost',
  '[::1]',
  '::1',
]);

const IDENTITY_DB_RE = /^kartik_test_identity_[A-Za-z0-9_]+$/;
const KARTIK_DB_RE = /^kartik_test_data_[A-Za-z0-9_]+$/;
const SUFFIX_RE = /^[A-Za-z0-9_]+$/;

function buildTestMongoUris(rawUri, options = {}) {
  if (typeof rawUri !== 'string' || !rawUri.trim()) {
    throw new Error('KARTIK_TEST_MONGO_URI must be a non-empty MongoDB URI string.');
  }
  const trimmed = rawUri.trim();
  if (trimmed !== rawUri || /\s/.test(trimmed)) {
    throw new Error('KARTIK_TEST_MONGO_URI must not contain whitespace.');
  }
  if (trimmed.includes('#')) {
    throw new Error('KARTIK_TEST_MONGO_URI must not contain a URI fragment (#).');
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (_) {
    throw new Error('KARTIK_TEST_MONGO_URI is malformed and could not be parsed.');
  }

  if (parsed.protocol !== 'mongodb:') {
    throw new Error(`Unsupported MongoDB URI scheme "${parsed.protocol}"; only mongodb:// localhost URIs are allowed for integration tests.`);
  }
  if (parsed.hash) {
    throw new Error('KARTIK_TEST_MONGO_URI must not contain a URI fragment (#).');
  }
  if (!parsed.hostname || parsed.host.includes(',')) {
    throw new Error('KARTIK_TEST_MONGO_URI must specify a single localhost MongoDB host.');
  }

  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_LOCAL_HOSTS.has(host)) {
    throw new Error(`Refusing non-local MongoDB host "${parsed.hostname}"; integration tests allow localhost only (127.0.0.1, localhost, ::1).`);
  }

  const suffix = options.suffix !== undefined
    ? String(options.suffix)
    : `${process.pid}_${Date.now()}`;
  if (!SUFFIX_RE.test(suffix)) {
    throw new Error('Generated test database suffix contains invalid characters.');
  }

  const identityDbName = `kartik_test_identity_${suffix}`;
  const kartikDbName = `kartik_test_data_${suffix}`;
  assertExpectedDbNames({ identityDbName, kartikDbName });

  const idUrl = new URL(parsed.toString());
  idUrl.pathname = `/${identityDbName}`;
  const kartikUrl = new URL(parsed.toString());
  kartikUrl.pathname = `/${kartikDbName}`;

  if (idUrl.pathname === kartikUrl.pathname) {
    throw new Error('Generated identity and Kartik test database names must be distinct.');
  }

  return {
    identityDbName,
    kartikDbName,
    identityUri: idUrl.toString(),
    kartikUri: kartikUrl.toString(),
  };
}

function assertExpectedDbNames(expected) {
  if (!expected || typeof expected !== 'object') {
    throw new Error('Expected test database names are required.');
  }
  const { identityDbName, kartikDbName } = expected;
  if (typeof identityDbName !== 'string' || !IDENTITY_DB_RE.test(identityDbName)) {
    throw new Error(`Invalid expected identity test database name: "${identityDbName}"`);
  }
  if (typeof kartikDbName !== 'string' || !KARTIK_DB_RE.test(kartikDbName)) {
    throw new Error(`Invalid expected Kartik test database name: "${kartikDbName}"`);
  }
  if (RESERVED_DB_NAMES.has(identityDbName.toLowerCase()) || RESERVED_DB_NAMES.has(kartikDbName.toLowerCase())) {
    throw new Error('Generated test database names cannot match reserved database names.');
  }
  if (identityDbName === kartikDbName) {
    throw new Error('Identity and Kartik test database names must be different.');
  }
}

function assertSingleConnectionDb(conn, label, expectedName) {
  const actual = conn && typeof conn.name === 'string' ? conn.name : '';
  if (!actual) {
    throw new Error(`Refusing database operation: ${label} has no resolved database name.`);
  }
  if (RESERVED_DB_NAMES.has(actual.toLowerCase())) {
    throw new Error(`Refusing database operation: ${label} database "${actual}" is reserved.`);
  }
  if (actual !== expectedName) {
    throw new Error(`Refusing database operation: ${label} database "${actual}" does not match expected "${expectedName}".`);
  }
  return actual;
}

function assertSafeTestDatabases(identityConn, kartikConn, expected) {
  assertExpectedDbNames(expected);
  if (!identityConn || !kartikConn || identityConn === kartikConn) {
    throw new Error('Identity and Kartik test connections must be two distinct Mongoose connections.');
  }
  const actualIdentity = assertSingleConnectionDb(identityConn, 'identityConn', expected.identityDbName);
  const actualKartik = assertSingleConnectionDb(kartikConn, 'kartikConn', expected.kartikDbName);
  if (actualIdentity === actualKartik) {
    throw new Error(`Refusing database operation: identityConn and kartikConn point to the same database "${actualIdentity}".`);
  }
}

async function safeTeardownTestEnvironment({
  identityConn,
  kartikConn,
  expected,
  restoreMocks,
  closeHttpServer,
  closeDBs,
}) {
  const errors = [];

  if (typeof restoreMocks === 'function') {
    try { restoreMocks(); } catch (err) { errors.push(err); }
  }

  if (typeof closeHttpServer === 'function') {
    try { await closeHttpServer(); } catch (err) { errors.push(err); }
  }

  const idReadyState = identityConn ? identityConn.readyState : 0;
  const kartikReadyState = kartikConn ? kartikConn.readyState : 0;
  const anyConnected = idReadyState === 1 || kartikReadyState === 1 || Boolean(identityConn && identityConn.name) || Boolean(kartikConn && kartikConn.name);

  if (anyConnected) {
    let safeToDrop = false;
    try {
      assertSafeTestDatabases(identityConn, kartikConn, expected);
      if (idReadyState !== 1 || kartikReadyState !== 1) {
        throw new Error(`Refusing dropDatabase(): both test connections must be connected (readyState: identity=${idReadyState}, kartik=${kartikReadyState}).`);
      }
      safeToDrop = true;
    } catch (err) {
      errors.push(new Error(`Skipped dropDatabase() for both test databases: ${err.message}`));
    }

    if (safeToDrop) {
      try {
        await Promise.all([identityConn.dropDatabase(), kartikConn.dropDatabase()]);
      } catch (err) {
        errors.push(err);
      }
    }
  }

  if (typeof closeDBs === 'function') {
    try { await closeDBs(); } catch (err) { errors.push(err); }
  }

  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) {
    throw new AggregateError(errors, errors.map(e => e && e.message ? e.message : String(e)).join('; '));
  }
}

module.exports = {
  RESERVED_DB_NAMES,
  ALLOWED_LOCAL_HOSTS,
  buildTestMongoUris,
  assertExpectedDbNames,
  assertSafeTestDatabases,
  safeTeardownTestEnvironment,
};
