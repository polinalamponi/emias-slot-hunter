// test/people.test.js — «Для кого ищем»: другие люди из аккаунта ЕМИАС.
// Идея и первая версия — userspoon (PR #17). Полисы собираем по частям,
// чтобы scripts/check-fixtures.js не принял тестовые данные за настоящие.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { create } = require('../core/index.js');

const modules = Object.assign({}, ...['util', 'errors', 'filters', 'session', 'api', 'discover', 'targets', 'runner']
  .map((name) => require('../core/' + name + '.js')));
const NOW = Date.parse('2026-12-01T06:00:00Z');
const ME = '0000' + '1111' + '2222' + '3333';
const KID = '0000' + '4444' + '5555' + '6666';
const ME_BIRTH = '1990-05-06';
const KID_BIRTH = '2018-03-04';

function reply(json, status = 200) {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(json), json: async () => json };
}

function setup({ policies } = {}) {
  const store = {
    'persist:sessionAuth': JSON.stringify({ accessToken: '"t"', refreshToken: '"r"', idToken: 'null', ctime: '"2026-12-01T05:00:00Z"' }),
    'persist:persist': JSON.stringify({ persistOmsNumber: JSON.stringify(ME) }),
  };
  const storage = { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = String(v); } };
  const calls = [];
  const list = policies || [
    { omsNumber: KID, birthDate: KID_BIRTH + 'T00:00:00' },
    { omsNumber: ME, birthDate: ME_BIRTH },
    { omsNumber: KID, birthDate: KID_BIRTH },
  ];
  const fetch = async (url, opts) => {
    const body = opts && opts.body ? JSON.parse(opts.body) : null;
    calls.push({ url, body });
    if (url.includes('policy/list')) return reply({ payload: { policies: list } });
    if (url.includes('getAppointmentReceptionsByPatient')) return reply({ payload: { appointment: [] } });
    if (url.includes('getAssignmentsReferralsInfo')) return reply({ payload: { arInfo: {} } });
    if (url.includes('getDoctorsInfo')) return reply({ payload: { doctorsInfo: [] } });
    throw new Error('неожиданный запрос ' + url);
  };
  const timer = { schedule() {}, cancel() {} };
  const core = create({ storage, fetch, modules, now: () => NOW, timer, channel: null });
  return { core, calls };
}

test('listPeople: все люди аккаунта без повторов, «вы» первым, имя — последние цифры полиса и дата рождения', async () => {
  const { core } = setup();
  await core.init();
  const people = await core.listPeople();
  assert.deepEqual(people.map((p) => ({ self: p.self, label: p.label })), [
    { self: true, label: 'полис …3333 · 06.05.1990' },
    { self: false, label: 'полис …6666 · 04.03.2018' },
  ]);
  assert.ok(people.every((p) => !p.key.includes(KID) && !p.key.includes(ME)), 'полного номера полиса в ключе нет');
});

test('usePerson: запросы уходят с полисом и датой рождения выбранного человека, null возвращает к себе', async () => {
  const { core, calls } = setup();
  await core.init();
  const kid = (await core.listPeople()).find((p) => !p.self);
  await core.usePerson(kid.key);
  assert.equal(core.currentPerson(), kid.key);
  await core.discover();
  const asKid = calls.filter((c) => c.url.includes('getAssignmentsReferralsInfo')).pop();
  assert.equal(asKid.body.omsNumber, KID);
  assert.equal(asKid.body.birthDate, KID_BIRTH);
  await core.usePerson(null);
  assert.equal(core.currentPerson(), null);
  await core.discover();
  const asMe = calls.filter((c) => c.url.includes('getAssignmentsReferralsInfo')).pop();
  assert.equal(asMe.body.omsNumber, ME);
});

test('usePerson: человека нет в аккаунте — понятная ошибка, охотник остаётся на прежнем человеке', async () => {
  const { core } = setup();
  await core.init();
  await assert.rejects(() => core.usePerson('9999|2001-01-01'), /больше нет в аккаунте/);
  assert.equal(core.currentPerson(), null);
});

test('usePerson: два разных полиса с одинаковыми последними цифрами и датой — не угадываем', async () => {
  const twin = '0000' + '7777' + '8888' + '6666';
  const { core } = setup({ policies: [{ omsNumber: ME, birthDate: ME_BIRTH }, { omsNumber: KID, birthDate: KID_BIRTH }, { omsNumber: twin, birthDate: KID_BIRTH }] });
  await core.init();
  await assert.rejects(() => core.usePerson('6666|' + KID_BIRTH), /несколько полисов/);
});

test('init возвращает охотника к вошедшему человеку', async () => {
  const { core } = setup();
  await core.init();
  const kid = (await core.listPeople()).find((p) => !p.self);
  await core.usePerson(kid.key);
  await core.init();
  assert.equal(core.currentPerson(), null);
});

test('раннер: цель настроена для другого человека — не ищем и не записываем, в прогоне предупреждение', async () => {
  const { core, calls } = setup();
  await core.init();
  const kid = (await core.listPeople()).find((p) => !p.self);
  core.setTargets([{ id: 'spec:2001', scenario: 'bookSpeciality', title: 'Педиатр', mode: 'auto', personKey: kid.key,
    source: { codes: ['2001'] }, purpose: { inquiryPurposeId: 61, inquiryPurposeCode: 251, allowed: [], lpuTypeIds: [] } }]);
  const before = calls.length;
  const report = await core.dryRun();
  assert.match(report.items[0].warnings[0], /для другого человека/);
  assert.ok(!calls.slice(before).some((c) => c.url.includes('getDoctorsInfo')), 'врачей для чужой цели не спрашивали');

  await core.usePerson(kid.key);
  const ok = await core.dryRun();
  assert.equal(ok.items[0].warnings.length, 0);
  assert.ok(calls.slice(before).some((c) => c.url.includes('getDoctorsInfo') && c.body.omsNumber === KID), 'после переключения ищем по полису ребёнка');
});
