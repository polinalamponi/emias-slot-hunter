// test/speciality.test.js — запись к врачу без направления (по специальности).
// Ответы ЕМИАС здесь выдуманные, по образцу запросов, которые сайт делает в
// «Записаться к врачу» (их подсмотрел ghzym, форк ghzym/emias-slot-hunter).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createUtil } = require('../core/util.js');
const { createFilters } = require('../core/filters.js');
const { createTargets } = require('../core/targets.js');
const { createDiscover } = require('../core/discover.js');
const { createRunner } = require('../core/runner.js');
const { createUiState } = require('../userscript/ui-state.js');

const util = createUtil();
const filters = createFilters(util);
const ui = createUiState();
const NOW = util.toMs('2026-12-01T09:00:00+03:00');
const ok = (payload) => ({ ok: true, status: 200, json: { payload } });

function fakeApi(handlers) {
  const calls = [];
  const call = async (path, body) => {
    calls.push({ path, body });
    for (const [match, res] of handlers) if (path.includes(match)) return typeof res === 'function' ? res(body, path) : res;
    throw new Error('нет обработчика для ' + path);
  };
  return { calls, backoffUntil: () => 0, post: call, getForPatient: (path, params) => call(path, params) };
}

/* ---------- список специальностей ---------- */

const SPECIALITIES = [
  { code: 'therapist', title: 'Терапевт', specialities: [{ specialityCode: 2001, specialityName: 'Терапия' }, { specialityCode: 2002, specialityName: 'Врач общей практики' }] },
  { code: 'pin', title: 'Закреплённые', specialities: [{ specialityCode: 2003 }] },
  { code: 'ent', title: 'Оториноларинголог (ЛОР)', specialities: [{ specialityCode: 2004 }] },
  { code: 'dup', title: 'Терапевт повторно', specialities: [{ specialityCode: 2001 }] },
  { code: 'paid', title: 'Косметолог', specialities: [{ specialityCode: 2005, paid: true }] },
  { code: 'derm', title: 'Дерматовенеролог', specialities: [{ specialityCode: 2006, ignoreAttachment: true }] },
  { code: 'multi', title: 'Офтальмолог', specialities: [{ specialityCode: 2007, isMultipleLpuSpeciality: true }] },
];

test('специальности: группы с кодами, без «закреплённых» и повторов; платные и особые формы серым', async () => {
  const api = fakeApi([['getSpecialitiesInfo', ok(SPECIALITIES)]]);
  const list = await createDiscover({ api }).specialities();
  assert.deepEqual(api.calls[0].body, { isChatBotEnabled: false });
  assert.deepEqual(list.map((o) => o.title), ['Дерматовенеролог', 'Косметолог', 'Оториноларинголог (ЛОР)', 'Офтальмолог', 'Терапевт']);
  const therapist = list.find((o) => o.title === 'Терапевт');
  assert.equal(therapist.scenario, 'bookSpeciality');
  assert.equal(therapist.supported, true);
  assert.deepEqual(therapist.source.codes, ['2001', '2002']);
  assert.equal(therapist.id, 'spec:2001');
  assert.equal(list.find((o) => o.title === 'Косметолог').supported, false);
  assert.match(list.find((o) => o.title === 'Дерматовенеролог').unsupportedReason, /филиал/);
  assert.match(list.find((o) => o.title === 'Офтальмолог').unsupportedReason, /отдельную форму/);
});

test('специальности: ошибка ЕМИАС превращается в понятное сообщение', async () => {
  const api = fakeApi([['getSpecialitiesInfo', { ok: false, status: 500, json: null, explained: { message: 'ЕМИАС временно отвечает ошибкой, пауза 30 секунд.' } }]]);
  await assert.rejects(() => createDiscover({ api }).specialities(), /временно отвечает ошибкой/);
});

/* ---------- цели визита ---------- */

