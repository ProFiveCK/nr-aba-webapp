// Fit for Duty check-in load test: 640 participants scanned into one session
// from 8 devices at once, each with its own staff login, against the real API
// server and a disposable Postgres. Local and synthetic only: it never accepts
// an existing database or URL.
//
//   node scripts/fit-for-duty-check-in-load.mjs
//
// Each device loads the participant list (as the register page does), scans
// its share of cards as fast as the server answers, and asks for register
// changes every 10 seconds, as the page does. Prior attendance (12 weeks, two
// programmes twice a week) makes each scan's reply work out a realistic phase.
import { randomBytes, randomUUID } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
import assert from 'node:assert/strict';

const PARTICIPANTS = 640;
const DEVICES = 8;
const POLL_MS = 10_000;
const P95_BUDGET_MS = { scan: 1000, rescan: 1000, changes: 500, participant_list: 1000 };

const backend = resolve(fileURLToPath(new URL('..', import.meta.url)));
const name = `ron-ffd-load-${randomBytes(5).toString('hex')}`;
const output = mkdtempSync(join(tmpdir(), 'ffd-check-in-load-'));
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const samples = {};
const sizes = {};
let errors = 0;

async function freePort() {
  const s = net.createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

const percentile = (values, p) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
};

let server;
let pool;
let log;
try {
  const password = randomBytes(24).toString('base64url');
  docker('run', '-d', '--rm', '--name', name, '-e', `POSTGRES_PASSWORD=${password}`, '-e', 'POSTGRES_USER=load', '-e', 'POSTGRES_DB=ffd_load',
    '-p', '127.0.0.1::5432', 'postgres:15');
  let ready = false;
  for (let i = 0; i < 60 && !ready; i++) {
    try { docker('exec', name, 'pg_isready', '-h', '127.0.0.1', '-U', 'load'); ready = true; } catch { await delay(500); }
  }
  assert.ok(ready, 'The disposable database did not become ready.');
  const dbPort = docker('port', name, '5432/tcp').trim().split(':').at(-1);
  Object.assign(process.env, {
    DATABASE_URL: `postgres://load:${password}@127.0.0.1:${dbPort}/ffd_load`, JWT_SECRET: randomBytes(32).toString('hex'), NODE_ENV: 'test',
    SMTP_HOST: '', ACCRUAL_SCHEDULER: 'off', GOVERNMENT_LEAVE_SCHEDULER: 'off', DEFAULT_ADMIN_EMAIL: '', DEFAULT_ADMIN_PASSWORD: '',
  });
  const db = await import('../src/db.js');
  pool = db.pool;
  await db.initSchema();
  const auth = await import('../src/services/authService.js');
  const { newCardCode, cardLabel, addDays } = await import('../src/lib/fitForDutyRules.js');

  // Eight scanning devices, each signed in as its own attendance staff member.
  const devices = [];
  for (let d = 0; d < DEVICES; d++) {
    const { rows: [staff] } = await pool.query(
      `INSERT INTO reviewers (email, display_name, role, password_hash) VALUES ($1, $2, 'public_health', 'x') RETURNING *`,
      [`door${d + 1}@load.example.test`, `Door ${d + 1}`]);
    await auth.setCapabilities(staff.id, ['public_health_access', 'public_health_assess']);
    const { tokenId, expiresAt } = await auth.createSession(staff.id);
    devices.push({ token: auth.buildTokenPayload(staff, tokenId, expiresAt), cards: [] });
  }

  // 640 participants at LV1 for 12 weeks, with a card each.
  const { rows: [{ today }] } = await pool.query("SELECT (NOW() AT TIME ZONE 'Pacific/Nauru')::date::text AS today");
  const start = addDays(today, -84);
  const codes = new Set();
  while (codes.size < PARTICIPANTS) codes.add(newCardCode());
  const people = [...codes].map((code, i) => ({ id: randomUUID(), name: `Synthetic participant ${String(i + 1).padStart(3, '0')}`, code }));
  await pool.query(
    `INSERT INTO public_health_participants (id, full_name, card_code, card_issued_on, enrolled_on)
     SELECT id::uuid, name, code, $2::date, $2::date FROM jsonb_to_recordset($1) AS p(id text, name text, code text)`,
    [JSON.stringify(people), start]);
  await pool.query(
    `INSERT INTO public_health_participant_levels (participant_id, level, effective_from, reason)
     SELECT id, 'LV1', $1::date, 'initial' FROM public_health_participants`, [start]);
  people.forEach((p, i) => devices[i % DEVICES].cards.push(cardLabel(p.code)));

  // Twelve weeks of history: two programmes, twice a week each, about 70% attendance.
  const { rows: programmes } = await pool.query(
    "INSERT INTO public_health_programmes (name, points) VALUES ('Synthetic walking group', 1), ('Synthetic circuit class', 2) RETURNING id, points");
  for (let week = 0; week < 12; week++) {
    for (const [p, offsets] of [[programmes[0], [0, 3]], [programmes[1], [1, 4]]]) {
      for (const offset of offsets) {
        const { rows: [s] } = await pool.query(
          'INSERT INTO public_health_sessions (programme_id, held_on, points) VALUES ($1, $2, $3) RETURNING id',
          [p.id, addDays(start, week * 7 + offset), p.points]);
        await pool.query(
          `INSERT INTO public_health_attendance (session_id, participant_id, method)
           SELECT $1, id, 'scan' FROM public_health_participants WHERE random() < 0.7`, [s.id]);
      }
    }
  }
  const { rows: [{ n: history }] } = await pool.query('SELECT count(*)::int AS n FROM public_health_attendance');

  // Today's session, on the walking group.
  const { rows: [session] } = await pool.query(
    'INSERT INTO public_health_sessions (programme_id, held_on, points) VALUES ($1, $2, 1) RETURNING id', [programmes[0].id, today]);

  // The real API server, with its rate limits.
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  log = openSync(join(output, 'api.log'), 'a');
  server = spawn(process.execPath, ['src/server.js'], {
    cwd: backend, env: { ...process.env, PORT: String(port), FRONTEND_BASE_URL: base, CORS_ORIGIN: base }, stdio: ['ignore', log, log],
  });
  let up = false;
  for (let i = 0; i < 120 && !up; i++) {
    if (server.exitCode !== null) break;
    try { up = (await fetch(`${base}/health`)).ok; } catch { /* not yet */ }
    if (!up) await delay(250);
  }
  assert.ok(up, `The API did not start; see ${join(output, 'api.log')}.`);

  async function call(label, device, method, path, body) {
    const begun = performance.now();
    const response = await fetch(base + path, {
      method,
      headers: { Authorization: `Bearer ${device.token}`, Origin: base, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    (samples[label] ||= []).push(performance.now() - begun);
    (sizes[label] ||= []).push(text.length);
    if (!response.ok) {
      errors += 1;
      throw new Error(`${method} ${path}: ${response.status} ${text.slice(0, 200)}`);
    }
    return JSON.parse(text);
  }

  // Each device opens the register: who can be checked in, and the session.
  // The full participant list is fetched once, to compare.
  await call('participant_list_full', devices[0], 'GET', '/api/public-health/participants');
  await Promise.all(devices.map((device) => call('participant_list', device, 'GET', '/api/public-health/check-in/participants')));
  await Promise.all(devices.map((device) => call('session', device, 'GET', `/api/public-health/sessions/${session.id}`)));

  // Scan everyone in from 8 devices, each asking for changes every 10 seconds.
  const began = performance.now();
  let scanning = true;
  const results = {};
  const pollers = devices.map(async (device) => {
    let since = new Date(Date.now() - 60_000).toISOString();
    for (let next = performance.now() + POLL_MS; scanning; next += POLL_MS) {
      while (scanning && performance.now() < next) await delay(50);
      if (!scanning) break;
      const changes = await call('changes', device, 'GET', `/api/public-health/sessions/${session.id}/changes?since=${encodeURIComponent(since)}`);
      since = new Date(new Date(changes.now).getTime() - 30_000).toISOString();
    }
  });
  await Promise.all(devices.map(async (device) => {
    for (const card of device.cards) {
      const reply = await call('scan', device, 'POST', `/api/public-health/sessions/${session.id}/attendance`, { card });
      results[reply.result] = (results[reply.result] || 0) + 1;
    }
  }));
  const wall = (performance.now() - began) / 1000;
  scanning = false;
  await Promise.all(pollers);

  // Everyone scanned again: each is told they are already in.
  await Promise.all(devices.map(async (device) => {
    for (const card of device.cards.slice(0, 20)) {
      const reply = await call('rescan', device, 'POST', `/api/public-health/sessions/${session.id}/attendance`, { card });
      assert.equal(reply.result, 'already');
    }
  }));

  const { rows: [{ n: recorded }] } = await pool.query('SELECT count(*)::int AS n FROM public_health_attendance WHERE session_id = $1', [session.id]);
  const final = await call('changes', devices[0], 'GET', `/api/public-health/sessions/${session.id}/changes?since=${encodeURIComponent(new Date().toISOString())}`);
  const register = await call('session', devices[0], 'GET', `/api/public-health/sessions/${session.id}`);
  assert.equal(recorded, PARTICIPANTS, 'everyone recorded once');
  assert.equal(results.recorded, PARTICIPANTS, 'every first scan recorded');
  assert.equal(final.attended, PARTICIPANTS);
  assert.equal(register.attendance.length, PARTICIPANTS);

  const summary = Object.fromEntries(Object.entries(samples).map(([label, values]) => [label, {
    requests: values.length,
    p50_ms: Math.round(percentile(values, 50)),
    p95_ms: Math.round(percentile(values, 95)),
    max_ms: Math.round(Math.max(...values)),
    mean_kb: Math.round(sizes[label].reduce((a, b) => a + b, 0) / sizes[label].length / 102.4) / 10,
  }]));
  const over = Object.entries(P95_BUDGET_MS).filter(([label, budget]) => summary[label] && summary[label].p95_ms > budget);
  const report = {
    at: new Date().toISOString(),
    host: 'Local workstation: actual API server, disposable PostgreSQL 15, synthetic data; not a production sizing claim',
    participants: PARTICIPANTS,
    devices: DEVICES,
    prior_attendance_rows: history,
    scan_wall_seconds: Math.round(wall * 10) / 10,
    scans_per_second: Math.round((PARTICIPANTS / wall) * 10) / 10,
    full_register_kb: Math.round(JSON.stringify(register).length / 102.4) / 10,
    http_errors: errors,
    summary,
    p95_budgets_ms: P95_BUDGET_MS,
    passed: errors === 0 && over.length === 0,
  };
  writeFileSync(join(output, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  console.log(`Report: ${join(output, 'report.json')}`);
  if (!report.passed) process.exitCode = 1;
} catch (err) {
  console.error(err);
  process.exitCode = 1;
} finally {
  if (server && server.exitCode === null) server.kill('SIGTERM');
  if (log !== undefined) closeSync(log);
  await pool?.end().catch(() => {});
  try { docker('rm', '-fv', name); } catch { /* already gone */ }
}
