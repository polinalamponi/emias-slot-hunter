const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { create } = require('../core/index.js');
const { createUiState } = require('../userscript/ui-state.js');
const doctors = require('./fixtures/doctors-li.json');
const schedule = require('./fixtures/schedule.json');

const modules = Object.assign({}, ...['util', 'errors', 'filters', 'session', 'api', 'discover', 'targets', 'runner']
  .map((name) => require('../core/' + name + '.js')));
const NOW = Date.parse('2026-09-23T06:00:00Z');
const OMS = Array(16).fill('0').join('');
const BIRTH = ['2000', '01', '01'].join('-');
const uiSource = fs.readFileSync(path.join(__dirname, '../userscript/ui-dom.js'), 'utf8');

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function reply(json, status = 200) {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(json), json: async () => json };
}

async function environment({ mode = 'auto', scenario = 'shiftLab', intercept = async () => null } = {}) {
  const target = {
    id: 'lab', title: 'Кровь', scenario, mode, minLeadMs: 7200000, respectTravel: false,
    current: scenario === 'shiftLab' ? '2026-09-30T10:00:00+03:00' : null,
    source: { moId: 10000001, samplingTypeId: 1, appointmentId: 1, referralId: 555 },
  };
  const store = {
    'persist:sessionAuth': JSON.stringify({ accessToken: '"test"', refreshToken: '"refresh"', idToken: 'null', ctime: '"2026-09-23T06:00:00Z"' }),
    'persist:persist': JSON.stringify({ persistOmsNumber: JSON.stringify(OMS) }),
  };
  const storage = { getItem: (key) => store[key] ?? null, setItem: (key, value) => { store[key] = String(value); } };
  const calls = [];
  const events = [];
  const timer = { queue: [], schedule(ms, fn) { this.queue.push(fn); }, cancel() { this.queue.length = 0; } };
  let booked = null;
  const fetch = async (url, options) => {
    const body = JSON.parse(options.body || '{}');
    calls.push({ url, body });
    const intercepted = await intercept(url, body);
    if (intercepted) return intercepted;
    if (url.includes('refreshTokens')) return reply({ access_token: 'fresh', refresh_token: 'fresh-refresh', expires_in: 3600 });
    if (url.includes('policy/list')) return reply({ payload: { policies: [{ omsNumber: OMS, birthDate: BIRTH }] } });
    if (url.includes('getAppointmentReceptionsByPatient')) return reply({ payload: { appointment: booked ? [booked] : [] } });
    if (url.includes('getDoctorsInfoForLI')) return reply(doctors);
    if (url.includes('getAvailableResourceScheduleInfo')) return reply(schedule);
    if (url.includes('createAppointment') || url.includes('shiftAppointment')) {
      booked = { id: 77, startTime: body.startTime.slice(0, 19), endTime: body.endTime.slice(0, 19),
        lpuId: 10000001, lpuAddress: 'улица Тестовая, д. 2', toBM: { id: 1 } };
      return reply({ payload: {} });
    }
    throw new Error('Неожиданный запрос ' + url);
  };
  function createCore() {
    const core = create({ storage, fetch, modules, now: () => NOW, timer });
    core.on('*', (event) => events.push(event));
    return core;
  }
  const core = createCore();
  await core.init({ identity: { oms: OMS, birth: BIRTH } });
  core.setTargets([target]);
  const report = await core.dryRun();
  core.confirmDryRun(report.id);
  storage.setItem('emiasSlotHunter:config', JSON.stringify({ enabled: true, targets: [target], confirmedFor: report.targetsHash }));
  return { core, createCore, fetch, storage, calls, events, timer };
}

for (const restart of [false, true]) {
  test(`сквозной перенос: отказ после остановки не вызывает повтор с referralId (перезапуск ${restart})`, async () => {
    const entered = deferred();
    const response = deferred();
    const env = await environment({ intercept: async (url) => {
      if (url.includes('shiftAppointment')) { entered.resolve(); return response.promise; }
    } });
    await env.core.start();
    const tick = env.timer.queue.shift()();
    await entered.promise;
    env.core.stop();
    if (restart) await env.core.start();
    response.resolve(reply({ error: { code: 'TEST_NEEDS_REFERRAL' } }, 400));
    await tick;
    assert.equal(env.calls.filter((call) => call.url.includes('shiftAppointment')).length, 1);
    assert.ok(!env.events.some((event) => event.type === 'booked'));
  });
}

