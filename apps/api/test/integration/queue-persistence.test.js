/**
 * @jest-environment node
 */
const { spawn } = require('node:child_process');
const path = require('node:path');
const request = require('supertest');
const { resetDatabase, withClient } = require('../helpers/mongo');

const apiDir = path.join(__dirname, '../..');
const org = { 'X-organisation': 'it-restart' };

let running = null;

function startApi() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['server.js'], {
      cwd: apiDir,
      env: { ...process.env, NODE_ENV: 'development', NODE_OPTIONS: '', PORT: '0' },
    });
    running = child;
    let output = '';
    child.stderr.on('data', (data) => { output += data; });
    child.stdout.on('data', (data) => {
      output += data;
      const port = /Listening at .*:(\d+)/.exec(output)?.[1];
      if (port) resolve({ child, url: `http://127.0.0.1:${port}` });
    });
    child.once('exit', (code) => reject(new Error(`API exited with ${code}: ${output}`)));
  });
}

function stopApi(child, signal) {
  return new Promise((resolve) => {
    child.once('exit', (code) => resolve(code));
    child.kill(signal);
  });
}

const savedQueue = (id) => withClient((db) => db.collection('speakerQueues').findOne({ _id: id }));

async function waitFor(check, timeoutMs = 5000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const result = await check();
    if (result) return result;
    if (Date.now() > end) throw new Error('Timed out');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

beforeEach(resetDatabase);
afterEach(() => { running?.kill('SIGKILL'); });

async function addMembers(api) {
  for (const number of [1, 2, 3]) {
    await request(api).post('/representatives').set(org).send({ name: `Test ${number}`, number, sex: 'female', group: 'A' }).expect(201);
  }
}

test('a queue is intact after a restart, and the meeting can go on', async () => {
  let { child, url } = await startApi();
  await addMembers(url);
  await request(url).post('/speakerList').set(org).send({ speakerNumber: 1 }).expect(200);
  await request(url).post('/speakerList').set(org).send({ speakerNumber: 2 }).expect(200);
  await request(url).post('/speakerList').set(org).send({ speakerNumber: 3 }).expect(200);
  await request(url).put('/speakerList/2').set(org).send({ newPlace: 1 }).expect(200);
  await request(url).post('/speakerList/0/replies').set(org).send({ replicantNumber: 2 }).expect(200);
  // The main speaker is done, so the reply is speaking
  await request(url).post('/speakerList/0').set(org).expect(200);
  const before = await request(url).get('/speakerList').set(org).expect(200);

  // Right after the last change: stopping must save it
  await request(url).post('/speakerList/0/replies').set(org).send({ replicantNumber: 3 }).expect(200);
  expect(await stopApi(child, 'SIGTERM')).toBe(0);

  ({ child, url } = await startApi());
  const after = await request(url).get('/speakerList').set(org).expect(200);
  expect(after.body.map((s) => s.number)).toEqual([1, 3, 2]);
  expect(after.body[0]).toMatchObject({ speaking: false, replies: [{ number: 2, speaking: true }, { number: 3 }] });
  expect(after.body[1]).toEqual(before.body[1]);

  await request(url).post('/speakerList/0').set(org).expect(200);
  const next = await request(url).post('/speakerList/0').set(org).expect(200);
  expect(next.body.map((s) => [s.number, s.speaking])).toEqual([[3, true], [2, false]]);

  const statistics = await waitFor(() => withClient(async (db) => {
    const rows = await db.collection('statistics').find().toArray();
    return rows.length === 3 && rows;
  }));
  expect(statistics.map((row) => [row.number, row.speakingType])).toEqual(
    expect.arrayContaining([[1, 'main'], [2, 'reply'], [3, 'reply']])
  );
  expect(await stopApi(child, 'SIGTERM')).toBe(0);
}, 30000);

test('a saved queue survives a crash', async () => {
  let { child, url } = await startApi();
  await addMembers(url);
  const queued = await request(url).post('/speakerList').set(org).send({ speakerNumber: 1 }).expect(200);
  await waitFor(() => savedQueue('it-restart'));
  await stopApi(child, 'SIGKILL');

  ({ child, url } = await startApi());
  const after = await request(url).get('/speakerList').set(org).expect(200);
  expect(after.body).toEqual(queued.body);
  await stopApi(child, 'SIGTERM');
}, 30000);

describe('in one process', () => {
  let app, db, store;

  beforeEach(() => {
    jest.resetModules();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    app = require('../../server');
    db = require('../../db');
    store = require('../../speaker-queue-store');
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await store.flush();
    await db.close();
  });

  const unavailable = () => { throw new Error('database away'); };

  test('reading a queue does no database operation', async () => {
    await addMembers(app);
    await request(app).post('/speakerList').set(org).send({ speakerNumber: 1 }).expect(200);
    await store.flush();

    const getDb = jest.spyOn(db, 'getDb');
    for (let i = 0; i < 5; i++) {
      const res = await request(app).get('/speakerList').set(org).expect(200);
      expect(res.body).toHaveLength(1);
      await request(app).get('/speakerList').set({ 'X-organisation': 'it-other' }).expect(200, []);
    }
    expect(getDb).not.toHaveBeenCalled();
  });

  test('every kind of change is saved, and an empty queue is removed', async () => {
    await addMembers(app);
    const changes = [
      () => request(app).post('/speakerList').send({ speakerNumber: 1 }),
      () => request(app).post('/speakerList').send({ speakerNumber: 2 }),
      () => request(app).post('/speakerList').send({ speakerNumber: 3 }),
      () => request(app).put('/speakerList/2').send({ newPlace: 1 }),
      () => request(app).post('/speakerList/0/replies').send({ replicantNumber: 2 }),
      () => request(app).delete('/speakerList/0/replies/0'),
      () => request(app).post('/speakerList/0'),
      () => request(app).delete('/speakerList/1'),
    ];
    for (const change of changes) {
      const res = await change().set(org).expect(200);
      await store.flush();
      expect((await savedQueue('it-restart')).list).toEqual(res.body);
    }
    await request(app).delete('/speakerList/0').set(org).expect(200, []);
    await store.flush();
    expect(await savedQueue('it-restart')).toBeNull();
  });

  test('organisations are saved apart from each other', async () => {
    const other = { 'X-organisation': 'it-other' };
    await addMembers(app);
    await request(app).post('/representatives').set(other).send({ name: 'Other', number: 9 }).expect(201);
    await request(app).post('/speakerList').set(org).send({ speakerNumber: 1 }).expect(200);
    await request(app).post('/speakerList').set(other).send({ speakerNumber: 9 }).expect(200);
    await store.flush();
    expect((await savedQueue('it-restart')).list.map((s) => s.number)).toEqual([1]);
    expect((await savedQueue('it-other')).list.map((s) => s.number)).toEqual([9]);
  });

  test('the meeting goes on while the database is away, and is saved when it is back', async () => {
    await addMembers(app);
    await request(app).post('/speakerList').set(org).send({ speakerNumber: 1 }).expect(200);
    await request(app).post('/speakerList').set(org).send({ speakerNumber: 2 }).expect(200);
    await store.flush();

    const getDb = jest.spyOn(db, 'getDb').mockImplementation(unavailable);
    await request(app).put('/speakerList/1').set(org).send({ newPlace: 0 }).expect(200);
    await request(app).delete('/speakerList/1').set(org).expect(200);
    expect((await savedQueue('it-restart')).list.map((s) => s.number)).toEqual([1, 2]);

    getDb.mockRestore();
    await store.flush();
    expect((await savedQueue('it-restart')).list.map((s) => s.number)).toEqual([2]);
  });

  test('answers 503 until saved queues are loaded, so they are not overwritten', async () => {
    const list = [{ name: 'Test 1', number: 1, replies: [], speaking: true }];
    await withClient((database) => database.collection('speakerQueues').insertOne({ _id: 'it-restart', list }));

    const loadAll = jest.spyOn(store, 'loadAll').mockRejectedValue(new Error('database away'));
    await request(app).get('/speakerList').set(org).expect(503);
    await request(app).delete('/speakerList/0').set(org).expect(503);

    loadAll.mockRestore();
    await request(app).get('/speakerList').set(org).expect(200, list);
  });
});
