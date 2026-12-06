const test = require('node:test');
const assert = require('node:assert/strict');
const {
  RESERVED_DB_NAMES,
  buildTestMongoUris,
  assertExpectedDbNames,
  assertSafeTestDatabases,
  safeTeardownTestEnvironment,
} = require('./mongo-test-safety');

test('buildTestMongoUris handles bare localhost URIs, query params, and existing database pathnames', () => {
  // 1. Bare localhost IPv4, hostname, and IPv6 loopback
  const bare = buildTestMongoUris('mongodb://127.0.0.1:27017', { suffix: '100_200' });
  assert.equal(bare.identityDbName, 'kartik_test_identity_100_200');
  assert.equal(bare.kartikDbName, 'kartik_test_data_100_200');
  assert.equal(bare.identityUri, 'mongodb://127.0.0.1:27017/kartik_test_identity_100_200');
  assert.equal(bare.kartikUri, 'mongodb://127.0.0.1:27017/kartik_test_data_100_200');

  const namedHost = buildTestMongoUris('mongodb://localhost:27017/', { suffix: '101_201' });
  assert.equal(namedHost.identityUri, 'mongodb://localhost:27017/kartik_test_identity_101_201');
  assert.equal(namedHost.kartikUri, 'mongodb://localhost:27017/kartik_test_data_101_201');

  const ipv6 = buildTestMongoUris('mongodb://[::1]:27017', { suffix: '102_202' });
  assert.equal(ipv6.identityUri, 'mongodb://[::1]:27017/kartik_test_identity_102_202');
  assert.equal(ipv6.kartikUri, 'mongodb://[::1]:27017/kartik_test_data_102_202');

  // 2. Localhost URI with query parameters (must not append db name after query string)
  const withQuery = buildTestMongoUris('mongodb://127.0.0.1:27017/?retryWrites=true&w=majority&authSource=admin', { suffix: '103_203' });
  const idParsed = new URL(withQuery.identityUri);
  const kartikParsed = new URL(withQuery.kartikUri);
  assert.equal(idParsed.pathname, '/kartik_test_identity_103_203');
  assert.equal(kartikParsed.pathname, '/kartik_test_data_103_203');
  assert.equal(idParsed.search, '?retryWrites=true&w=majority&authSource=admin');
  assert.equal(kartikParsed.search, '?retryWrites=true&w=majority&authSource=admin');

  // 3. URI with an existing database pathname (must replace pathname, never keep /nexos)
  const withDb = buildTestMongoUris('mongodb://127.0.0.1:27017/nexos?retryWrites=true', { suffix: '104_204' });
  assert.equal(withDb.identityUri, 'mongodb://127.0.0.1:27017/kartik_test_identity_104_204?retryWrites=true');
  assert.equal(withDb.kartikUri, 'mongodb://127.0.0.1:27017/kartik_test_data_104_204?retryWrites=true');
  assert.notEqual(withDb.identityDbName, withDb.kartikDbName);
});

test('buildTestMongoUris rejects malformed URIs, fragments, unsupported schemes, and remote Atlas hosts', () => {
  const rejected = [
    '',
    '   ',
    ' mongodb://127.0.0.1:27017',
    'not-a-valid-uri',
    'http://127.0.0.1:27017/kartik',
    'mongodb://127.0.0.1:27017/#fragment',
    'mongodb://127.0.0.1:27017#',
    'mongodb:///nexos',
    'mongodb://127.0.0.1:27017,127.0.0.1:27018',
    'mongodb://127.0.0.1:27017,cluster0.example.mongodb.net:27017',
    'mongodb+srv://user:pass@cluster0.example.mongodb.net/nexos?retryWrites=true',
    'mongodb://cluster0.example.mongodb.net:27017/nexos',
    'mongodb://192.168.1.50:27017',
    'mongodb://0.0.0.0:27017',
  ];

  for (const uri of rejected) {
    assert.throws(() => buildTestMongoUris(uri, { suffix: '1_2' }), Error, `Expected rejection for: ${uri}`);
  }
});