test('сквозной перенос: работающий поиск повторяет отказ с referralId и проверяет результат', async () => {
  let attempts = 0;
  const env = await environment({ intercept: async (url) => {
    if (url.includes('shiftAppointment') && ++attempts === 1) return reply({ error: { code: 'TEST_NEEDS_REFERRAL' } }, 400);
  } });
  await env.core.start();
  await env.timer.queue.shift()();
  const writes = env.calls.filter((call) => call.url.includes('shiftAppointment'));
  assert.equal(writes.length, 2);
  assert.equal(writes[1].body.referralId, 555);
  assert.ok(env.events.some((event) => event.type === 'booked'));
});

for (const stopDuring of ['response', 'refresh']) {
  test(`сквозная запись: 401 не повторяет запись после остановки во время ${stopDuring}`, async () => {
    const entered = deferred();
    const response = deferred();
    let attempts = 0;
    const env = await environment({ scenario: 'bookLab', intercept: async (url) => {
      if (url.includes('createAppointment') && ++attempts === 1) {
        if (stopDuring === 'response') { entered.resolve(); await response.promise; }
        return reply({}, 401);
      }
      if (url.includes('refreshTokens') && stopDuring === 'refresh') { entered.resolve(); await response.promise; }
    } });
    await env.core.start();
    const tick = env.timer.queue.shift()();
    await entered.promise;
    env.core.stop();
    response.resolve();
    await tick;
    assert.equal(attempts, 1);
    assert.ok(!env.events.some((event) => event.type === 'booked'));
  });
}

test('сквозная запись: работающий поиск обновляет токен после 401 и подтверждает запись', async () => {
  let attempts = 0;
  const env = await environment({ scenario: 'bookLab', intercept: async (url) => {
    if (url.includes('createAppointment') && ++attempts === 1) return reply({}, 401);
  } });
  await env.core.start();
  await env.timer.queue.shift()();
  assert.equal(attempts, 2);
  assert.equal(env.calls.filter((call) => call.url.includes('refreshTokens')).length, 1);
  assert.ok(env.events.some((event) => event.type === 'booked'));
});

// Минимальный DOM для запуска всего ui-dom.js. Клики проходят через обработчики
// настоящего интерфейса, а запросы — через реальные session/api/targets/runner.
class Element {
  constructor(tagName) {
    this.tagName = tagName;
    this.children = [];
    this.parentNode = null;
    this.listeners = {};
    this.className = '';
    this.hidden = false;
    this.ownText = '';
  }
  get firstChild() { return this.children[0] || null; }
  get textContent() { return this.ownText + this.children.map((child) => child.textContent).join(''); }
  set textContent(value) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this.ownText = '';
    if (this.tagName === '#text') this.ownText = String(value);
    else if (String(value)) {
      const text = new Element('#text');
      text.ownText = String(value);
      this.appendChild(text);
    }
  }
  appendChild(child) { child.parentNode = this; this.children.push(child); return child; }
  removeChild(child) {
    const index = this.children.indexOf(child);
    assert.ok(index >= 0);
    this.children.splice(index, 1);
    child.parentNode = null;
  }
  replaceChild(child, previous) {
    const index = this.children.indexOf(previous);
    assert.ok(index >= 0);
    this.children[index] = child;
    child.parentNode = this;
    previous.parentNode = null;
  }
  attachShadow() { this.shadowRoot = new Element('shadow-root'); return this.shadowRoot; }
  setAttribute(key, value) { this[key] = value; }
  addEventListener(type, handler) { this.listeners[type] = handler; }
  click() { return this.listeners.click(); }
  querySelectorAll(selector) {
    const matches = (node) => selector.startsWith('.') ? node.className.split(' ').includes(selector.slice(1)) : node.tagName === selector;
    return this.children.flatMap((child) => [...(matches(child) ? [child] : []), ...child.querySelectorAll(selector)]);
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}

async function mountUi(env, extra = {}) {
  const body = new Element('body');
  const timers = new Map();
  let nextTimer = 0;
  let core;
  const setTimer = (fn, ms) => { timers.set(++nextTimer, { fn, ms }); return nextTimer; };
  class FixedDate extends Date {
    constructor(...args) { super(...(args.length ? args : [NOW])); }
    static now() { return NOW; }
  }
  vm.runInNewContext(uiSource, {
    window: { localStorage: env.storage, fetch: env.fetch },
    document: { body, createElement: (tag) => new Element(tag), createTextNode: (text) => {
      const node = new Element('#text'); node.textContent = text; return node;
    }, ...(extra.document || {}) },
    ...(extra.navigator ? { navigator: extra.navigator } : {}),
    EmiasCore: { create: () => { core = env.createCore(); return core; }, createUiState },
    Date: FixedDate, console,
    setTimeout: setTimer, setInterval: setTimer, clearTimeout: (id) => timers.delete(id), clearInterval: (id) => timers.delete(id),
  });
  await new Promise(setImmediate);
  if (extra.expectRunning !== false) assert.equal(core.status().running, true, 'интерфейс возобновил поиск из настроек');
  const root = body.children[0].shadowRoot;
  const button = (text) => {
    const found = root.querySelectorAll('button').find((node) => node.textContent.includes(text));
    assert.ok(found, 'кнопка ' + text);
    return found;
  };
  return { core, root, button, timers };
}

