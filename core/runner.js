// core/runner.js — цикл проверок целей: обязательный холостой прогон перед
// стартом, обнаружение сна компьютера, «протухание» проверок и режим
// подтверждения. Время приходит только через now()/timer — прямой
// Date.now()/setTimeout здесь не используются, чтобы тесты были быстрыми и
// детерминированными.
(function (root) {
  'use strict';

  function hash(obj) {
    const s = JSON.stringify(obj);
    let h = 0;
    for (let i = 0; i < s.length; i++) { h = (h * 31 + s.charCodeAt(i)) | 0; }
    return 'dr' + Math.abs(h);
  }

  // Ключ кандидата — чтобы после «не смог проверить» не повторять попытку
  // ровно на том же слоте прямо на следующем тике (риск задвоить запись).
  function candidateKey(cand) {
    return cand.resourceId + ':' + cand.complexResourceId + ':' + cand.slot.startTime;
  }

  // Срок жизни метки «не тот же слот» после verifyFailed. Если слот всё это
  // время остаётся единственным кандидатом, цель не должна зависать на нём
  // бессрочно — по истечении срока попытка на том же слоте снова разрешена.
  const VERIFY_FAILED_TTL_MS = 10 * 60 * 1000;

  // Поля, которые finish() может изменить сам при keepImproving после
  // успешной мутации (перенос на более удобное время). Их исключаем из
  // отпечатка гейта холостого прогона — иначе успешный перенос будет каждый
  // раз ложно требовать новый холостой прогон, хотя человек ничего не менял.
  function gateFingerprint(list) {
    return hash(list.map((t) => {
      const { current, source, scenario, ...rest } = t;
      return rest;
    }));
  }

  function createRunner({ targets, api, session, timer, now, emit, config, filters, currentPerson }) {
    // Цель помнит, для кого она настроена (personKey; null — для вошедшего
    // человека). Если охотник сейчас переключён на другого, по такой цели не
    // ищем и тем более не записываем: запись ушла бы на чужой полис.
    const personOk = (t) => (t.personKey || null) === (currentPerson ? currentPerson() : null);
    const NO_SLOTS = 'окошек на нужное время и место пока нет';
    const PERSON_MISMATCH = 'Поиск настроен для другого человека из аккаунта. Откройте «Настроить охотника» и выберите, для кого искать';
    // running снова станет true при перезапуске, но старые запросы всё ещё
    // могут ждать ответа. Номер запуска не даёт им продолжить новую охоту.
    let runId = 0;
    const state = {
      running: false,
      list: [],
      byId: {},
      confirmed: null,
      lastReport: null,
      lastTickAt: 0,
      // Время последней НАСТОЯЩЕЙ проверки — ставится только в tick().
      // lastTickAt при start() тоже взводится (точка отсчёта для обнаружения
      // сна), поэтому для показа «проверено в …» он не годится.
      lastCheckAt: 0,
      lastOkAt: 0,
      staleNotified: false,
      pending: {},
      verifyFailedKey: {},
      leadershipHandlers: [],
      // Счётчик изменений записей человека, которые сделал или заметил сам
      // поиск: записал, перенёс, перевёл цель в перенос уже существующей
      // записи. Нужен «изменить условия на ходу»: если, пока человек правил
      // условия, поиск что-то записал, новые условия собраны по устаревшим
      // данным и молча их применять нельзя.
      changeSeq: 0,
      lastPreview: null,
      // Итог последней проверки по каждой цели («окошек пока нет» и т. п.):
      // его показывает панель, а в журнал он пишется, только когда меняется.
      lastResult: {},
    };

    const log = (msg) => emit('log', { at: now(), msg });
    // Нижняя граница интервала — 30 секунд, чтобы не нагружать ЕМИАС, даже
    // если когда-нибудь захочется настроить более «быстрый» slowMs.
    const interval = () => Math.max(config.minIntervalMs, config.slowMs);

    function setTargets(list) {
      state.list = list.map((t) => ({ ...t }));
      state.byId = {};
      state.pending = {};
      state.verifyFailedKey = {};
      state.lastResult = {};
      for (const t of state.list) state.byId[t.id] = { state: 'idle', note: '' };
      // Смена целей обнуляет подтверждение холостого прогона — иначе можно
      // было бы подтвердить одни цели, а незаметно подставить другие.
      // lastReport тоже устаревает — иначе confirmDryRun() смог бы принять
      // id старого отчёта, снятого по прежнему списку целей.
      state.confirmed = null;
      state.lastReport = null;
    }

    async function appointments() {
      const r = await api.post('v10/saOrchestrator/getAppointmentReceptionsByPatient', {});
      return (r.json && r.json.payload && r.json.payload.appointment) || [];
    }

    // Запись, которая уже есть по направлению цели новой записи (bookLab,
    // bookDoctor, bookLdp). Кровь узнаём по МО и виду анализа (у таких
    // назначений нет номера направления), врача и исследование — по номеру
    // направления в самой записи.
    function existingAppointment(t, appts) {
      const s = t.source || {};
      if (t.scenario === 'bookLab') {
        return appts.find((a) => a.toBM && Number(a.toBM.id) === Number(s.samplingTypeId) && String(a.lpuId) === String(s.moId)) || null;
      }
      // Без направления: запись к врачу той же специальности. Повторно к
      // такому врачу ЕМИАС не записывает, поэтому её можно только переносить.
      if (t.scenario === 'bookSpeciality') {
        // Код группы (s.codes) и личные коды врачей, которых охотник уже видел
        // в поиске (s.doctorSpecialityIds): в записи стоит личный код врача.
        const codes = [...(s.codes || []), ...(s.doctorSpecialityIds || [])].map(String);
        return appts.find((a) => a.toDoctor && a.toDoctor.specialityId != null && codes.includes(String(a.toDoctor.specialityId))) || null;
      }
      if (t.scenario === 'bookDoctor' || t.scenario === 'bookLdp') {
        if (s.referralId == null) return null;
        const kind = t.scenario === 'bookDoctor' ? 'toDoctor' : 'toLdp';
        return appts.find((a) => a[kind] && a.referral && String(a.referral.referralId) === String(s.referralId)) || null;
      }
      return null;
    }

    // Перед поиском сверяем цель новой записи со списком записей: если по
    // направлению запись уже есть (была при старте, охотник поймал её, но
    // ответ потерялся, или человек записался сам), цель становится переносом
    // этой записи и дальше ищет слот раньше неё. Без этого охотник продолжал
    // искать новую запись по уже занятому направлению и получал от ЕМИАС
    // ошибку на каждой проверке. Возвращает true, если цель изменилась.
    // byId и quiet нужны пробной проверке новых условий во время поиска
    // (preview): она работает на своей копии целей и ничего не сообщает
    // наружу, иначе обвязка сохранила бы изменения не той цели.
    function adoptExisting(t, appts, byId = state.byId, quiet = false) {
      const a = existingAppointment(t, appts);
      if (!a || !a.startTime) return false;
      const when = a.startTime.slice(0, 16).replace('T', ' ');
      const already = t.scenario === 'bookSpeciality' ? 'к этому врачу уже есть запись' : 'по направлению уже есть запись';
      if (t.keepImproving === false) {
        const message = `${already} на ${when}`;
        byId[t.id] = { state: 'done', note: message };
        if (!quiet) emit('targetDone', { targetId: t.id, title: t.title, message });
        return true;
      }
      t.current = a.startTime + '+03:00';
      if (t.scenario === 'bookDoctor' || t.scenario === 'bookSpeciality') {
        t.source = {
          ...t.source, appointmentId: a.id, lpuId: a.lpuId || t.source.lpuId,
          specialityName: (a.toDoctor && a.toDoctor.specialityName) || t.title,
        };
        t.scenario = 'shiftDoctor';
      } else if (t.scenario === 'bookLdp') {
        t.source = { ...t.source, appointmentId: a.id, lpuId: a.lpuId || t.source.lpuId };
        t.scenario = 'shiftLdp';
      } else {
        t.source = { ...t.source, appointmentId: a.id, moId: a.lpuId || t.source.moId };
        t.scenario = 'shiftLab';
      }
      if (quiet) return true;
      state.changeSeq++;
      log(`${t.title}: ${already} на ${when}, ищу время раньше и перенесу`);
      // Обвязка сохраняет цели отдельно (см. C1 в finish()), поэтому новые
      // current/source/scenario отдаём событием, как и после своей записи.
      emit('targetUpdated', { targetId: t.id, title: t.title, current: t.current, source: t.source, scenario: t.scenario });
      return true;
    }

    function buildWarnings(t, best, r, appts) {
      const w = [];
      // Страховка на случай рассинхронизации: targets.search() уже отбрасывает
      // кабинеты мимо фильтра адреса, так что сюда лучший кандидат с чужим
      // адресом дойти не должен. Фильтр умеет несколько ключей («+знамя
      // -шишкин», см. filters.addressMatches); если filters не передан
      // (старые тесты собирают раннер без него) — fallback на одиночный
      // includes(), как до появления мульти-фильтра.
      const addrOk = filters && filters.addressMatches
        ? (addr, s) => filters.addressMatches(addr, s)
        : (addr, s) => addr.toLowerCase().includes(String(s).toLowerCase());
      if (best && t.addressContains && !addrOk(best.address, t.addressContains)) {
        w.push(`Адрес «${best.address}» не подошёл под фильтр «${t.addressContains}»`);
      }
      if (best && t.current && !t.anyTime && !t.near && new Date(best.slot.startTime) > new Date(t.current)) {
        w.push('Найденное окошко позже текущей записи');
      }
      if (!best && r.rejected.length) {
        const why = {};
        for (const x of r.rejected) why[x.reason] = (why[x.reason] || 0) + 1;
        w.push('Окошки есть, но не подошли: ' + Object.entries(why).map(([k, v]) => `${k} (${v})`).join(', '));
      }
      if (best) {
        const sameDay = appts.filter((a) => a.startTime.slice(0, 10) === best.slot.startTime.slice(0, 10));
        if (sameDay.length) w.push(`В этот день уже есть записи: ${sameDay.length}`);
      }
      return w;
    }

    // Отчёт холостого прогона по списку целей list. byId и quiet — как у
    // adoptExisting: обычный прогон работает с целями раннера, пробный
    // (preview) — с копией.
    async function buildReport(list, byId, quiet) {
      const appts = await appointments();
      const items = [];
      for (const t of list) {
        if (!personOk(t)) {
          items.push({ targetId: t.id, title: t.title, would: null, waiting: true, warnings: [PERSON_MISMATCH], notes: [] });
          continue;
        }
        adoptExisting(t, appts, byId, quiet);
        if (byId[t.id].state === 'done') {
          items.push({ targetId: t.id, title: t.title, would: null, waiting: false, warnings: [], notes: [byId[t.id].note] });
          continue;
        }
        let r;
        try {
          r = await targets.search(t, { now: now(), appointments: appts, verifyAddresses: true });
        } catch (e) {
          // Холостой прогон не должен падать целиком из-за одной сбойной
          // цели — иначе человек не увидит отчёт по остальным целям и не
          // сможет ничего подтвердить. Сбой показываем как предупреждение.
          items.push({
            targetId: t.id, title: t.title, would: null, waiting: true,
            warnings: ['Проверка не выполнена: ' + (e && e.message)], notes: [],
          });
          continue;
        }
        // Запись без направления: личные коды врачей становятся известны только
        // после поиска (см. targets.js), поэтому уже существующую запись к
        // такому врачу ищем ещё раз сейчас, а не только перед поиском.
        if (t.scenario === 'bookSpeciality' && adoptExisting(t, appts, byId, quiet)) {
          if (byId[t.id].state === 'done') {
            items.push({ targetId: t.id, title: t.title, would: null, waiting: false, warnings: [], notes: [byId[t.id].note] });
            continue;
          }
          try { r = await targets.search(t, { now: now(), appointments: appts, verifyAddresses: true }); } catch (e) {
            items.push({ targetId: t.id, title: t.title, would: null, waiting: true, warnings: ['Проверка не выполнена: ' + (e && e.message)], notes: [] });
            continue;
          }
        }
        const best = r.candidates[0] || null;
        if (best && targets.precheck) {
          let pc = null;
          try { pc = await targets.precheck(t, best); } catch (e) { pc = null; }
          if (pc && pc.blocked) {
            items.push({ targetId: t.id, title: t.title, would: null, waiting: false, blocked: true, warnings: [pc.message], notes: r.notes });
            continue;
          }
        }
        items.push({
          targetId: t.id, title: t.title,
          would: best ? { ...best.slot, address: best.address } : null,
          waiting: !best,
          paused: !best && !!r.paused,
          warnings: [...(r.addressWarnings || []), ...buildWarnings(t, best, r, appts)],
          notes: [...(r.notes || []), ...(r.info || [])],
        });
      }
      return { id: hash({ list, at: now() }), items, targetsHash: gateFingerprint(list) };
    }

    async function dryRun() {
      const report = await buildReport(state.list, state.byId, false);
      state.lastReport = report;
      return report;
    }

    // Изменить условия на ходу, шаг 1: холостой прогон по новым целям, пока
    // поиск идёт по старым. Цели раннера, подтверждение и состояние не
    // трогаем, событий не шлём: идущий поиск продолжается как шёл.
    async function preview(list) {
      const seq = state.changeSeq;
      const copy = list.map((t) => ({ ...t }));
      const byId = {};
      for (const t of copy) byId[t.id] = { state: 'idle', note: '' };
      const report = await buildReport(copy, byId, true);
      // Отпечаток считаем по тем целям, что пришли, а не по копии: прогон мог
      // перевести копию в перенос, а применяться будут исходные цели.
      const out = { ...report, targetsHash: gateFingerprint(list), preview: true };
      state.lastPreview = { report: out, list: list.map((t) => ({ ...t })), seq };
      return out;
    }

    // Изменить условия на ходу, шаг 2: подменить цели без остановки. Только
    // по отчёту последнего preview() и только если за это время поиск
    // ничего не записал и не перенёс: иначе условия собраны по старым
    // данным. Идущая проверка по старым целям прерывается (номер запуска
    // меняется), следующая проверка уже по новым, через обычный интервал.
    function replaceTargets(reportId) {
      const p = state.lastPreview;
      if (!p || p.report.id !== reportId) throw new Error('проверка новых условий устарела, проверьте их ещё раз');
      if (!state.running) {
        const e = new Error('поиск уже не идёт, запустите его заново');
        e.code = 'notRunning';
        throw e;
      }
      if (p.seq !== state.changeSeq) {
        const e = new Error('пока вы меняли условия, охотник записал или перенёс запись. Проверьте условия заново');
        e.code = 'changed';
        throw e;
      }
      state.lastPreview = null;
      runId++;
      timer.cancel();
      state.list = p.list.map((t) => ({ ...t }));
      state.byId = {};
      state.pending = {};
      state.verifyFailedKey = {};
      state.lastResult = {};
      for (const t of state.list) state.byId[t.id] = { state: 'idle', note: '' };
      state.confirmed = gateFingerprint(state.list);
      state.lastReport = null;
      log('Условия поиска изменены, поиск продолжается');
      schedule();
      return { ok: true, targetsHash: state.confirmed };
    }

    function confirmDryRun(id) {
      if (!state.lastReport || state.lastReport.id !== id) throw new Error('отчёт устарел, повторите холостой прогон');
      // Подтверждение фиксируется по отпечатку целей на момент этого отчёта
      // (см. gateFingerprint) — снимок, который переживает последующие
      // мутации current/source/scenario из keepImproving.
      state.confirmed = state.lastReport.targetsHash;
    }

    async function start() {
      if (state.confirmed !== gateFingerprint(state.list)) throw new Error('сначала холостой прогон и подтверждение');
      runId++;
      state.pending = {};
      state.running = true;
      state.lastTickAt = now();
      state.lastCheckAt = 0; // в этом запуске проверок ещё не было
      // Точка отсчёта для обнаружения «протухания»: считаем именно от
      // старта, а не только от последней УДАЧНОЙ проверки — иначе если ни
      // одной успешной проверки так и не случится, stale не придёт никогда.
      state.lastOkAt = now();
      state.staleNotified = false;
      schedule();
    }

    function stop() {
      runId++;
      state.running = false;
      state.pending = {};
      timer.cancel();
    }

    function canContinue(id) {
      if (!state.running || id !== runId) return false;
      if (state.confirmed !== gateFingerprint(state.list)) {
        stop();
        emit('needDryRun', { message: 'цели изменились, нужен новый холостой прогон' });
        return false;
      }
      return true;
    }

    function schedule() {
      if (!state.running) return;
      const base = interval();
      // Небольшой джиттер (±20%), чтобы не долбить ЕМИАС строго по таймеру.
      // minIntervalMs — жёсткий пол ПОСЛЕ джиттера: даже нижняя граница
      // джиттера не должна увести фактическую задержку ниже 30 секунд.
      const jittered = Math.round(base * (0.8 + Math.random() * 0.4));
      const id = runId;
      timer.schedule(Math.max(config.minIntervalMs, jittered), () => {
        if (canContinue(id)) return tick();
      });
    }

    // Три исхода targets.act(): успех (ok && verified) — цель выполнена;
    // «не смогли проверить» (ok && !verified, включая явный verifyFailed) —
    // мутация могла пройти, но подтвердить не удалось: цель НЕ помечаем
    // выполненной и на этом же слоте не повторяемся прямо на следующем
    // тике; отказ (!ok) — смотрим action.
    async function finish(t, cand, id) {
      const cancelled = { ok: false, verified: false, cancelled: true, message: 'поиск остановлен или изменён' };
      if (!canContinue(id)) return cancelled;
      if (!personOk(t)) return { ok: false, verified: false, message: PERSON_MISMATCH, action: null };
      const appts = await appointments();
      if (!canContinue(id)) return cancelled;
      // Уже отправленную запись нельзя отменить остановкой таймера:
      // её результат всё равно проверяем и сообщаем человеку.
      const res = await targets.act(t, cand, { now: now(), appointments: appts, canContinue: () => canContinue(id) });
      if (res.cancelled) return cancelled;

      // Запись могла измениться (в том числе «записано, но не проверено»).
      if (res.ok) state.changeSeq++;

      if (res.ok && res.verified) {
        // Время записи до переноса: обвязка показывает, на сколько стало
        // раньше. Берём до мутации keepImproving ниже; у новой записи его нет.
        const previous = String(t.scenario || '').startsWith('shift') ? (t.current || null) : null;
        state.byId[t.id] = { state: t.keepImproving ? 'improving' : 'done', note: res.message };
        delete state.verifyFailedKey[t.id];
        if (t.keepImproving && res.newAppointment) {
          t.current = res.newAppointment.startTime + '+03:00';
          const wasBookDoctor = t.scenario === 'bookDoctor' || t.scenario === 'bookSpeciality';
          t.source = { ...t.source, appointmentId: res.newAppointment.id, moId: res.newAppointment.lpuId || t.source.moId };
          if (wasBookDoctor) {
            // Как и bookLab → shiftLab: после первой успешной записи по направлению
            // цель становится переносом уже СВОЕЙ записи. lpuId и specialityName
            // берём из только что созданной записи (appointmentId уже выставлен
            // строкой выше) — они нужны переносу для описания цели.
            t.source = {
              ...t.source, lpuId: res.newAppointment.lpuId || t.source.lpuId,
              specialityName: (res.newAppointment.toDoctor && res.newAppointment.toDoctor.specialityName) || t.title,
            };
            t.scenario = 'shiftDoctor';
          } else if (t.scenario === 'bookLab') {
            t.scenario = 'shiftLab';
          } else if (t.scenario === 'bookLdp') {
            // referralId и ldpTypeId остаются в source — они нужны переносу.
            t.source = { ...t.source, lpuId: res.newAppointment.lpuId || t.source.lpuId };
            t.scenario = 'shiftLdp';
          }
        }
        // C1: current/source/scenario идут в событие как есть ПОСЛЕ возможной мутации
        // выше — раннер меняет их только у себя в памяти (state.list), а обвязка
        // (userscript) хранит цели отдельно в localStorage (cfg.targets). Без этих
        // полей в payload обвязка не может обновить сохранённую цель и после
        // перезагрузки/захвата другой вкладкой стартует по УСТАРЕВШИМ current/source —
        // gateFingerprint намеренно не замечает эту рассинхронизацию (см. выше), так что
        // дыру не поймать ни один гейт, только сама доставка актуальных полей.
        emit('booked', {
          targetId: t.id, title: t.title, slot: cand.slot, address: cand.address, message: res.message,
          current: t.current, source: t.source, scenario: t.scenario, previous,
        });
        return res;
      }

      if (res.ok && !res.verified) {
        // Не смогли подтвердить результат (verifyFailed или явное «готово,
        // но в списке не вижу») — не трогаем состояние цели и запоминаем
        // слот на VERIFY_FAILED_TTL_MS, чтобы не попытаться записаться на
        // него же ещё раз почти сразу; после истечения срока (или если
        // появится другой кандидат) попытка на этом слоте снова разрешена.
        state.verifyFailedKey[t.id] = { key: candidateKey(cand), expiresAt: now() + VERIFY_FAILED_TTL_MS };
        emit('found', { targetId: t.id, warning: res.message, slot: cand.slot, address: cand.address });
        return res;
      }

      // !res.ok — смотрим на action.
      if (res.action === 'stopTarget') {
        state.byId[t.id] = { state: 'stopped', note: res.message };
        emit('targetDone', { targetId: t.id, title: t.title, message: res.message });
      } else if (res.action === 'relogin') {
        emit('sessionLost', { message: res.message });
        return res;
      }
      // 'wait' | 'switchToShift' | 'retry' | null — обычный повтор на
      // следующем тике, состояние цели не меняем.
      emit('found', { targetId: t.id, warning: res.message, slot: cand.slot, address: cand.address });
      return res;
    }

    // Ответ пользователя на needConfirm (режим mode: 'confirm'). Раннер
    // может быть уже остановлен между needConfirm и ответом человека (или
    // намеренно, или из-за stop()) — в этом случае ничего в ЕМИАС не шлём,
    // старые заявки снимаются при stop(), чтобы не пережить перезапуск.
    async function answer(targetId, decision) {
      if (!state.running) return { ok: false, message: 'раннер остановлен, ответ не отправлен' };
      const p = state.pending[targetId];
      delete state.pending[targetId];
      if (!p) return { ok: false, message: 'решение уже не актуально' };
      if (decision !== 'book') {
        log(`${p.target.title}: вы пропустили это окошко`);
        return { ok: false };
      }
      return finish(p.target, p.candidate, runId);
    }

    async function tick() {
      const id = runId;
      if (!canContinue(id)) return;

      // Обнаружение сна компьютера/вкладки: если между тиками прошло сильно
      // больше, чем должно быть по расписанию, — это не «мы решили не
      // проверять», а комп/браузер были неактивны.
      const gap = now() - state.lastTickAt;
      if (state.lastTickAt && gap > interval() * config.sleepFactor) {
        emit('slept', { from: state.lastTickAt, to: now(), missed: Math.round(gap / interval()) });
      }
      state.lastTickAt = now();
      state.lastCheckAt = now();

      try {
        if (session.needsRefresh(config.refreshAt)) await session.refresh();
        if (!canContinue(id)) return;
        if (now() >= api.backoffUntil()) {
          const appts = await appointments();
          if (!canContinue(id)) return;
          // I4: потеря сессии не должна засчитываться как успешная проверка —
          // оба break targetsLoop ниже взводят этот флаг, и lastOkAt/
          // staleNotified обновляются только если сессия жива.
          let relogin = false;
          targetsLoop:
          for (const t of state.list) {
            if (!canContinue(id)) return;
            // C2: backoffUntil проверяли только один раз в начале tick() (выше) — но
            // targets.search() сам может нарваться на 429 ПОСЕРЕДИНЕ этого перебора
            // (например, у первой цели), и тогда без этой проверки раннер всё равно
            // продолжил бы дёргать ЕМИАС по остальным целям в том же тике.
            if (now() < api.backoffUntil()) break targetsLoop;
            const st = state.byId[t.id];
            // 'improving' — цель уже выполнена один раз, но keepImproving
            // просит продолжать искать более удобный слот, поэтому такую
            // цель не пропускаем, в отличие от 'done' и 'stopped'.
            if (st.state === 'done' || st.state === 'stopped') continue;
            if (state.pending[t.id]) continue; // ждём решения пользователя
            if (!personOk(t)) { state.byId[t.id] = { ...st, note: PERSON_MISMATCH }; continue; }

            // Запись по направлению могла появиться во время работы (в том
            // числе руками на сайте) — тогда переходим в перенос, а не ищем
            // новую запись по занятому направлению.
            if (adoptExisting(t, appts) && state.byId[t.id].state === 'done') continue;

            // Текущая запись уже скоро (или прошла) — переносить её некуда:
            // слоты раньше неё отсеет minLeadMs, а ЕМИАС на перенос начавшейся
            // записи отвечает ошибкой. Завершаем цель, а не долбим сайт.
            if (t.current && Date.parse(t.current) - now() < (t.minLeadMs || 0)) {
              const message = `запись на ${String(t.current).slice(0, 16).replace('T', ' ')} уже скоро или прошла, больше не переношу`;
              state.byId[t.id] = { state: 'done', note: message };
              emit('targetDone', { targetId: t.id, title: t.title, message });
              continue;
            }

            if (!canContinue(id)) return;
            const r = await targets.search(t, { now: now(), appointments: appts });
            if (!canContinue(id)) return;
            // Запись к такому врачу уже есть (узнали по личному коду врача из
            // этого поиска): не записываем повторно. Цель либо завершилась,
            // либо стала переносом этой записи и продолжит со следующего цикла.
            if (t.scenario === 'bookSpeciality' && adoptExisting(t, appts)) continue;

            if (r.action === 'stopTarget') {
              const message = (r.notes && r.notes.join('; ')) || 'цель остановлена';
              state.byId[t.id] = { state: 'stopped', note: message };
              // Та же реакция, что и на stopTarget из act() (см. finish()) —
              // кто следит только за событиями, должен узнать об остановке,
              // а не только по опросу status().
              emit('found', { targetId: t.id, warning: message, slot: null, address: null });
              emit('targetDone', { targetId: t.id, title: t.title, message });
              continue;
            }
            if (r.action === 'relogin') {
              relogin = true;
              emit('sessionLost', { message: (r.notes && r.notes.join('; ')) || 'потеряна сессия' });
              break targetsLoop; // сессия недействительна для всех целей сразу
            }

            if (!r.candidates.length) {
              const msg = (r.notes && r.notes.length) ? r.notes.join('; ') : NO_SLOTS;
              // Строка на каждую проверку: по ней видно, что поиск жив.
              // Пояснения про отсеянные кабинеты (r.info) сюда не идут.
              log(`${t.title}: ${msg}`);
              state.lastResult[t.id] = msg;
              continue;
            }
            delete state.lastResult[t.id];

            const cand = r.candidates[0];
            const key = candidateKey(cand);
            const vf = state.verifyFailedKey[t.id];
            if (vf) {
              if (now() < vf.expiresAt && vf.key === key) {
                log(`${t.title}: не смог проверить эту запись, в следующий раз попробую другое окошко`);
                continue;
              }
              // Либо срок истёк, либо появился другой кандидат — метка не актуальна.
              delete state.verifyFailedKey[t.id];
            }

            if (t.mode === 'confirm') {
              const expiresAt = now() + 60000;
              state.pending[t.id] = { target: t, candidate: cand, expiresAt };
              emit('needConfirm', { targetId: t.id, title: t.title, slot: cand.slot, address: cand.address, expiresAt });
              continue;
            }

            const res = await finish(t, cand, id);
            if (!canContinue(id)) return;
            if (res.action === 'relogin') { relogin = true; break targetsLoop; }
          }
          if (!canContinue(id)) return;
          if (!relogin) {
            state.lastOkAt = now();
            state.staleNotified = false;
          }
        }
      } catch (e) {
        if (!canContinue(id)) return;
        if (e && e.name === 'SessionError') emit('sessionLost', { message: e.message });
        else log('сбой проверки: ' + (e && e.message));
      }

      // Протухание: считаем от старта/последней удавшейся проверки. Как
      // только разрыв достиг трёх интервалов — сообщаем один раз и молчим
      // до следующей удачной проверки (staleNotified сбрасывается выше).
      if (now() - state.lastOkAt >= interval() * config.staleFactor && !state.staleNotified) {
        state.staleNotified = true;
        emit('stale', { since: state.lastOkAt });
      }

      for (const [id, p] of Object.entries(state.pending)) {
        if (now() > p.expiresAt) { delete state.pending[id]; log('ответа не было, окошко пропущено'); }
      }

      schedule();
    }

    function status() {
      return {
        running: state.running,
        confirmed: state.confirmed === gateFingerprint(state.list),
        lastTickAt: state.lastTickAt,
        lastCheckAt: state.lastCheckAt,
        lastOkAt: state.lastOkAt,
        sessionRefreshedAt: session.refreshedAt,
        targets: state.list.map((t) => ({ id: t.id, title: t.title, current: t.current || null, ...state.byId[t.id], lastResult: state.lastResult[t.id] || null })),
        pending: Object.keys(state.pending),
      };
    }

    // Единая вкладка: у самого core/runner.js в зависимостях фабрики нет
    // ничего для межвкладочной координации (BroadcastChannel/локальная
    // блокировка и т.п. — их нет в списке Consumes этой задачи), поэтому
    // фактический выбор «лидера» среди вкладок браузера — забота обвязки
    // вне core/. Здесь — точка расширения: с точки зрения одного экземпляра
    // раннера он всегда лидер.
    function onLeadership(fn) {
      state.leadershipHandlers.push(fn);
      fn(true);
      return () => { state.leadershipHandlers = state.leadershipHandlers.filter((f) => f !== fn); };
    }

    return { setTargets, dryRun, preview, replaceTargets, confirmDryRun, start, stop, tick, answer, status, onLeadership };
  }

  const api = { createRunner };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else { root.EmiasCore = root.EmiasCore || {}; Object.assign(root.EmiasCore, api); }
})(typeof globalThis !== 'undefined' ? globalThis : this);