test('цели визита: типы поликлиник из прикрепления, вложенные цели раскрыты, телемедицина пропущена', async () => {
  const api = fakeApi([
    ['v2/policy', ok({ patient: { attachments: [{ lpu: { lpuType: { id: 1 } } }, { lpu: { lpuType: { id: 3 } } }, { lpu: { lpuType: { id: 1 } } }] } })],
    ['getInquiryPurpose', ok([
      { title: 'Плохое самочувствие или боль', inquiryPurposeId: 61, inquiryPurposeCode: 251, lpuTypeId: [1] },
      { title: 'Консультация', receptionForm: { code: 'personal' }, purpose: [
        { title: 'Первичная', inquiryPurposeId: 70, inquiryPurposeCode: 300, groupMedicalSpeciality: [{ specialities: [{ code: 2001 }] }] },
      ] },
      { title: 'Видеоконсультация', inquiryPurposeId: 62, inquiryPurposeCode: 252, receptionForm: { code: 'telemedicine' } },
    ])],
  ]);
  const list = await createDiscover({ api }).purposes({ source: { codes: ['2001', '2002'] } });
  assert.deepEqual(api.calls[1].body, { isMainPage: false, isReferral: false, lpuTypeId: '1,3', specialityCode: '2001,2002' });
  assert.deepEqual(list, [
    { inquiryPurposeId: 61, inquiryPurposeCode: 251, title: 'Плохое самочувствие или боль', allowed: [], lpuTypeIds: [1] },
    { inquiryPurposeId: 70, inquiryPurposeCode: 300, title: 'Консультация / Первичная', allowed: ['2001'], lpuTypeIds: [] },
  ]);
});

test('цели визита: только телемедицина — понятная ошибка', async () => {
  const api = fakeApi([
    ['v2/policy', ok({ patient: { attachments: [] } })],
    ['getInquiryPurpose', ok([{ title: 'Видео', inquiryPurposeId: 62, inquiryPurposeCode: 252, receptionForm: { code: 'telemedicine' } }])],
  ]);
  await assert.rejects(() => createDiscover({ api }).purposes({ source: { codes: ['2001'] } }), /очный приём/);
});

/* ---------- поиск ---------- */

const ADDRESS = 'улица Тестовая, д. 4, к. 1';
const room = (id, address) => ({ id, name: String(id), room: { defaultAddress: address } });
const doctor = (id, extra = {}) => ({
  id, name: 'Врач ' + id, lpuId: 10, arSpecialityId: 2001, complexResource: [room(id * 10, ADDRESS)],
  receptionType: [{ primary: '1', home: '0', code: 3 }, { primary: '0', home: '1', code: 4 }], ...extra,
});
const DOCTORS = { doctorsInfo: [{ lpuId: 10, availableResources: [
  doctor(1),
  doctor(2, { availableByReferral: true }),
  doctor(3, { isTmk: true }),
  doctor(4, { arSpecialityId: 9999 }),
  doctor(5, { name: 'Иванова И.И.' }),
], notAvailableResources: [doctor(6)] }] };
const scheduleFor = (crId) => ok({
  availableResource: { complexResource: [room(crId, ADDRESS)] },
  scheduleOfDay: [{ date: '2026-12-02', scheduleBySlot: [{ slot: [
    { startTime: '2026-12-02T10:00:00+03:00', endTime: '2026-12-02T10:15:00+03:00' },
  ] }] }],
});

const purpose = { inquiryPurposeId: 61, inquiryPurposeCode: 251, title: 'Плохое самочувствие или боль', allowed: [], lpuTypeIds: [1] };
const specTarget = {
  id: 'spec:2001', scenario: 'bookSpeciality', title: 'Терапевт', mode: 'auto', source: { group: 'therapist', codes: ['2001', '2002'] },
  purpose, minLeadMs: 2 * 3600000, travelMs: 3600000, respectTravel: true,
};

test('поиск без направления: врачи по специальности и цели, без направления и телемедицины', async () => {
  const api = fakeApi([['getDoctorsInfo', ok(DOCTORS)], ['getAvailableResourceScheduleInfo', (body) => scheduleFor(body.complexResourceId)]]);
  const r = await createTargets({ api, filters, util }).search(specTarget, { now: NOW, appointments: [] });
  assert.deepEqual(api.calls[0].body, { specialityId: ['2001', '2002'], inquiryPurposeId: 61, purposeReceptionForm: 'personal', lpuTypeId: [1] });
  const asked = api.calls.filter((c) => c.path.includes('Schedule')).map((c) => c.body.availableResourceId);
  assert.deepEqual(asked, [1, 4, 5], 'по направлению, телемедицина и недоступные не спрашиваются; личный код врача не фильтр');
  assert.equal(api.calls[1].body.inquiryPurposeId, 61);
  assert.equal(r.candidates.length, 3);
  assert.deepEqual(
    { code: r.candidates[0].code, lpuId: r.candidates[0].lpuId, receptionTypeId: r.candidates[0].receptionTypeId, address: r.candidates[0].address },
    { code: '2001', lpuId: 10, receptionTypeId: 3, address: ADDRESS },
  );
});

