// Local full stack for agents: throwaway mongod, API, seeded fake data, Vite with local API URL.
// MongoDB startup matches apps/web/e2e/fullstack/start-api.mjs.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const API_PORT = 8080;
const WEB_PORT = 3000;
const API_ORIGIN = `http://127.0.0.1:${API_PORT}`;
const WEB_ORIGIN = `http://localhost:${WEB_PORT}`;
const DEMO_SHORT_NAME = 'agentdemo';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const apiDir = fileURLToPath(new URL('../apps/api/', import.meta.url));

const children = [];
let stopping = false;

function track(child) {
  children.push(child);
  return child;
}

async function startMongo() {
  const { MongoMemoryServer } = await import('mongodb-memory-server');
  const apiPackage = JSON.parse(readFileSync(`${apiDir}package.json`, 'utf8'));
  const mongod = await MongoMemoryServer.create({
    binary: { version: apiPackage.config.mongodbMemoryServer.version },
  });
  return { mongod, mongoUri: mongod.getUri('roisalen-dev') };
}

async function waitForApi() {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${API_ORIGIN}/status`);
      if (res.ok) {
        const body = await res.text();
        if (body.includes('db is ok')) return;
      }
    } catch {
      // API still starting
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('API did not become ready in time');
}

async function seedDemoData() {
  const orgRes = await fetch(`${API_ORIGIN}/organisations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Fiktiv Demoforening',
      shortName: DEMO_SHORT_NAME,
      hidden: false,
    }),
  });
  if (!orgRes.ok) throw new Error(`seed organisation failed: ${orgRes.status}`);
  const org = await orgRes.json();

  const headers = {
    'Content-Type': 'application/json',
    'X-organisation': DEMO_SHORT_NAME,
  };
  const speakers = [
    { name: 'Kari Fiktiv', number: '1', group: 'Gruppe Alfa', sex: 'female' },
    { name: 'Ola Fiktiv', number: '2', group: 'Gruppe Beta', sex: 'male' },
  ];
  for (const speaker of speakers) {
    const add = await fetch(`${API_ORIGIN}/representatives`, {
      method: 'POST',
      headers,
      body: JSON.stringify(speaker),
    });
    if (!add.ok) throw new Error(`seed representative failed: ${add.status}`);
  }

  const queue = await fetch(`${API_ORIGIN}/speakerList`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ speakerNumber: 1 }),
  });
  if (!queue.ok) throw new Error(`seed speaker list failed: ${queue.status}`);

  const urlId = org.slug || org.shortName;
  return `${WEB_ORIGIN}/${urlId}/speaker-list`;
}

function killChild(child) {
  if (!child || child.killed) return;
  child.kill('SIGTERM');
}

async function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const child of [...children].reverse()) {
    killChild(child);
  }
  await new Promise((r) => setTimeout(r, 500));
  for (const child of children) {
    if (child.exitCode === null && !child.killed) child.kill('SIGKILL');
  }
  if (mongod) await mongod.stop();
  mongod = null;
  process.exit(code);
}

let mongod = null;

const { mongod: m, mongoUri } = await startMongo();
mongod = m;

const api = track(
  spawn(process.execPath, ['server.js'], {
    cwd: apiDir,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      NODE_ENV: 'development',
      MONGO_URI: mongoUri,
      PORT: String(API_PORT),
      ALLOWED_ORIGINS: `${WEB_ORIGIN},http://127.0.0.1:${WEB_PORT}`,
    },
  }),
);
api.stdout?.on('data', (chunk) => process.stdout.write(`[api] ${chunk}`));
api.stderr?.on('data', (chunk) => process.stderr.write(`[api] ${chunk}`));
api.on('exit', (code) => {
  if (!stopping) {
    console.error(`[dev:stack] API exited (${code ?? 1})`);
    void stop(code ?? 1);
  }
});

await waitForApi();
const speakerListUrl = await seedDemoData();

console.log('');
console.log('Local stack ready (fake data only).');
console.log(`  API:  ${API_ORIGIN}/status`);
console.log(`  Web:  ${speakerListUrl}`);
console.log('Press Ctrl+C to stop.');
console.log('');

const web = track(
  spawn(
    'npm',
    [
      'run',
      'dev',
      '-w',
      '@roisalen/web',
      '--',
      '--host',
      '127.0.0.1',
      '--port',
      String(WEB_PORT),
      '--strictPort',
      '--open',
      'false',
    ],
    {
      cwd: repoRoot,
      stdio: 'inherit',
      env: {
        ...process.env,
        VITE_API_URL: API_ORIGIN,
      },
    },
  ),
);
web.on('exit', (code) => {
  if (!stopping) void stop(code ?? 1);
});

process.on('SIGINT', () => void stop(0));
process.on('SIGTERM', () => void stop(0));