for (const outcome of ['cancelled', 'refused', 'booked', 'restarted']) {
  test(`интерфейс → API → интерфейс: подтверждение и ${outcome}`, async () => {
    const entered = deferred();
    const response = deferred();
    let blocked = false;
    const env = await environment({ mode: 'confirm', scenario: 'bookLab', intercept: async (url) => {
      if (!blocked) return;
      if (outcome === 'booked' && url.includes('createAppointment')) { entered.resolve(); await response.promise; }
      if (outcome !== 'booked' && url.includes('getAppointmentReceptionsByPatient')) { entered.resolve(); await response.promise; }
      if (outcome === 'refused' && url.includes('createAppointment')) return reply({ error: { code: 'TEST_REJECTED' } }, 400);
    } });
    const ui = await mountUi(env);
    await env.timer.queue.shift()();
    blocked = true;
    const answer = ui.button('Записать').click();
    await entered.promise;
    if (outcome !== 'refused') {
      ui.root.querySelector('.esh-badge').click();
      ui.button('Остановить поиск').click();
      assert.equal(ui.root.querySelector('.esh-confirms').children.length, 0, 'карточка исчезает сразу при остановке');
    }
    if (outcome === 'restarted') {
      blocked = false;
      await ui.core.start();
      await env.timer.queue.shift()();
      assert.equal(ui.root.querySelector('.esh-confirms').children.length, 1);
    }
    response.resolve();
    await answer;
    const cards = ui.root.querySelector('.esh-confirms');
    const writes = env.calls.filter((call) => call.url.includes('createAppointment'));
    if (outcome === 'cancelled') {
      assert.equal(writes.length, 0);
      assert.equal(cards.children.length, 0);
      assert.equal(ui.root.querySelector('.esh-badge').textContent, '🎯 Настроить охотника');
      assert.ok(![...ui.timers.values()].some((timer) => timer.ms === 7000));
    } else if (outcome === 'restarted') {
      assert.equal(writes.length, 0);
      assert.equal(cards.children.length, 1, 'старый ответ сохраняет карточку нового запуска');
      assert.ok(![...ui.timers.values()].some((timer) => timer.ms === 7000));
    } else if (outcome === 'refused') {
      assert.equal(writes.length, 1);
      assert.match(cards.textContent, /записать не удалось/);
    } else {
      assert.equal(writes.length, 1);
      assert.ok(env.events.some((event) => event.type === 'booked'));
      assert.equal(cards.children.length, 0);
      assert.match(ui.root.querySelector('.esh-badge').textContent, /Записано/);
    }
  });
}

// Экран не гаснет, пока идёт поиск: блокировка берётся при запуске, снимается
// по «Остановить поиск» и по выключателю, возвращается при возврате на вкладку.
test('интерфейс: экран не гаснет, пока идёт поиск', async () => {
  const locks = [];
  const navigator = { wakeLock: { request: async (type) => {
    assert.equal(type, 'screen');
    const lock = { released: false, listeners: {},
      addEventListener(name, fn) { this.listeners[name] = fn; },
      async release() { this.released = true; if (this.listeners.release) this.listeners.release(); } };
    locks.push(lock);
    return lock;
  } } };
  const visibility = { state: 'visible', handler: null };
  const document = {
    get visibilityState() { return visibility.state; },
    addEventListener: (type, fn) => { if (type === 'visibilitychange') visibility.handler = fn; },
  };
  const env = await environment({ mode: 'auto', scenario: 'bookLab' });
  const ui = await mountUi(env, { navigator, document });
  await new Promise(setImmediate);
  assert.equal(locks.length, 1, 'при запуске поиска экран блокируется');
  assert.equal(locks[0].released, false);

  // Браузер сам снимает блокировку, когда вкладку скрыли; при возврате берём заново.
  visibility.state = 'hidden';
  await locks[0].release();
  visibility.state = 'visible';
  visibility.handler();
  await new Promise(setImmediate);
  assert.equal(locks.length, 2, 'после возврата на вкладку блокировка снова взята');

  // Выключатель в панели статуса снимает блокировку и запоминается.
  ui.root.querySelector('.esh-badge').click();
  const toggle = ui.root.querySelectorAll('input').find((node) => node.type === 'checkbox');
  assert.ok(toggle, 'в панели есть выключатель «Не гасить экран»');
  toggle.listeners.change({ target: { checked: false } });
  await new Promise(setImmediate);
  assert.equal(locks[1].released, true, 'выключатель снимает блокировку');
  assert.equal(env.storage.getItem('emiasSlotHunter:keepScreenOn'), '0');
  toggle.listeners.change({ target: { checked: true } });
  await new Promise(setImmediate);
  assert.equal(locks.length, 3);

  ui.button('Остановить поиск').click();
  await new Promise(setImmediate);
  assert.equal(ui.core.status().running, false);
  assert.equal(locks[2].released, true, 'после остановки поиска экран снова может гаснуть');
  assert.equal(locks.length, 3, 'после остановки новую блокировку не берём');
});