test('поиск без направления: фильтр по фамилии и цель визита со своим списком специальностей', async () => {
  const api = fakeApi([['getDoctorsInfo', ok(DOCTORS)], ['getAvailableResourceScheduleInfo', (body) => scheduleFor(body.complexResourceId)]]);
  const t = createTargets({ api, filters, util });
  const r = await t.search({ ...specTarget, doctorContains: '+"иванова"', purpose: { ...purpose, allowed: ['2001'] } }, { now: NOW, appointments: [] });
  assert.deepEqual(api.calls[0].body.specialityId, ['2001']);
  assert.deepEqual(r.candidates.map((c) => c.name), ['Иванова И.И.']);
});

test('поиск без направления: без цели визита в ЕМИАС не ходим', async () => {
  const api = fakeApi([]);
  const r = await createTargets({ api, filters, util }).search({ ...specTarget, purpose: null }, { now: NOW, appointments: [] });
  assert.equal(api.calls.length, 0);
  assert.match(r.notes[0], /цель визита/);
});

/* ---------- запись ---------- */

const cand = {
  slot: { startTime: '2026-12-02T10:00:00+03:00', endTime: '2026-12-02T10:15:00+03:00' }, address: ADDRESS,
  resourceId: 1, complexResourceId: 10, name: 'Врач 1', code: '2001', lpuId: 10, receptionTypeId: 3,
};
const booked = { id: 555, startTime: '2026-12-02T10:00:00', lpuAddress: ADDRESS, lpuId: 10, toDoctor: { specialityId: 2001, specialityName: 'Терапия' } };

test('запись без направления: проверка ЕМИАС, запись с целью визита, жалобой и видом приёма, сверка по списку', async () => {
  let listed = [];
  const api = fakeApi([
    ['chatBot/check', ok({ inquiryPurposeBlock: false, complaint: { id: 77 } })],
    ['createAppointment', () => { listed = [booked]; return ok({ appointmentId: 555 }); }],
    ['getAppointmentReceptionsByPatient', () => ok({ appointment: listed })],
  ]);
  const res = await createTargets({ api, filters, util }).act(specTarget, cand, { now: NOW, appointments: [] });
  assert.equal(res.ok, true);
  assert.equal(res.verified, true);
  assert.equal(res.newAppointment.id, 555);
  assert.deepEqual(api.calls[0].body, { inquiryPurposeId: 61, specialityId: 2001, lpuId: 10 }, 'код врача числом, как у сайта');
  assert.deepEqual(api.calls[1].body, {
    availableResourceId: 1, complexResourceId: 10, startTime: cand.slot.startTime, endTime: cand.slot.endTime,
    inquiryPurposeId: 61, inquiryPurposeCode: 251, receptionTypeId: 3, complaintId: 77,
  });
});

test('запись без направления: ЕМИАС просит опрос — не записываем и останавливаем цель', async () => {
  const api = fakeApi([['chatBot/check', ok({ inquiryPurposeBlock: true })]]);
  const res = await createTargets({ api, filters, util }).act(specTarget, cand, { now: NOW, appointments: [] });
  assert.equal(res.ok, false);
  assert.equal(res.action, 'stopTarget');
  assert.match(res.message, /анкету о симптомах/);
  assert.ok(!api.calls.some((c) => c.path.includes('createAppointment')));
});

/* ---------- раннер: запись к этому врачу уже есть ---------- */

function runnerWith(appts) {
  const events = [];
  const runner = createRunner({
    targets: { search: async () => ({ candidates: [], rejected: [], notes: [] }), act: async () => ({ ok: false }) },
    api: { post: async () => ok({ appointment: appts }), backoffUntil: () => 0 },
    session: { needsRefresh: () => false, refresh: async () => true, refreshedAt: 0 },
    timer: { schedule: () => {}, cancel: () => {} },
    now: () => NOW,
    emit: (type, payload) => events.push({ type, payload }),
    config: { slowMs: 30000, minIntervalMs: 30000, refreshAt: 0.6, sleepFactor: 3, staleFactor: 3 },
  });
  return { runner, events };
}

test('к этому врачу уже есть запись: без «искать раньше» цель завершается с понятной заметкой', async () => {
  const { runner } = runnerWith([{ ...booked, id: 9 }]);
  runner.setTargets([{ ...specTarget, keepImproving: false }]);
  const report = await runner.dryRun();
  assert.match(report.items[0].notes[0], /к этому врачу уже есть запись на 2026-12-02 10:00/);
});

