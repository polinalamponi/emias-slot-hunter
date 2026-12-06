// test/edit-running.test.js — изменить условия, не останавливая поиск:
// runner.preview() и runner.replaceTargets().
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createRunner } = require('../core/runner.js');

function harness(overrides = {}) {
  let t = 1000000;
  const events = [];
  const scheduled = [];
  const searched = [];
  const targets = {
    search: async (tg) => { searched.push(tg.id + ':' + (tg.timeFrom || '')); return overrides.search ? overrides.search(tg) : { candidates: [], rejected: [], notes: [] }; },
    act: overrides.act || (async () => ({ ok: true, verified: true, message: 'Готово', newAppointment: { id: 1, startTime: '2026-09-24T09:00:00' } })),
  };
  const api = {
    post: overrides.apiPost || (async () => ({ ok: true, json: { payload: { appointment: [] } } })),
    backoffUntil: () => 0,
  };
  const runner = createRunner({
    targets, api,
    session: { needsRefresh: () => false, refresh: async () => true, refreshedAt: 0 },
    timer: { schedule: (ms, fn) => scheduled.push({ ms, fn }), cancel: () => scheduled.splice(0) },
    now: () => t,
    emit: (type, payload) => events.push({ type, payload }),
    config: { slowMs: 30000, minIntervalMs: 30000, refreshAt: 0.6, sleepFactor: 3, staleFactor: 3 },
  });
  return { runner, events, scheduled, searched, advance: (ms) => { t += ms; } };
}

const target = { id: 'doc', scenario: 'shiftDoctor', title: 'Эндокринолог', mode: 'auto', current: '2026-10-08T10:00:00+03:00', source: { appointmentId: 5 } };
const cand = { slot: { startTime: '2026-10-05T14:00:00+03:00', endTime: '2026-10-05T14:15:00+03:00' }, address: 'улица Тестовая, д. 3', resourceId: 1, complexResourceId: 2 };

async function running(h, list) {
  h.runner.setTargets(list);
  h.runner.confirmDryRun((await h.runner.dryRun()).id);
  await h.runner.start();
}

test('preview не трогает идущий поиск: цели, подтверждение и события прежние', async () => {
  const h = harness();
  await running(h, [target]);
  const eventsBefore = h.events.length;
  const report = await h.runner.preview([{ ...target, timeFrom: '13:00' }]);
  assert.ok(report.preview);
  const st = h.runner.status();
  assert.equal(st.running, true);
  assert.equal(st.confirmed, true);
  assert.equal(h.events.length, eventsBefore);
  // Следующая проверка идёт по старым целям.
  h.searched.length = 0;
  await h.runner.tick();
  assert.deepEqual(h.searched, ['doc:']);
});

test('replaceTargets подменяет цели без остановки, следующая проверка по новым', async () => {
  const h = harness();
  await running(h, [target]);
  const report = await h.runner.preview([{ ...target, timeFrom: '13:00' }]);
  h.runner.replaceTargets(report.id);
  const st = h.runner.status();
  assert.equal(st.running, true);
  assert.equal(st.confirmed, true);
  assert.equal(h.scheduled.length, 1);
  h.searched.length = 0;
  await h.scheduled[0].fn();
  assert.deepEqual(h.searched, ['doc:13:00']);
  assert.ok(!h.events.some((e) => e.type === 'needDryRun'));
});

test('replaceTargets можно добавить новую цель к идущему поиску', async () => {
  const h = harness();
  await running(h, [target]);
  const report = await h.runner.preview([target, { ...target, id: 'lab', title: 'Кровь' }]);
  h.runner.replaceTargets(report.id);
  assert.deepEqual(h.runner.status().targets.map((t) => t.id), ['doc', 'lab']);
});

test('если за время правки поиск записал, новые условия не применяются', async () => {
  let found = false;
  const h = harness({ search: async () => (found ? { candidates: [cand], rejected: [], notes: [] } : { candidates: [], rejected: [], notes: [] }) });
  await running(h, [{ ...target, keepImproving: true }]);
  const report = await h.runner.preview([{ ...target, timeFrom: '13:00' }]);
  found = true;
  await h.runner.tick(); // старый поиск успел перенести запись
  assert.ok(h.events.some((e) => e.type === 'booked'));
  assert.throws(() => h.runner.replaceTargets(report.id), (e) => e.code === 'changed');
  h.searched.length = 0;
  h.advance(30000);
  await h.runner.tick();
  assert.deepEqual(h.searched, ['doc:']); // поиск идёт по прежним условиям
});

test('replaceTargets только по отчёту последнего preview', async () => {
  const h = harness();
  await running(h, [target]);
  const first = await h.runner.preview([{ ...target, timeFrom: '13:00' }]);
  h.advance(1000);
  await h.runner.preview([{ ...target, timeFrom: '15:00' }]);
  assert.throws(() => h.runner.replaceTargets(first.id), /устарела/);
});

test('replaceTargets, когда поиск уже не идёт: ошибка notRunning, ничего не запускается', async () => {
  const h = harness();
  await running(h, [target]);
  const report = await h.runner.preview([{ ...target, timeFrom: '13:00' }]);
  h.runner.stop();
  assert.throws(() => h.runner.replaceTargets(report.id), (e) => e.code === 'notRunning');
  assert.equal(h.runner.status().running, false);
});

test('проверка, начатая по старым целям, после подмены ничего не записывает', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  let acted = 0;
  let slow = false;
  const h = harness({
    search: async () => { if (slow) await gate; return { candidates: [cand], rejected: [], notes: [] }; },
    act: async () => { acted++; return { ok: true, verified: true, message: 'Готово' }; },
  });
  await running(h, [target]);
  const report = await h.runner.preview([{ ...target, timeFrom: '15:00' }]);
  slow = true;
  const tick = h.runner.tick();
  await new Promise((r) => setImmediate(r));
  h.runner.replaceTargets(report.id);
  release();
  await tick;
  assert.equal(acted, 0);
  assert.equal(h.runner.status().running, true);
});

test('preview цели, по которой запись уже есть, не шлёт событий и не меняет поиск', async () => {
  const appt = { id: 9, startTime: '2026-10-08T10:00:00', lpuId: 3, toLdp: { id: 1 }, referral: { referralId: 555 } };
  const h = harness({ apiPost: async () => ({ ok: true, json: { payload: { appointment: [appt] } } }) });
  await running(h, [target]);
  const before = h.events.length;
  const ldp = { id: 'ldp', scenario: 'bookLdp', title: 'УЗИ', mode: 'auto', keepImproving: true, source: { referralId: 555 } };
  const report = await h.runner.preview([target, ldp]);
  assert.equal(h.events.length, before);
  // Применяются исходные цели (новая запись), раннер сам переведёт её в перенос.
  h.runner.replaceTargets(report.id);
  assert.equal(h.runner.status().targets[1].id, 'ldp');
});