test('assertSafeTestDatabases rejects reserved names, mismatches, and shared connections', () => {
  const expected = {
    identityDbName: 'kartik_test_identity_1_2',
    kartikDbName: 'kartik_test_data_1_2',
  };

  for (const reserved of RESERVED_DB_NAMES) {
    assert.throws(
      () => assertExpectedDbNames({ identityDbName: reserved, kartikDbName: expected.kartikDbName }),
      Error,
    );
    assert.throws(
      () => assertSafeTestDatabases({ name: reserved }, { name: expected.kartikDbName }, expected),
      /reserved|does not match/,
    );
    assert.throws(
      () => assertSafeTestDatabases({ name: expected.identityDbName }, { name: reserved }, expected),
      /reserved|does not match/,
    );
  }

  // Name mismatch / swapped / identical / empty / shared connection object
  assert.throws(
    () => assertSafeTestDatabases({ name: expected.kartikDbName }, { name: expected.identityDbName }, expected),
    /does not match/,
  );
  assert.throws(
    () => assertSafeTestDatabases({ name: expected.identityDbName }, { name: expected.identityDbName }, expected),
    /does not match/,
  );
  assert.throws(
    () => assertSafeTestDatabases({ name: '' }, { name: expected.kartikDbName }, expected),
    /no resolved database name/,
  );
  const sameConn = { name: expected.identityDbName };
  assert.throws(
    () => assertSafeTestDatabases(sameConn, sameConn, expected),
    /two distinct Mongoose connections/,
  );

  // Valid pair passes
  assertSafeTestDatabases({ name: expected.identityDbName }, { name: expected.kartikDbName }, expected);
});

test('safeTeardownTestEnvironment refuses to drop either DB on name mismatch and still closes resources', async () => {
  const expected = {
    identityDbName: 'kartik_test_identity_5_6',
    kartikDbName: 'kartik_test_data_5_6',
  };

  let idDrops = 0;
  let kartikDrops = 0;
  let httpClosed = 0;
  let dbsClosed = 0;
  let mocksRestored = 0;

  // Case 1: kartikConn points to a reserved database ('nexos') -> MUST skip BOTH drops and report error
  await assert.rejects(
    () => safeTeardownTestEnvironment({
      identityConn: { readyState: 1, name: expected.identityDbName, dropDatabase: async () => { idDrops++; } },
      kartikConn: { readyState: 1, name: 'nexos', dropDatabase: async () => { kartikDrops++; } },
      expected,
      restoreMocks: () => { mocksRestored++; },
      closeHttpServer: async () => { httpClosed++; },
      closeDBs: async () => { dbsClosed++; },
    }),
    /Skipped dropDatabase\(\) for both test databases.*reserved/,
  );
  assert.equal(idDrops, 0);
  assert.equal(kartikDrops, 0);
  assert.equal(mocksRestored, 1);
  assert.equal(httpClosed, 1);
  assert.equal(dbsClosed, 1);

  // Case 2: identityConn falls back to default 'test' -> MUST skip BOTH drops and report error
  await assert.rejects(
    () => safeTeardownTestEnvironment({
      identityConn: { readyState: 1, name: 'test', dropDatabase: async () => { idDrops++; } },
      kartikConn: { readyState: 1, name: expected.kartikDbName, dropDatabase: async () => { kartikDrops++; } },
      expected,
      closeHttpServer: async () => { httpClosed++; },
      closeDBs: async () => { dbsClosed++; },
    }),
    /Skipped dropDatabase\(\) for both test databases/,
  );
  assert.equal(idDrops, 0);
  assert.equal(kartikDrops, 0);
  assert.equal(httpClosed, 2);
  assert.equal(dbsClosed, 2);

  // Case 3: partial setup failure (only one connection opened) -> MUST skip BOTH drops and close cleanly
  await assert.rejects(
    () => safeTeardownTestEnvironment({
      identityConn: { readyState: 1, name: expected.identityDbName, dropDatabase: async () => { idDrops++; } },
      kartikConn: { readyState: 0, name: '', dropDatabase: async () => { kartikDrops++; } },
      expected,
      closeDBs: async () => { dbsClosed++; },
    }),
    /Skipped dropDatabase\(\) for both test databases/,
  );
  assert.equal(idDrops, 0);
  assert.equal(kartikDrops, 0);
  assert.equal(dbsClosed, 3);

  // Case 4: early setup failure before either connection opened -> skips drops cleanly and closes
  await safeTeardownTestEnvironment({
    identityConn: { readyState: 0, name: '', dropDatabase: async () => { idDrops++; } },
    kartikConn: { readyState: 0, name: '', dropDatabase: async () => { kartikDrops++; } },
    expected,
    closeDBs: async () => { dbsClosed++; },
  });
  assert.equal(idDrops, 0);
  assert.equal(kartikDrops, 0);
  assert.equal(dbsClosed, 4);

  // Case 5: exact match on both connected test DBs -> drops BOTH and closes all resources
  await safeTeardownTestEnvironment({
    identityConn: { readyState: 1, name: expected.identityDbName, dropDatabase: async () => { idDrops++; } },
    kartikConn: { readyState: 1, name: expected.kartikDbName, dropDatabase: async () => { kartikDrops++; } },
    expected,
    restoreMocks: () => { mocksRestored++; },
    closeHttpServer: async () => { httpClosed++; },
    closeDBs: async () => { dbsClosed++; },
  });
  assert.equal(idDrops, 1);
  assert.equal(kartikDrops, 1);
  assert.equal(mocksRestored, 2);
  assert.equal(httpClosed, 3);
  assert.equal(dbsClosed, 5);
});