test('к участковому уже есть запись: узнаём её по личному коду врача, который видели в поиске', async () => {
  const { runner } = runnerWith([{ ...booked, id: 9, toDoctor: { specialityId: 602 } }]);
  runner.setTargets([{ ...DISTRICT, keepImproving: false, source: { ...DISTRICT.source, doctorSpecialityIds: ['602', '69'] } }]);
  const report = await runner.dryRun();
  assert.match(report.items[0].notes[0], /к этому врачу уже есть запись/);
});

test('к этому врачу уже есть запись: с «искать раньше» цель становится переносом этой записи', async () => {
  const { runner, events } = runnerWith([{ ...booked, id: 9 }]);
  runner.setTargets([{ ...specTarget, keepImproving: true }]);
  await runner.dryRun();
  const upd = events.find((e) => e.type === 'targetUpdated');
  assert.equal(upd.payload.scenario, 'shiftDoctor');
  assert.equal(upd.payload.source.appointmentId, 9);
  assert.equal(upd.payload.current, '2026-12-02T10:00:00+03:00');
});

/* ---------- мастер: цель и её описание ---------- */

const option = {
  id: 'spec:2001', scenario: 'bookSpeciality', title: 'Терапевт', source: { group: 'therapist', codes: ['2001', '2002'] },
  purposes: [purpose, { inquiryPurposeId: 70, inquiryPurposeCode: 300, title: 'Консультация / Первичная', allowed: ['2001'], lpuTypeIds: [] }],
};

test('buildTarget: цель визита по умолчанию первая, выбранная — по id', () => {
  const byDefault = ui.buildTarget(option, ui.normalizeForm({ whenPreset: 'asap', where: 'any', mode: 'auto' }));
  assert.equal(byDefault.scenario, 'bookSpeciality');
  assert.equal(byDefault.purpose.inquiryPurposeId, 61);
  const chosen = ui.buildTarget(option, ui.normalizeForm({ whenPreset: 'asap', where: 'any', mode: 'auto', specPurposeId: '70' }));
  assert.deepEqual(chosen.purpose, { inquiryPurposeId: 70, inquiryPurposeCode: 300, title: 'Консультация / Первичная', allowed: ['2001'], lpuTypeIds: [] });
});

test('describeTarget: запись без направления описана по-человечески', () => {
  const t = ui.buildTarget(option, ui.normalizeForm({ whenPreset: 'morning', where: 'any', mode: 'confirm' }));
  const text = ui.describeTarget(t);
  assert.match(text, /^Запишу к врачу «Терапевт» без направления, /);
  assert.match(text, /время до 12:00/);
  assert.match(text, /цель визита: Плохое самочувствие или боль/);
  assert.match(text, /уточняю перед записью/);
});

/* ---------- живая проверка 30.11: окошки на сайте есть, а охотник их не видел ---------- */

test('поиск без направления: номер кабинета в расписании строкой — окошки всё равно находятся', async () => {
  const api = fakeApi([
    ['getDoctorsInfo', ok({ doctorsInfo: [{ lpuId: 10, availableResources: [doctor(1)] }] })],
    ['getAvailableResourceScheduleInfo', ok({
      availableResource: { complexResource: [room(10, ADDRESS)] },
      scheduleOfDay: [{ scheduleBySlot: [{ complexResourceId: '10', slot: [
        { startTime: '2026-12-02T10:00:00+03:00', endTime: '2026-12-02T10:15:00+03:00' },
      ] }] }],
    })],
  ]);
  const r = await createTargets({ api, filters, util }).search(specTarget, { now: NOW, appointments: [] });
  assert.equal(r.candidates.length, 1);
});

test('поиск без направления: адреса нет в расписании — берём из списка врачей для того же кабинета', async () => {
  const api = fakeApi([
    ['getDoctorsInfo', ok({ doctorsInfo: [{ lpuId: 10, availableResources: [doctor(1)] }] })],
    ['getAvailableResourceScheduleInfo', ok({
      availableResource: { id: 1 },
      scheduleOfDay: [{ scheduleBySlot: [{ complexResourceId: 10, slot: [
        { startTime: '2026-12-02T10:00:00+03:00', endTime: '2026-12-02T10:15:00+03:00' },
      ] }] }],
    })],
  ]);
  const r = await createTargets({ api, filters, util }).search(specTarget, { now: NOW, appointments: [] });
  assert.equal(r.candidates.length, 1);
  assert.equal(r.candidates[0].address, ADDRESS);
});

