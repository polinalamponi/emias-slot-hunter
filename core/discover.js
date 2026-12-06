(function (root) {
  'use strict';

  // today() — сегодняшняя дата 'YYYY-MM-DD' по Москве; без неё срок
  // направлений не проверяется.
  function createDiscover({ api, today }) {
    // Направление со сроком раньше сегодняшнего дня уже не даёт записаться.
    const expired = (dateTo) => !!(today && dateTo && String(dateTo).slice(0, 10) < today());

    async function list() {
      const [refRes, apptRes] = await Promise.all([
        api.post('v4/saOrchestrator/getAssignmentsReferralsInfo', {}),
        api.post('v10/saOrchestrator/getAppointmentReceptionsByPatient', {}),
      ]);

      // IMPORTANT 3: проверяем, что оба запроса успешны
      if (!refRes.ok || !apptRes.ok) {
        const msg = (refRes.ok ? apptRes : refRes).explained?.message || 'Не удалось получить данные из ЕМИАС, попробуйте ещё раз';
        throw new Error(msg);
      }

      const ar = (refRes.json && refRes.json.payload && refRes.json.payload.arInfo) || {};
      const appts = (apptRes.json && apptRes.json.payload && apptRes.json.payload.appointment) || [];
      const out = [];

      // Обрабатываем существующие записи как цели переноса
      for (const a of appts) {
        // IMPORTANT 2: проверяем наличие startTime перед конкатенацией
        const current = a.startTime ? (a.startTime + '+03:00') : null;
        const common = { current, address: a.lpuAddress || null, deadline: null, supported: !!a.enableShift,
          unsupportedReason: a.enableShift ? null : 'ЕМИАС не разрешает переносить эту запись' };
        // Вид записи определяем по содержимому, а не по a.type: на живом сайте
        // приём врача без направления пришёл с type не 'DOCTOR' и молча выпадал.
        if (a.toBM) {
          out.push({ id: 'appt:' + a.id, scenario: 'shiftLab', title: a.toBM.name, ...common,
            source: { appointmentId: a.id, moId: a.lpuId, samplingTypeId: a.toBM.id } });
        } else if (a.toLdp) {
          out.push({ id: 'appt:' + a.id, scenario: 'shiftLdp', title: a.toLdp.ldpTypeName, ...common,
            source: { appointmentId: a.id, ldpTypeId: Number(a.toLdp.ldpTypeId), referralId: a.referral && a.referral.referralId, lpuId: a.lpuId } });
        } else if (a.toDoctor) {
          out.push({ id: 'appt:' + a.id, scenario: 'shiftDoctor', title: a.toDoctor.specialityName, ...common,
            source: { appointmentId: a.id, specialityName: a.toDoctor.specialityName, referralId: a.referral && a.referral.referralId, lpuId: a.lpuId } });
        } else {
          // Непонятную запись не прячем: человек должен видеть, что скрипт её
          // заметил, но пока не умеет с ней работать.
          out.push({ id: 'appt:' + a.id, scenario: 'unknownAppointment', title: 'Запись', ...common,
            supported: false, unsupportedReason: 'Такую запись охотник пока не переносит',
            source: { appointmentId: a.id } });
        }
      }

      // Если есть свободные направления на кровь, предлагаем их как цели записи
      // CRITICAL 1: дедупликация теперь по паре (moId + samplingTypeId), не по названию
      const bookedLab = new Set(out.filter((o) => o.scenario === 'shiftLab').map((o) => `${o.source.moId}:${o.source.samplingTypeId}`));
      // У новых записей (направления и назначения без записи) здания ещё нет:
      // есть только название медорганизации. Кладём его в place, а не в
      // address — иначе «в этом же здании» превращалось в фильтр «адрес
      // содержит „ГП № …“», под который не подходит ни один адрес, и охотник
      // ждал вечно. address — только настоящий адрес здания (у записей).
      // Живой ЕМИАС отдаёт { items, count }, старые фикстуры — массив.
      const assignments = Array.isArray(ar.assignments) ? ar.assignments : (ar.assignments && ar.assignments.items) || [];
      for (const as of assignments) {
        if (!as.active || !as.appointmentAvailable) continue;
        if (expired(as.period && as.period.dateTo)) continue;
        const title = (as.toBM && as.toBM.name) || 'Лабораторное исследование';
        const labKey = `${as.moId}:${as.toBM && as.toBM.id}`;
        if (bookedLab.has(labKey)) continue;
        out.push({ id: `lab:${as.moId}:${as.toBM && as.toBM.id}`, scenario: 'bookLab', title,
          current: null, address: null, place: as.moName || null, deadline: as.period && as.period.dateTo,
          supported: true, unsupportedReason: null,
          source: { moId: as.moId, samplingTypeId: as.toBM && as.toBM.id } });
      }

      // Направления без активной записи: к врачу (toDoctor) — цель bookDoctor,
      // на исследование (toLdp) — bookLdp. Запросы bookLdp взяты по аналогии с
      // bookDoctor и на живом сайте ещё не сняты.
      for (const ref of (ar.referrals && ar.referrals.items) || []) {
        if (ref.countActiveAppointment > 0) continue;
        if (expired(ref.endTime)) continue;
        if (ref.toDoctor) {
          const title = ref.toDoctor.specialityName + (ref.toDoctor.doctorFio ? ', ' + ref.toDoctor.doctorFio : '');
          out.push({ id: 'ref:' + ref.id, scenario: 'bookDoctor', title, current: null,
            address: null, place: ref.lpuName || null, deadline: ref.endTime, supported: true, unsupportedReason: null,
            source: {
              referralId: ref.id, lpuId: ref.lpuId, specialityId: ref.toDoctor.specialityId,
              needPurpose: !!ref.needPurpose, availableResourceId: ref.availableResourceId || null,
            } });
          continue;
        }
        if (ref.toLdp) {
          out.push({ id: 'ref:' + ref.id, scenario: 'bookLdp', title: ref.toLdp.ldpTypeName || 'Исследование', current: null,
            address: null, place: ref.lpuName || null, deadline: ref.endTime, supported: true, unsupportedReason: null,
            source: { referralId: ref.id, lpuId: ref.lpuId, ldpTypeId: Number(ref.toLdp.ldpTypeId) } });
          continue;
        }
        const title = 'Направление';
        out.push({ id: 'ref:' + ref.id, scenario: 'bookReferral', title, current: null,
          address: null, place: ref.lpuName || null, deadline: ref.endTime, supported: false,
          unsupportedReason: 'По такому направлению охотник пока не записывает',
          source: { referralId: ref.id, lpuId: ref.lpuId } });
      }

      return out;
    }

    /* ---- запись к врачу без направления (по специальности) ----
       Запросы те же, что делает сам сайт ЕМИАС в «Записаться к врачу»;
       их последовательность подсмотрел ghzym (форк ghzym/emias-slot-hunter). */

    // Специальности, к которым можно записаться самому. Один код ЕМИАС
    // открывает в первой группе, где он встречается, поэтому повторы в
    // следующих группах пропускаем. Платные, «по справке», отдельная форма
    // записи и выбор филиала показываем серым: охотник их пока не умеет.
    async function specialities() {
      const res = await api.post('v7/saOrchestrator/getSpecialitiesInfo', { isChatBotEnabled: false });
      if (!res.ok) throw new Error((res.explained && res.explained.message) || 'ЕМИАС не отдал список специальностей');
      const groups = res.json && res.json.payload;
      if (!Array.isArray(groups)) throw new Error('ЕМИАС отдал список специальностей в незнакомом виде');
      const out = [];
      const seen = new Set();
      for (const g of groups) {
        const title = g && typeof g.title === 'string' ? g.title.trim() : '';
        if (!title || g.code === 'pin') continue;
        const members = [];
        for (const sp of (Array.isArray(g.specialities) ? g.specialities : [])) {
          const code = String(sp && sp.specialityCode != null ? sp.specialityCode : '');
          if (!/^\d+$/.test(code) || seen.has(code)) continue;
          seen.add(code);
          members.push({
            code,
            paid: sp.paid === true,
            certificate: Array.isArray(sp.certificates) && sp.certificates.length > 0,
            multipleClinics: sp.isMultipleLpuSpeciality === true,
            clinicSelection: sp.ignoreAttachment === true,
          });
        }
        if (!members.length) continue;
        const usable = members.filter((m) => !m.paid && !m.certificate);
        let reason = null;
        if (!usable.length) reason = 'К этому врачу записывают только платно или по справке';
        else if (usable.some((m) => m.multipleClinics)) reason = 'ЕМИАС записывает к этому врачу через отдельную форму, охотник её пока не умеет';
        else if (usable.some((m) => m.clinicSelection)) reason = 'Для записи нужно выбрать филиал, охотник это пока не умеет';
        const codes = (usable.length ? usable : members).map((m) => m.code);
        out.push({
          id: 'spec:' + codes[0], scenario: 'bookSpeciality', title, current: null, address: null, deadline: null,
          supported: !reason, unsupportedReason: reason, source: { group: g.code || null, codes },
        });
      }
      return out.sort((a, b) => a.title.localeCompare(b.title, 'ru'));
    }

    // Цели визита для выбранной специальности. Сайт спрашивает их с типами
    // поликлиник, к которым прикреплён человек (v2/policy). Вложенные цели
    // разворачиваем в «Раздел / цель»; телемедицину пропускаем: охотник
    // записывает только на очный приём.
    async function purposes(option) {
      const pol = await api.post('v2/policy', { typeAttach: [0, 1, 2, 3], onlyMoscowPolicy: false });
      const patient = pol.ok && pol.json && pol.json.payload && pol.json.payload.patient;
      if (!patient) throw new Error((pol.explained && pol.explained.message) || 'ЕМИАС не отдал прикрепление к поликлинике');
      const types = [...new Set((Array.isArray(patient.attachments) ? patient.attachments : [])
        .map((a) => Number(a && a.lpu && a.lpu.lpuType && a.lpu.lpuType.id)).filter((n) => n > 0))];
      const codes = (option && option.source && option.source.codes) || [];
      const res = await api.getForPatient('v7/inquiryPurpose/getInquiryPurpose', {
        isMainPage: false, isReferral: false, lpuTypeId: types.join(','), specialityCode: codes.join(','),
      });
      const list = res.ok && res.json && res.json.payload;
      if (!Array.isArray(list)) throw new Error((res.explained && res.explained.message) || 'ЕМИАС не отдал цели визита для этого врача');
      const out = [];
      const add = (p, form, prefix) => {
        const own = String((p && (p.title || p.purposeName)) || '').trim();
        const title = prefix && own ? prefix + ' / ' + own : (own || prefix);
        const f = (p && p.receptionForm && p.receptionForm.code) || form;
        const nested = Array.isArray(p && p.purpose) ? p.purpose : [];
        if (nested.length) { nested.forEach((c) => add(c, f, title)); return; }
        const id = Number(p && p.inquiryPurposeId);
        const code = Number(p && p.inquiryPurposeCode);
        if (!title || !(id > 0) || !(code > 0) || f === 'telemedicine') return;
        const allowed = (Array.isArray(p.groupMedicalSpeciality) ? p.groupMedicalSpeciality : [])
          .flatMap((g) => (g && Array.isArray(g.specialities) ? g.specialities : []))
          .map((sp) => String(sp && sp.code)).filter((c) => /^\d+$/.test(c));
        const lpuTypeIds = (Array.isArray(p.lpuTypeId) ? p.lpuTypeId : []).map(Number).filter((n) => n > 0);
        out.push({ inquiryPurposeId: id, inquiryPurposeCode: code, title, allowed, lpuTypeIds });
      };
      list.forEach((p) => add(p, null, ''));
      if (!out.length) throw new Error('К этому врачу ЕМИАС сейчас не предлагает записи на очный приём');
      return out;
    }

    return { list, specialities, purposes };
  }

  const api = { createDiscover };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else { root.EmiasCore = root.EmiasCore || {}; Object.assign(root.EmiasCore, api); }
})(typeof globalThis !== 'undefined' ? globalThis : this);
