import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { startTestServer, addUser } from './helpers.js';
import { digestWindow, runDigest } from '../server/lib/digest.js';
import { createMailer } from '../server/lib/mailer.js';

// Bug 1: Late-night leads (00:00 - 05:30 IST) must be included in the next morning's digest
test('Bug 1: digest window uses IST midnight and includes late-night leads', async () => {
  const t = await startTestServer();
  // 2026-05-10 09:00 AM IST = 2026-05-10T03:30:00Z
  const nineAmIst = new Date('2026-05-10T03:30:00.000Z');
  const { ymd, start, end } = digestWindow(nineAmIst);

  assert.equal(ymd, '2026-05-09');
  assert.equal(start.toISOString(), '2026-05-08T18:30:00.000Z'); // 2026-05-09 00:00:00 IST
  assert.equal(end.toISOString(), '2026-05-09T18:29:59.999Z');   // 2026-05-09 23:59:59.999 IST

  // Lead created at 00:30 AM IST on 2026-05-09 (= 2026-05-08T19:00:00.000Z)
  t.db
    .prepare("INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)")
    .run('Night Owl', 'night@mail.example', 'Late enquiry', 'sales', '2026-05-08T19:00:00.000Z');

  const result = await runDigest(t.db, createMailer(t.db), nineAmIst);
  assert.equal(result.count, 1);
  assert.equal(result.leads[0].email, 'night@mail.example');
  await t.close();
});

// Bug 2: "Leads today" counter must read from DB so it works across Lambda instances/restarts
test('Bug 2: /api/stats reflects leads created outside in-memory state', async () => {
  const t = await startTestServer();
  // Simulate a lead inserted by another Lambda instance directly into the shared DB
  t.db
    .prepare("INSERT INTO leads (name, email, message, team) VALUES (?, ?, ?, ?)")
    .run('Lambda Lead', 'lambda@mail.example', 'Hello', 'sales');

  const res = await t.request('/api/stats');
  assert.equal(res.status, 200);
  assert.equal(res.body.leadsToday, 1);
  await t.close();
});

// Bug 3: /api/leads must not execute N+1 queries
test('Bug 3: /api/leads fetches leads with constant number of DB queries', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });

  const insert = t.db.prepare("INSERT INTO leads (name, email, message, team) VALUES (?, ?, ?, ?)");
  for (let i = 0; i < 50; i++) {
    insert.run(`Lead ${i}`, `lead${i}@mail.example`, 'Msg', 'sales');
  }

  let prepareCalls = 0;
  const origPrepare = t.db.prepare.bind(t.db);
  t.db.prepare = (...args) => {
    prepareCalls += 1;
    return origPrepare(...args);
  };

  const res = await t.request('/api/leads', { userId: 1 });
  assert.equal(res.status, 200);
  assert.equal(res.body.length, 50);
  // 1 query for currentUser + 1 query for leads list (not 100+ N+1 queries)
  assert.ok(prepareCalls <= 3, `Expected <= 3 queries, got ${prepareCalls}`);
  await t.close();
});

// Bug 4: Sales manager must only see sales team leads, not accounts team leads
test('Bug 4: manager can only see leads belonging to their own team', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 2, role: 'manager', team: 'sales' });

  const salesRes = await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'Sales Lead', email: 's@mail.example', message: 'Buy', team: 'sales' },
  });
  const accountsRes = await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'Accounts Lead', email: 'a@mail.example', message: 'Invoice', team: 'accounts' },
  });

  const listRes = await t.request('/api/leads', { userId: 2 });
  assert.equal(listRes.status, 200);
  assert.equal(listRes.body.length, 1);
  assert.equal(listRes.body[0].id, salesRes.body.id);

  const detailRes = await t.request(`/api/leads/${accountsRes.body.id}`, { userId: 2 });
  assert.equal(detailRes.status, 404);
  await t.close();
});

// Bug 5: Migration 004 backfills empty content from body for existing notes
test('Bug 5: migration 004 backfills notes.content from notes.body', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  const leadRes = await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'Note Lead', email: 'n@mail.example', message: 'Hi' },
  });

  // Simulate a pre-migration note where body is populated and content is NULL
  t.db
    .prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, NULL)')
    .run(leadRes.body.id, 1, 'Legacy note text');

  const sql = fs.readFileSync('server/migrations/004_backfill_notes_content.sql', 'utf8');
  t.db.exec(sql);

  const detailRes = await t.request(`/api/leads/${leadRes.body.id}`, { userId: 1 });
  assert.equal(detailRes.status, 200);
  assert.equal(detailRes.body.notes.length, 1);
  assert.equal(detailRes.body.notes[0].text, 'Legacy note text');
  await t.close();
});

// Bug 6: Duplicate form submissions with same submission_id must not create duplicate leads or emails
test('Bug 6: duplicate submission_id is idempotent and sends only one email', async () => {
  const t = await startTestServer();
  const payload = {
    name: 'Repeat User',
    email: 'repeat@mail.example',
    message: 'Double tap',
    submission_id: 'sub-unique-123',
  };

  const first = await t.request('/api/leads', { method: 'POST', body: payload });
  const second = await t.request('/api/leads', { method: 'POST', body: payload });

  assert.equal(first.status, 201);
  assert.equal(second.status, 200);
  assert.equal(second.body.id, first.body.id);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  await t.close();
});