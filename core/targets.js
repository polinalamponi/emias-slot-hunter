// core/targets.js — новая запись по направлению: на анализ крови (bookLab), к врачу
// (bookDoctor), на исследование (bookLdp) — и перенос существующих записей
// (shiftLab, shiftLdp, shiftDoctor), а также запись к врачу без направления,
// по специальности (bookSpeciality).
(function (root) {
  'use strict';

  function createTargets({ api, filters, util }) {
    const { toMs, campus } = util;

    // Поддерживаются только эти сценарии. Всё остальное (например,
    // bookReferral — направление непонятного вида) в v0.1 не
    // реализовано: явный белый список не даёт случайно уйти в сетевой
    // запрос с недостающими полями (например, appointmentId === undefined).
    const SUPPORTED_SCENARIOS = new Set(['bookLab', 'shiftLab', 'shiftLdp', 'shiftDoctor', 'bookDoctor', 'bookLdp', 'bookSpeciality']);
    const UNSUPPORTED_MESSAGE = 'Этот вид записи пока не поддерживается';
    const NEED_PURPOSE_MESSAGE = 'Для этого направления нужно выбрать цель визита';
    const NEED_SPEC_PURPOSE_MESSAGE = 'Для записи к этому врачу нужно выбрать цель визита';
    // ЕМИАС для некоторых целей визита (например, «плохое самочувствие» у
    // терапевта) сначала просит анкету о симптомах. Это медицинские ответы,
    // охотник их не заполняет. Перенос записи анкету не просит, поэтому
    // быстрый путь: записаться на сайте один раз, а потом переносить раньше.
    const PURPOSE_BLOCK_MESSAGE = 'ЕМИАС просит перед записью заполнить анкету о симптомах, сам охотник её не заполняет. '
      + 'Запишитесь на сайте на любое свободное время, а потом выберите эту запись в охотнике: перенос анкету не просит, и охотник поищет время раньше.';

    // Рекурсивно собираем доступные ресурсы (кабинеты/врачей) из ответа ЕМИАС.
    // Ветки notAvailable* пропускаем — это места, где приёма нет; собственные
    // флаги узла (notAvailable: true / available: false) проверяем отдельно,
    // т.к. ЕМИАС иногда помечает недоступность прямо на самом ресурсе, а не
    // только через обёртку notAvailableResources. Дедуплицируем по id — один
    // и тот же кабинет может встретиться в дереве несколько раз.
    function collectResources(payload) {
      const out = [];
      const seen = new Set();
      (function walk(node, notAvail) {
        if (Array.isArray(node)) { node.forEach((n) => walk(n, notAvail)); return; }
        if (!node || typeof node !== 'object') return;
        const selfNotAvail = node.notAvailable === true || node.available === false;
        for (const [k, v] of Object.entries(node)) {
          if (v && typeof v === 'object') walk(v, notAvail || selfNotAvail || /notAvailable/i.test(k));
        }
        if (!notAvail && !selfNotAvail && node.id && Array.isArray(node.complexResource) && 'arType' in node && !seen.has(node.id)) {
          seen.add(node.id);
          out.push(node);
        }
      })(payload, false);
      return out;
    }

    // Адрес кабинета берём только при точном совпадении id — раньше при
    // рассинхронизации id молча подставлялся адрес первого кабинета в
    // списке, из-за чего человек мог записаться по чужому адресу в обход
    // фильтра addressContains. Сравниваем строками — id из разных ответов
    // ЕМИАС иногда приходят числом и строкой.
    function scheduleAddress(payload, crId) {
      const crs = (payload && payload.availableResource && payload.availableResource.complexResource) || [];
      const cr = crs.find((c) => String(c.id) === String(crId));
      return (cr && cr.room && cr.room.defaultAddress) || '';
    }

    function scheduleSlots(payload, crId) {
      const out = [];
      for (const day of (payload && payload.scheduleOfDay) || [])
        for (const sb of day.scheduleBySlot || [])
          // Номер кабинета ЕМИАС отдаёт то числом, то строкой: сравниваем как строки.
          if (sb.complexResourceId == null || sb.complexResourceId === '' || String(sb.complexResourceId) === String(crId))
            for (const sl of sb.slot || []) out.push(sl);
      return out.sort((a, b) => toMs(a.startTime) - toMs(b.startTime));
    }

    // bookLab, bookDoctor и bookLdp — сценарии новой записи; остальные — переносы
    // существующих записей и требуют appointmentId в каждом запросе к ЕМИАС.
    const isShift = (t) => !['bookLab', 'bookDoctor', 'bookLdp', 'bookSpeciality'].includes(t.scenario);
    const isReferralBooking = (t) => t.scenario === 'bookDoctor' || t.scenario === 'bookLdp';

    // Период поиска: не раньше сегодняшнего дня (и не раньше dateFrom цели).
    // Верхняя граница — в таком порядке: onlyDay; день текущей записи (для
    // обычного переноса без anyTime — искать позже неё бессмысленно); dateTo
    // цели. Если ничего из этого не задано (а discover.js в v0.1 не
    // проставляет dateTo ни одной цели), раньше поиск схлопывался в «только
    // сегодня», и охотник неделями смотрел на один день, ничего не находя и
    // не сообщая об этом. Теперь в этом случае берём deadline цели (срок
    // действия направления), а если и его нет — смотрим на 30 дней вперёд.
    const period = (t, now) => {
      const today = util.mskDate(new Date(now));
      const dateFrom = t.dateFrom && t.dateFrom > today ? t.dateFrom : today;
      const explicitLast = t.onlyDay || (t.current && !t.anyTime ? t.current.slice(0, 10) : t.dateTo) || t.dateTo;
      const defaultHorizon = () => util.mskDate(new Date(now + 30 * 24 * 3600000));
      const last = explicitLast || t.deadline || defaultHorizon();
      return { dateFrom, dateTo: last < dateFrom ? dateFrom : last };
    };

    // Коды специальностей, по которым ищем запись без направления: у цели
    // визита бывает свой список допустимых специальностей группы.
    function specialityCodes(t) {
      const codes = ((t.source && t.source.codes) || []).map(String);
      const allowed = (t.purpose && Array.isArray(t.purpose.allowed) ? t.purpose.allowed : []).map(String);
      return allowed.length ? codes.filter((c) => allowed.includes(c)) : codes;
    }

    // Врачи из ответа getDoctorsInfo для записи без направления. Пропускаем
    // тех, к кому сейчас нельзя записаться, к кому нужно направление, и
    // телемедицину. receptionTypeId (первичный приём в поликлинике) нужен
    // самой записи, lpuId и код специальности — проверке перед записью.
    function specialityResources(payload, codes, stats) {
      const out = [];
      const seen = new Set();
      const st = stats || {};
      const clinics = payload && Array.isArray(payload.doctorsInfo) ? payload.doctorsInfo
        : [{ availableResources: payload && payload.availableResources }];
      // Врачи, к которым самозапись закрыта, приходят отдельными списками
      // notAvailable… (у психолога, например, только они). В поиск их не
      // берём, но считаем, чтобы разбор не говорил «врачей: 0».
      const countClosed = (node) => {
        for (const [k, v] of Object.entries(node || {})) if (/^notAvailable/i.test(k) && Array.isArray(v)) st.closed = (st.closed || 0) + v.length;
      };
      if (payload && typeof payload === 'object' && !Array.isArray(payload)) countClosed(payload);
      for (const c of clinics) {
        if (c !== payload) countClosed(c);
        for (const r of (c && Array.isArray(c.availableResources) ? c.availableResources : [])) {
          if (!r || r.id == null || seen.has(String(r.id))) continue;
          st.total = (st.total || 0) + 1;
          if (!Array.isArray(r.complexResource) || !r.complexResource.length) { st.noRooms = (st.noRooms || 0) + 1; continue; }
          if (r.availableByReferral === true) { st.byReferral = (st.byReferral || 0) + 1; continue; }
          if (r.isTmk === true) { st.online = (st.online || 0) + 1; continue; }
          if (r.available === false || r.notAvailable === true) { st.unavailable = (st.unavailable || 0) + 1; continue; }
          // Врачей по специальности ЕМИАС уже отобрал по specialityId из запроса.
          // У самого врача код специальности свой, личный: у группы «Участковый
          // врач» код 200, а у терапевта 602, у врача общей практики 69
          // (живая проверка 30.11). Поэтому по нему не отсеиваем, а запоминаем:
          // он нужен проверке перед записью и сверке записи в списке.
          const code = r.arSpecialityId != null ? r.arSpecialityId : (r.mainDoctor && r.mainDoctor.specialityId);
          seen.add(String(r.id));
          const rt = (Array.isArray(r.receptionType) ? r.receptionType : [])
            .find((x) => x && String(x.primary) === '1' && String(x.home) === '0');
          const md = r.mainDoctor || {};
          out.push({
            ...r,
            name: r.name || [md.lastName, md.firstName, md.secondName].filter(Boolean).join(' '),
            specialityCode: code != null ? String(code) : null,
            lpuId: r.lpuId || (c && c.lpuId) || null,
            receptionTypeId: rt && rt.code != null ? rt.code : null,
          });
        }
      }
      return out;
    }

    const checkBody = (t, cand) => ({
      // Сайт отправляет код врача числом: так же и мы.
      inquiryPurposeId: t.purpose.inquiryPurposeId,
      specialityId: /^\d+$/.test(String(cand.code)) ? Number(cand.code) : cand.code, lpuId: cand.lpuId,
    });

    // Холостой прогон: для записи без направления заранее спрашиваем ЕМИАС,
    // пустит ли он без анкеты, чтобы не обещать «записал бы», когда записать
    // всё равно не получится. Сама проверка ничего не бронирует.
    async function precheck(t, cand) {
      if (t.scenario !== 'bookSpeciality' || !cand || !t.purpose) return null;
      const check = await api.post('v6/chatBot/check', checkBody(t, cand));
      const rules = check.ok && check.json && check.json.payload;
      if (rules && typeof rules === 'object' && !Array.isArray(rules) && rules.inquiryPurposeBlock) {
        return { blocked: true, message: PURPOSE_BLOCK_MESSAGE };
      }
      return null;
    }

    async function listResources(t, p) {
      if (t.scenario === 'bookSpeciality') {
        const body = { specialityId: specialityCodes(t), inquiryPurposeId: t.purpose.inquiryPurposeId, purposeReceptionForm: 'personal' };
        if (t.purpose.lpuTypeIds && t.purpose.lpuTypeIds.length) body.lpuTypeId = t.purpose.lpuTypeIds;
        return api.post('v5/saOrchestrator/getDoctorsInfo', body);
      }
      if (t.scenario === 'bookLab' || t.scenario === 'shiftLab') {
        // Пока у пациента есть активная запись на это же лабораторное исследование,
        // ЕМИАС отклоняет поиск слотов для НОВОЙ записи — нужен режим переноса
        // с appointmentId и moId (lpuId) текущей записи в assignment.
        const body = t.scenario === 'bookLab'
          ? { assignment: { moId: t.source.moId, samplingTypeId: t.source.samplingTypeId, period: p } }
          : { appointmentId: t.source.appointmentId, assignment: { moId: t.source.moId, samplingTypeId: t.source.samplingTypeId, period: p } };
        return api.post('v4/saOrchestrator/getDoctorsInfoForLI', body);
      }
      if (isReferralBooking(t)) {
        // Новая запись по направлению — без appointmentId и без
        // purposeReceptionForm (это поле относится только к переносу).
        return api.post('v5/saOrchestrator/getDoctorsInfo', { referralId: t.source.referralId });
      }
      return api.post('v5/saOrchestrator/getDoctorsInfo', { appointmentId: t.source.appointmentId, purposeReceptionForm: 'personal' });
    }

    async function search(t, ctx) {
      if (!SUPPORTED_SCENARIOS.has(t.scenario)) {
        return { candidates: [], rejected: [], notes: [UNSUPPORTED_MESSAGE], action: null };
      }
      // Направление требует выбора цели визита (needPurpose), а мастер её ещё не
      // задал (t.purpose) — без неё сайт отклоняет и расписание, и запись, поэтому
      // не делаем вообще никаких запросов, а сразу объясняем, чего не хватает.
      if (t.scenario === 'bookDoctor' && t.source.needPurpose && !t.purpose) {
        return { candidates: [], rejected: [], notes: [NEED_PURPOSE_MESSAGE], action: null };
      }
      if (t.scenario === 'bookSpeciality' && !(t.purpose && t.purpose.inquiryPurposeId)) {
        return { candidates: [], rejected: [], notes: [NEED_SPEC_PURPOSE_MESSAGE], action: null };
      }
      if (t.scenario === 'bookSpeciality' && !specialityCodes(t).length) {
        return { candidates: [], rejected: [], notes: ['С этой целью визита к этому врачу записаться нельзя, выберите другую'], action: null };
      }
      const p = period(t, ctx.now);
      const notes = [];
      let action = null;
      const res = await listResources(t, p);
      if (!res.ok) {
        return {
          candidates: [], rejected: [],
          notes: [res.explained ? res.explained.message : 'ЕМИАС не отдал список кабинетов'],
          action: (res.explained && res.explained.action) || null,
          paused: !!(res.explained && res.explained.action === 'wait'),
        };
      }
      // Для записи без направления считаем, что и почему отсеяно: если окошек
      // не нашлось, холостой прогон покажет это человеку (и нам при отладке).
      const stats = { crChecked: 0, slotsSeen: 0 };
      let resources = t.scenario === 'bookSpeciality'
        ? specialityResources(res.json && res.json.payload, specialityCodes(t), stats)
        : collectResources(res.json && res.json.payload);
      // Личные коды специальности найденных врачей нужны раннеру, чтобы узнать
      // уже существующую запись к такому врачу (см. existingAppointment).
      if (t.scenario === 'bookSpeciality') {
        const ids = resources.map((r) => r.specialityCode).filter(Boolean);
        t.source = { ...t.source, doctorSpecialityIds: [...new Set([...(t.source.doctorSpecialityIds || []), ...ids])] };
      }
      const explainEmpty = () => {
        if (t.scenario !== 'bookSpeciality') return null;
        const why = [];
        if (stats.byReferral) why.push(`только по направлению: ${stats.byReferral}`);
        if (stats.online) why.push(`только онлайн: ${stats.online}`);
        if (stats.unavailable) why.push(`запись закрыта: ${stats.unavailable}`);
        if (stats.noRooms) why.push(`без кабинетов: ${stats.noRooms}`);
        if (stats.closed) why.push(`самозапись закрыта: ${stats.closed}`);
        return `ЕМИАС показал врачей: ${(stats.total || 0) + (stats.closed || 0)}` + (why.length ? `, отсеяно: ${why.join('; ')}` : '')
          + `. Кабинетов проверено: ${stats.crChecked}, окошек в их расписании: ${stats.slotsSeen}`;
      };
      // Направление к конкретному врачу (availableResourceId уже известен из
      // getAssignmentsReferralsInfo) — не предлагаем записаться к другому врачу.
      if (t.scenario === 'bookDoctor' && t.source.availableResourceId) {
        resources = resources.filter((r) => String(r.id) === String(t.source.availableResourceId));
      }
      if (!resources.length) {
        const why = explainEmpty();
        return { candidates: [], rejected: [], notes: ['Свободных окошек сейчас нет', ...(why ? [why] : [])], action: null };
      }
      // Фильтр по фамилии врача (идея и первая версия — userspoon, PR в его
      // форке). ЕМИАС отдаёт ФИО как «Петров П.П.», поэтому сравниваем
      // подстрокой, с тем же синтаксисом «+иванова +петров -сидоров», что у
      // адреса. Врачей, к которым сейчас нельзя записаться, в этом списке нет
      // (collectResources их пропускает), так что «нужного врача нет» — это
      // режим ожидания: появятся окошки — врач появится в списке.
      if (t.doctorContains) {
        resources = resources.filter((r) => filters.addressMatches(r.name || '', t.doctorContains));
        if (!resources.length) {
          return { candidates: [], rejected: [], notes: [`Врача «${t.doctorContains}» сейчас нет среди свободных, жду, когда у него появятся окошки`], action: null };
        }
      }

      const candidates = [];
      let rejected = [];
      let addressMismatch = 0;
      let addressUnknown = 0;
      // Адреса отсеянных кабинетов: холостой прогон их называет, чтобы человек
      // своими глазами видел, что отсеяно именно чужое здание.
      const skippedAddresses = new Set();
      const addressWarnings = [];
      // В холостом прогоне (ctx.verifyAddresses) расписание запрашиваем у
      // всех кабинетов и сверяем: если адрес в списке врачей фильтр не
      // прошёл, а адрес в расписании прошёл, отсечение по списку было бы
      // ошибкой. Такой кабинет не отсекаем и предупреждаем.
      const verify = !!ctx.verifyAddresses;
      // C2: без этой проверки цикл продолжал бы слать getAvailableResourceScheduleInfo
      // по всем оставшимся кабинетам/врачам даже после того, как ЕМИАС уже ответил 429 —
      // от одной цели с десятками ресурсов в один тик могло уйти десятки запросов подряд.
      // ctx.now — снимок времени на момент вызова search(), тот же now(), которым api.js
      // выставляет backoffUntil, так что сравнение честное в пределах одного вызова.
      let pausedByBackoff = false;
      resourceLoop:
      for (const r of resources) {
        for (const cr of r.complexResource) {
          if (ctx.now < api.backoffUntil()) { pausedByBackoff = true; break resourceLoop; }
          // Адрес кабинета обычно есть уже в списке врачей. Если он не подходит
          // под фильтр, расписание этого кабинета не запрашиваем: лишний
          // запрос к ЕМИАС на каждой проверке ни к чему. Адрес из расписания
          // ниже всё равно сверяется ещё раз.
          const listAddress = (cr.room && cr.room.defaultAddress) || '';
          const listMismatch = !!(t.addressContains && listAddress && !filters.addressMatches(listAddress, t.addressContains));
          if (listMismatch && !verify) { addressMismatch++; skippedAddresses.add(listAddress); continue; }
          const body = { availableResourceId: r.id, complexResourceId: cr.id, period: p };
          if (isShift(t)) body.appointmentId = t.source.appointmentId;
          // Перенос исследования иногда требует ещё и referralId — если он есть у цели, передаём сразу.
          if (isShift(t) && t.source.referralId) body.referralId = t.source.referralId;
          if (isReferralBooking(t)) {
            body.referralId = t.source.referralId;
            if (t.purpose && t.purpose.inquiryPurposeId) body.inquiryPurposeId = t.purpose.inquiryPurposeId;
          }
          if (t.scenario === 'bookSpeciality') body.inquiryPurposeId = t.purpose.inquiryPurposeId;
          const s = await api.post('v4/saOrchestrator/getAvailableResourceScheduleInfo', body);
          if (!s.ok) {
            notes.push(s.explained ? s.explained.message : 'расписание недоступно');
            action = (s.explained && s.explained.action) || action;
            continue;
          }
          stats.crChecked++;
          // Адрес — из расписания, а если его там нет, из списка врачей для того
          // же кабинета (тот же cr.id, чужой адрес сюда не попадёт).
          const address = scheduleAddress(s.json.payload, cr.id) || (cr.room && cr.room.defaultAddress) || '';
          if (!address) { addressUnknown++; continue; }
          // Фильтр адреса с несколькими ключами («+знамя труда -шишкин», см.
          // filters.addressMatches) — на месте прежнего одиночного includes().
          if (t.addressContains && !filters.addressMatches(address, t.addressContains)) { addressMismatch++; skippedAddresses.add(address); continue; }
          if (listMismatch) {
            addressWarnings.push(`Адрес кабинета в списке врачей («${listAddress}») не совпал с адресом в расписании («${address}»). Этот кабинет при поиске мог бы отсеяться по ошибке, сообщите разработчику`);
          }
          const slots = scheduleSlots(s.json.payload, cr.id);
          stats.slotsSeen += slots.length;
          const picked = filters.pickSlots({
            slots,
            target: { ...t, selfId: t.source.appointmentId || null },
            now: ctx.now, appointments: ctx.appointments, addressOf: () => address,
          });
          // onlyIfConflict мог решить, что переносить нечего (конфликта нет) — без этой
          // строки в notes человек видел бы пустой список без объяснения причины.
          if (picked.skipped) notes.push(picked.skipped);
          rejected = rejected.concat(picked.rejected.map((x) => ({ ...x, address })));
          for (const slot of picked.ok) {
            const cand = { slot, address, resourceId: r.id, complexResourceId: cr.id, name: r.name };
            if (t.scenario === 'bookSpeciality') Object.assign(cand, { code: r.specialityCode, lpuId: r.lpuId, receptionTypeId: r.receptionTypeId });
            candidates.push(cand);
          }
        }
      }
      const compare = filters.slotComparator(filters.effectiveTarget ? filters.effectiveTarget(t, ctx.appointments) : t);
      candidates.sort((a, b) => compare(a.slot, b.slot));
      // Пояснения про отсеянные по адресу кабинеты нужны в холостом прогоне,
      // а в журнале во время поиска повторялись бы на каждой проверке: это
      // обычная работа фильтра, а не событие. Поэтому отдельно, в info.
      const info = [];
      if (addressUnknown) info.push(`Пропущено кабинетов без адреса: ${addressUnknown}`);
      if (addressMismatch) info.push(`Пропущено кабинетов по другому адресу: ${addressMismatch} (${[...skippedAddresses].join('; ')})`);
      if (pausedByBackoff) notes.push('ЕМИАС попросил паузу, остальное проверю в следующий раз');
      // Разбор «почему нет окошек» не нужен, если ЕМИАС попросил паузу раньше,
      // чем охотник успел посмотреть хоть один кабинет: тогда это «не проверил».
      const pausedEarly = pausedByBackoff && !stats.crChecked;
      if (!candidates.length && !pausedEarly) { const why = explainEmpty(); if (why) notes.push(why); }
      return { candidates, rejected, notes, info, addressWarnings, action, paused: pausedEarly };
    }

    // Проверяем, что найденная в списке запись — действительно та, что мы только что
    // создали/перенесли, а не что-то постороннее, случайно совпавшее по времени:
    //  - время начала должно совпасть со слотом;
    //  - адрес (кампус, без номера корпуса) должен совпасть с адресом кандидата;
    //  - для bookLab запись обязана получить НОВЫЙ id — ЕМИАС не присваивает новый id
    //    старой записи, поэтому id, уже бывший в списке ДО брони, не считается совпадением;
    //  - при переносе ЕМИАС выдаёт записи новый id, поэтому своей считаем запись с прежним
    //    id или новую (её не было в списке до переноса), а не любую с тем же временем;
    //  - тип записи должен соответствовать сценарию (в т.ч. конкретный вид анализа для
    //    shiftLab и конкретный ldpTypeId для shiftLdp — иначе можно принять за свою запись
    //    чужой перенесённый анализ/исследование с тем же временем).
    function matches(t, appt, cand, beforeIds) {
      if (toMs(appt.startTime) !== toMs(cand.slot.startTime)) return false;
      if (campus(appt.lpuAddress) !== campus(cand.address)) return false;
      if (t.scenario === 'bookLab') {
        if (beforeIds.has(appt.id)) return false;
        return !!appt.toBM && Number(appt.toBM.id) === Number(t.source.samplingTypeId);
      }
      if (t.scenario === 'bookDoctor') {
        if (beforeIds.has(appt.id)) return false;
        return !!appt.toDoctor;
      }
      if (t.scenario === 'bookLdp') {
        if (beforeIds.has(appt.id)) return false;
        return !!appt.toLdp && Number(appt.toLdp.ldpTypeId) === Number(t.source.ldpTypeId);
      }
      if (t.scenario === 'bookSpeciality') {
        if (beforeIds.has(appt.id)) return false;
        const code = appt.toDoctor && appt.toDoctor.specialityId;
        const known = [cand.code, ...((t.source && t.source.codes) || []), ...((t.source && t.source.doctorSpecialityIds) || [])]
          .filter((c) => c != null).map(String);
        return !!appt.toDoctor && (code == null || known.includes(String(code)));
      }
      // Перенос: ЕМИАС выдаёт перенесённой записи новый id (проверено на живом
      // сайте — и для крови, и для приёма врача). Поэтому своя запись — либо с
      // прежним id, либо новая, которой не было в списке до переноса. Запись,
      // которая уже была до переноса под другим id, — чужая.
      if (appt.id !== t.source.appointmentId && beforeIds.has(appt.id)) return false;
      if (t.scenario === 'shiftLdp') return !!appt.toLdp && Number(appt.toLdp.ldpTypeId) === Number(t.source.ldpTypeId);
      if (t.scenario === 'shiftDoctor') {
        return !!appt.toDoctor && (!t.source.specialityName || appt.toDoctor.specialityName === t.source.specialityName);
      }
      if (t.scenario === 'shiftLab') return !!appt.toBM && Number(appt.toBM.id) === Number(t.source.samplingTypeId);
      return false;
    }

    // Перечитываем список записей и ищем в нём результат мутации. listRes.ok === false
    // («список недоступен») — это не то же самое, что «записи нет», поэтому у результата
    // есть отдельный флаг verifyFailed. Чтение может ещё и бросить исключение (например,
    // SessionError при повторном 401 уже ПОСЛЕ успешной записи/переноса) — такое исключение
    // не должно топить уже совершённую мутацию, поэтому оно тоже превращается в verifyFailed.
    async function verifyAppointment(t, cand, ctx) {
      const beforeIds = new Set((ctx.appointments || []).map((a) => a.id));
      let listRes;
      try {
        listRes = await api.post('v10/saOrchestrator/getAppointmentReceptionsByPatient', {});
      } catch (e) {
        return { verifyFailed: true };
      }
      if (!listRes.ok) return { verifyFailed: true };
      const appts = (listRes.json && listRes.json.payload && listRes.json.payload.appointment) || [];
      const found = appts.find((a) => matches(t, a, cand, beforeIds)) || null;
      return { found };
    }

    async function act(t, cand, ctx) {
      // Проверка относится к каждой отправке, включая повтор с referralId
      // и повтор после обновления токена внутри api.post().
      const post = (path, body) => api.post(path, body, false, ctx.canContinue);
      const base = {
        availableResourceId: cand.resourceId, complexResourceId: cand.complexResourceId,
        startTime: cand.slot.startTime, endTime: cand.slot.endTime,
      };
      let res;
      switch (t.scenario) {
        case 'bookLab': {
          res = await post('v4/saOrchestrator/createAppointment', base);
          break;
        }
        case 'bookDoctor': {
          const body = { ...base, referralId: t.source.referralId };
          // Цель визита уходит в запись обоими полями (id и code) только если
          // она реально была выбрана — иначе createAppointment получает лишние
          // поля, которых снятый на сайте запрос без цели не содержал.
          if (t.purpose && t.purpose.inquiryPurposeId) {
            body.inquiryPurposeId = t.purpose.inquiryPurposeId;
            body.inquiryPurposeCode = t.purpose.inquiryPurposeCode;
          }
          res = await post('v4/saOrchestrator/createAppointment', body);
          break;
        }
        case 'bookLdp': {
          res = await post('v4/saOrchestrator/createAppointment', { ...base, referralId: t.source.referralId });
          break;
        }
        case 'bookSpeciality': {
          // Перед записью сайт спрашивает chatBot/check: не нужен ли опрос и
          // какую жалобу (complaintId) приложить к записи.
          const check = await post('v6/chatBot/check', checkBody(t, cand));
          if (check.cancelled) return { ok: false, verified: false, cancelled: true };
          const rules = check.ok && check.json && check.json.payload;
          if (!rules || typeof rules !== 'object' || Array.isArray(rules)) {
            return {
              ok: false, verified: false,
              message: (check.explained && check.explained.message) || 'ЕМИАС не подтвердил условия записи',
              action: (check.explained && check.explained.action) || null,
            };
          }
          if (rules.inquiryPurposeBlock) return { ok: false, verified: false, message: PURPOSE_BLOCK_MESSAGE, action: 'stopTarget' };
          const body = { ...base, inquiryPurposeId: t.purpose.inquiryPurposeId, inquiryPurposeCode: t.purpose.inquiryPurposeCode };
          if (cand.receptionTypeId != null) body.receptionTypeId = cand.receptionTypeId;
          if (rules.complaint && rules.complaint.id != null) body.complaintId = rules.complaint.id;
          res = await post('v4/saOrchestrator/createAppointment', body);
          break;
        }
        case 'shiftLab':
        case 'shiftLdp':
        case 'shiftDoctor': {
          res = await post('v4/saOrchestrator/shiftAppointment', { ...base, appointmentId: t.source.appointmentId });
          // Перенос иногда проходит только со вторым параметром referralId — при отказе
          // повторяем с ним, но ТОЛЬКО при бизнес-отказе (400–499, кроме 429 и «выключить
          // цель»). При сетевой ошибке (status 0), 429 или 5xx api уже выставил паузу перед
          // следующей попыткой — слать второй запрос сразу же значит обойти эту паузу.
          const isBusinessRejection = !res.ok && !res.cancelled && res.status >= 400 && res.status < 500 && res.status !== 429
            && !(res.explained && res.explained.action === 'stopTarget');
          if (isBusinessRejection && t.source.referralId) {
            res = await post('v4/saOrchestrator/shiftAppointment', { ...base, appointmentId: t.source.appointmentId, referralId: t.source.referralId });
          }
          break;
        }
        default:
          return { ok: false, verified: false, message: UNSUPPORTED_MESSAGE, action: null };
      }

      if (res.cancelled) return { ok: false, verified: false, cancelled: true };

      if (!res.ok) {
        // Таймаут (status 0) или 5xx не значат, что мутация не прошла — ЕМИАС мог принять
        // запрос, но не успеть ответить вовремя. Перед вердиктом «не получилось» на всякий
        // случай перечитываем список записей: вдруг перенос/запись всё же случились.
        if (res.status === 0 || res.status >= 500) {
          const verify = await verifyAppointment(t, cand, ctx);
          if (verify.found) return { ok: true, verified: true, message: 'Готово', newAppointment: verify.found, action: null };
        }
        return {
          ok: false, verified: false,
          message: (res.explained && res.explained.message) || 'ЕМИАС отказал',
          action: (res.explained && res.explained.action) || null,
        };
      }

      // После успешного ответа обязательно перечитываем список записей и проверяем, что
      // запись реально появилась в нужное время — ЕМИАС иногда отвечает «готово», но записи нет.
      const verify = await verifyAppointment(t, cand, ctx);
      if (verify.verifyFailed) {
        return {
          ok: true, verified: false, verifyFailed: true,
          message: 'Не смог проверить запись: ЕМИАС не отдал список. Проверю в следующий раз.',
          action: null,
        };
      }
      if (!verify.found) {
        return { ok: true, verified: false, message: 'ЕМИАС ответил «готово», но записи в списке нет. Проверьте на сайте', action: null };
      }
      return { ok: true, verified: true, message: 'Готово', newAppointment: verify.found, action: null };
    }

    return { search, act, precheck };
  }

  const api = { createTargets };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else { root.EmiasCore = root.EmiasCore || {}; Object.assign(root.EmiasCore, api); }
})(typeof globalThis !== 'undefined' ? globalThis : this);