// После успешной записи — карточка «поддержите проект» со ссылкой на
// перевод; «Не сейчас» её убирает, а время показа запоминается.
test('интерфейс: после записи предлагает поддержать проект', async () => {
  const env = await environment({ mode: 'auto', scenario: 'bookLab' });
  const ui = await mountUi(env);
  assert.equal(ui.root.querySelectorAll('.esh-thanks').length, 0, 'до записи карточки нет');
  await env.timer.queue.shift()();
  await new Promise(setImmediate);
  assert.ok(env.calls.some((call) => call.url.includes('createAppointment')), 'охотник записал');
  const card = ui.root.querySelector('.esh-thanks');
  assert.ok(card, 'после записи появилась карточка благодарности');
  const link = card.querySelectorAll('a')[0];
  assert.equal(link.href, 'https://c2c.cbrpay.ru/BS1I0079PBLUDVTL90SRPEFL3GOV6RE4');
  assert.equal(link.target, '_blank');
  assert.equal(link.rel, 'noopener noreferrer');
  assert.ok(JSON.parse(env.storage.getItem('emiasSlotHunter:thanks')).shownAt, 'время показа запомнено');
  assert.match(card.querySelector('.esh-thanks-title').textContent, /^🎉 Охотник записал вас на \d+ [а-я]+, \d{1,2}:\d\d$/);
  assert.equal(card.querySelectorAll('p')[1].textContent, 'Рада, что охотник помог 💚 Поддержите проект любой суммой, например, 500 ₽, чтобы он и дальше помогал записываться к врачу быстро и в удобное время.');
  assert.equal(link.textContent, '💚 Поддержать');
  assert.equal(card.querySelector('.esh-sign').textContent, 'Полина, автор проекта');
  const later = card.querySelectorAll('button').find((b) => b.textContent === 'Не сейчас');
  later.click();
  assert.equal(ui.root.querySelectorAll('.esh-thanks').length, 0, '«Не сейчас» убирает карточку');
});

// «Поддержать»: ссылка открывается в новой вкладке, а в карточке вместо
// просьбы остаётся «Спасибо и здоровья вам!», и 3 месяца карточки не будет.
test('интерфейс: после «Поддержать» карточка благодарит', async () => {
  const env = await environment({ mode: 'auto', scenario: 'bookLab' });
  const ui = await mountUi(env);
  await env.timer.queue.shift()();
  await new Promise(setImmediate);
  const card = ui.root.querySelector('.esh-thanks');
  card.querySelectorAll('a')[0].click();
  const after = ui.root.querySelectorAll('.esh-thanks');
  assert.equal(after.length, 1);
  assert.equal(after[0].textContent, 'Спасибо и здоровья вам! 💚');
  assert.equal(after[0].querySelectorAll('a').length, 0, 'ссылки и кнопок больше нет');
  assert.ok(JSON.parse(env.storage.getItem('emiasSlotHunter:thanks')).donatedAt, 'нажатие запомнено');
});