test('поиск без направления: окошек нет — заметка объясняет, сколько врачей и почему отсеяны', async () => {
  const api = fakeApi([
    ['getDoctorsInfo', ok({ doctorsInfo: [{ lpuId: 10, availableResources: [
      doctor(1, { availableByReferral: true }), doctor(2, { isTmk: true }),
    ] }] })],
  ]);
  const r = await createTargets({ api, filters, util }).search(specTarget, { now: NOW, appointments: [] });
  assert.equal(r.candidates.length, 0);
  assert.match(r.notes.join('\n'), /ЕМИАС показал врачей: 2, отсеяно: только по направлению: 1; только онлайн: 1/);
});

// Живая проверка 30.11: группа «Участковый врач» — код 200, а у врачей
// личные коды 602 (терапевт) и 69 (врач общей практики). Сайт с тем же
// запросом показывает обоих, охотник отсеивал всех.
const DISTRICT = { ...specTarget, title: 'Участковый врач', source: { group: 'district', codes: ['200'] } };
const districtDoctors = ok({ doctorsInfo: [{ lpuId: 10, availableResources: [
  doctor(1, { arSpecialityId: 602 }), doctor(2, { arSpecialityId: 69 }),
] }] });

test('участковый врач: врачи с личными кодами 602 и 69 не отсеиваются, их коды запоминаются', async () => {
  const api = fakeApi([['getDoctorsInfo', districtDoctors], ['getAvailableResourceScheduleInfo', (body) => scheduleFor(body.complexResourceId)]]);
  const t = { ...DISTRICT };
  const r = await createTargets({ api, filters, util }).search(t, { now: NOW, appointments: [] });
  assert.deepEqual(api.calls[0].body.specialityId, ['200']);
  assert.equal(r.candidates.length, 2);
  assert.deepEqual(r.candidates.map((c) => c.code).sort(), ['602', '69']);
  assert.deepEqual(t.source.doctorSpecialityIds.sort(), ['602', '69']);
});

test('участковый врач: после записи сверка находит запись с личным кодом врача 602', async () => {
  let listed = [];
  const api = fakeApi([
    ['chatBot/check', ok({ inquiryPurposeBlock: false })],
    ['createAppointment', () => { listed = [{ ...booked, toDoctor: { specialityId: 602 } }]; return ok({ appointmentId: 555 }); }],
    ['getAppointmentReceptionsByPatient', () => ok({ appointment: listed })],
  ]);
  const res = await createTargets({ api, filters, util }).act(DISTRICT, { ...cand, code: '602' }, { now: NOW, appointments: [] });
  assert.equal(res.verified, true);
  assert.deepEqual(api.calls[0].body, { inquiryPurposeId: 61, specialityId: 602, lpuId: 10 });
});

/* ---------- живая проверка 1.12: запись к участковому уже есть, а коды врачей ещё не известны ---------- */

function runnerFinding(appts, acts) {
  const events = [];
  const scheduled = [];
  const runner = createRunner({
    targets: {
      // как настоящий поиск: узнаёт личный код врача и находит окошко
      search: async (t) => {
        t.source = { ...t.source, doctorSpecialityIds: ['602'] };
        return { candidates: [{ ...cand, code: '602' }], rejected: [], notes: [] };
      },
      act: async () => { acts.push(1); return { ok: true, verified: true, message: 'Готово' }; },
    },
    api: { post: async () => ok({ appointment: appts }), backoffUntil: () => 0 },
    session: { needsRefresh: () => false, refresh: async () => true, refreshedAt: 0 },
    timer: { schedule: (ms, fn) => scheduled.push(fn), cancel: () => scheduled.splice(0) },
    now: () => NOW,
    emit: (type, payload) => events.push({ type, payload }),
    config: { slowMs: 30000, minIntervalMs: 30000, refreshAt: 0.6, sleepFactor: 3, staleFactor: 3 },
  });
  return { runner, events };
}

test('к участковому уже есть запись (602): узнаём её на первом же прогоне, после поиска', async () => {
  const acts = [];
  const { runner } = runnerFinding([{ ...booked, id: 9, toDoctor: { specialityId: 602 } }], acts);
  runner.setTargets([{ ...DISTRICT, keepImproving: false }]);
  const report = await runner.dryRun();
  assert.equal(report.items[0].would, null, 'повторную запись не предлагаем');
  assert.match(report.items[0].notes[0], /к этому врачу уже есть запись/);
});