// ЕМИАС впускает без перезагрузки страницы: значок «Войдите в ЕМИАС» должен
// сам заметить вход (по хранилищу сайта, без запросов) и продолжить поиск.
test('интерфейс: после входа на сайте значок «Войдите в ЕМИАС» меняется сам', async () => {
  const env = await environment({ mode: 'auto', scenario: 'bookLab' });
  const realAuth = env.storage.getItem('persist:sessionAuth');
  env.storage.setItem('persist:sessionAuth', JSON.stringify({ accessToken: 'null', refreshToken: 'null', idToken: 'null', ctime: 'null' }));
  const ui = await mountUi(env, { expectRunning: false });
  const badge = () => ui.root.querySelector('.esh-badge').textContent;
  assert.match(badge(), /Войдите в ЕМИАС/);
  const watcher = () => [...ui.timers.values()].find((t) => t.ms === 3000);
  assert.ok(watcher(), 'пока нет входа, раз в 3 секунды смотрим в хранилище');

  const callsBefore = env.calls.length;
  watcher().fn();
  await new Promise(setImmediate);
  assert.match(badge(), /Войдите в ЕМИАС/, 'вход не появился — значок прежний');
  assert.equal(env.calls.length, callsBefore, 'пока хранилище не менялось, в ЕМИАС не ходим');

  env.storage.setItem('persist:sessionAuth', realAuth);
  watcher().fn();
  for (let i = 0; i < 5; i++) await new Promise(setImmediate);
  assert.doesNotMatch(badge(), /Войдите в ЕМИАС/, 'после входа значок сменился сам');
  assert.equal(ui.core.status().running, true, 'поиск из настроек продолжился');
  assert.ok(!watcher(), 'после входа больше не смотрим');
});

// Сразу после входа сайт кладёт токен, а полис — чуть позже: не мигаем
// «Не нашёл полис», показываем «Проверяю вход…» и ждём полис молча.
test('интерфейс: после входа не мигает «Не нашёл полис», пока сайт догружает полис', async () => {
  const env = await environment({ mode: 'auto', scenario: 'bookLab' });
  const realAuth = env.storage.getItem('persist:sessionAuth');
  const realPersist = env.storage.getItem('persist:persist');
  env.storage.setItem('persist:sessionAuth', JSON.stringify({ accessToken: 'null', refreshToken: 'null', idToken: 'null', ctime: 'null' }));
  env.storage.setItem('persist:persist', JSON.stringify({}));
  const ui = await mountUi(env, { expectRunning: false });
  const badge = () => ui.root.querySelector('.esh-badge').textContent;
  const watcher = () => [...ui.timers.values()].find((t) => t.ms === 3000);
  const flush = async () => { for (let i = 0; i < 5; i++) await new Promise(setImmediate); };

  env.storage.setItem('persist:sessionAuth', realAuth); // вошли, полиса ещё нет
  watcher().fn();
  await flush();
  assert.doesNotMatch(badge(), /полис/, 'не пугаем «Не нашёл полис» в первые секунды после входа');
  assert.match(badge(), /Проверяю вход/);

  env.storage.setItem('persist:persist', realPersist); // сайт догрузил полис
  watcher().fn();
  await flush();
  assert.equal(ui.core.status().running, true, 'поиск продолжился');
  assert.doesNotMatch(badge(), /Проверяю вход|Войдите/);
});

// Живая проверка 1.12: ЕМИАС остановил цель (у неё — анкета о симптомах), а
// значок показывал «✅ Готово, все цели выполнены», и причину нигде не
// прочитать. Теперь — отдельный красный значок, итог в настройках и журнал,
// который переживает перезагрузку.
test('интерфейс: цель остановлена — «⛔ Поиск остановлен», причина в итоге и в журнале', async () => {
  const env = await environment({
    mode: 'auto', scenario: 'bookLab',
    intercept: async (url) => (url.includes('createAppointment') ? reply({ errorCode: 'SA_REFERRAL_EXPIRED' }, 400) : null),
  });
  const ui = await mountUi(env);
  await env.timer.queue.shift()();
  await new Promise(setImmediate);
  const badge = ui.root.querySelector('.esh-badge').textContent;
  assert.match(badge, /⛔ Поиск остановлен/);
  assert.doesNotMatch(badge, /Готово/);
  const cfg = JSON.parse(env.storage.getItem('emiasSlotHunter:config'));
  assert.equal(cfg.enabled, false);
  assert.equal(cfg.finished.items[0].state, 'stopped');
  assert.match(cfg.finished.items[0].note, /Направление истекло/);
  const log = JSON.parse(env.storage.getItem('emiasSlotHunter:log'));
  assert.ok(log.some((e) => /Направление истекло/.test(e.msg)), 'причина есть в сохранённом журнале');

  // После перезагрузки страницы значок по-прежнему красный, а не «Настроить».
  const again = await mountUi(env, { expectRunning: false });
  assert.match(again.root.querySelector('.esh-badge').textContent, /⛔ Поиск остановлен/);
});