test('к участковому уже есть запись (602): на первом цикле охоты не записываем повторно', async () => {
  const acts = [];
  const { runner } = runnerFinding([{ ...booked, id: 9, toDoctor: { specialityId: 602 } }], acts);
  runner.setTargets([{ ...DISTRICT, keepImproving: false }]);
  runner.confirmDryRun((await runner.dryRun()).id);
  await runner.start();
  await runner.tick();
  assert.equal(acts.length, 0, 'createAppointment не вызывали');
});

test('психолог: ЕМИАС отдал только врачей с закрытой самозаписью — разбор так и говорит', async () => {
  const closed = Array.from({ length: 7 }, (_, i) => ({ id: 100 + i }));
  const api = fakeApi([['getDoctorsInfo', ok({ doctorsInfo: [{ lpuId: 10, availableResources: [], notAvailableDoctors: closed }] })]]);
  const r = await createTargets({ api, filters, util }).search(specTarget, { now: NOW, appointments: [] });
  assert.match(r.notes.join('\n'), /ЕМИАС показал врачей: 7, отсеяно: самозапись закрыта: 7/);
});

/* ---------- живая проверка 1.12: анкета о симптомах, пауза ЕМИАС, итог прогона ---------- */

test('холостой прогон: ЕМИАС просит анкету — не обещаем «записал бы», объясняем, как быть', async () => {
  const runner = createRunner({
    targets: {
      search: async () => ({ candidates: [{ ...cand, code: '602' }], rejected: [], notes: [] }),
      act: async () => ({ ok: false }),
      precheck: async () => ({ blocked: true, message: 'ЕМИАС просит перед записью заполнить анкету о симптомах' }),
    },
    api: { post: async () => ok({ appointment: [] }), backoffUntil: () => 0 },
    session: { needsRefresh: () => false, refresh: async () => true, refreshedAt: 0 },
    timer: { schedule: () => {}, cancel: () => {} }, now: () => NOW, emit: () => {},
    config: { slowMs: 30000, minIntervalMs: 30000, refreshAt: 0.6, sleepFactor: 3, staleFactor: 3 },
  });
  runner.setTargets([DISTRICT]);
  const report = await runner.dryRun();
  assert.equal(report.items[0].would, null);
  assert.equal(report.items[0].blocked, true);
  const text = ui.describeDryRunItem({ ...report.items[0], title: 'Участковый врач' });
  assert.match(text, /^Участковый врач: сам охотник записать не сможет/);
  assert.match(text, /анкету о симптомах/);
});

test('precheck: спрашивает chatBot/check тем же запросом, что и запись, и ничего не бронирует', async () => {
  const api = fakeApi([['chatBot/check', ok({ specialityBlocked: true, inquiryPurposeBlock: true, complaint: { id: 1, isRequired: true } })]]);
  const pc = await createTargets({ api, filters, util }).precheck(DISTRICT, { ...cand, code: '602' });
  assert.equal(pc.blocked, true);
  assert.match(pc.message, /перенос анкету не просит/);
  assert.deepEqual(api.calls.map((c) => c.path), ['v6/chatBot/check']);
  assert.deepEqual(api.calls[0].body, { inquiryPurposeId: 61, specialityId: 602, lpuId: 10 });
});

test('пауза ЕМИАС до первого кабинета: «не успел проверить», а не «окошек нет»', async () => {
  const api = fakeApi([['getDoctorsInfo', { ok: false, status: 429, json: null, explained: { message: 'ЕМИАС просит не частить, пауза 30 секунд.', action: 'wait' } }]]);
  const r = await createTargets({ api, filters, util }).search(specTarget, { now: NOW, appointments: [] });
  assert.equal(r.paused, true);
  const text = ui.describeDryRunItem({ title: 'Терапевт', waiting: true, paused: true, warnings: [], notes: r.notes });
  assert.match(text, /^Терапевт: не успел проверить, ЕМИАС попросил паузу/);
});

test('итог прогона без окошка и без ожидания (цель уже выполнена) не падает', () => {
  const text = ui.describeDryRunItem({ title: 'Терапевт', would: null, waiting: false, warnings: [], notes: ['к этому врачу уже есть запись на 2026-12-02 10:00'] });
  assert.match(text, /^Терапевт: искать не нужно\n  · к этому врачу уже есть запись/);
});
