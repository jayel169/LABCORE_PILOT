// v8.9.18: visit-level income table (merged Income & Payments).
// One row per visit, newest first: each diagnostic request with its
// price, total billed, discount, paid, balance, status, registered
// by and timestamp. Filters: preset/custom date + time, department,
// status, payment method, registered by, search.
(function () {
  var state = { rows: [], totals: null };
  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function money(n) {
    return 'GH₵' + (Number(n) || 0).toLocaleString('en-GH', {
      minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  function isoDay(d) {
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') +
      '-' + String(d.getDate()).padStart(2, '0');
  }
  function presetRange() {
    var sel = $('visitPreset').value;
    var now = new Date();
    if (sel === 'today') return { from: isoDay(now), to: isoDay(now) };
    if (sel === 'month') {
      return { from: isoDay(new Date(now.getFullYear(), now.getMonth(), 1)),
               to: isoDay(new Date(now.getFullYear(), now.getMonth() + 1, 0)) };
    }
    if (sel === 'custom') {
      return { from: $('visitFrom').value || isoDay(now),
               to: $('visitTo').value || isoDay(now) };
    }
    var mon = new Date(now);
    mon.setDate(now.getDate() - ((now.getDay() + 6) % 7));
    var sun = new Date(mon); sun.setDate(mon.getDate() + 6);
    return { from: isoDay(mon), to: isoDay(sun) };
  }
  function fillSelect(id, values, keep) {
    var el = $(id); if (!el) return;
    var current = keep ? el.value : '';
    var first = el.options[0] ? el.options[0].outerHTML : '';
    el.innerHTML = first + values.map(function (v) {
      return '<option value="' + esc(v) + '">' + esc(v) + '</option>';
    }).join('');
    if (current && values.indexOf(current) !== -1) el.value = current;
  }
  async function load() {
    var body = $('visitBody');
    if (!body || !window.lcApiFetch) return;
    body.innerHTML = '<tr><td colspan="13">Loading visits…</td></tr>';
    var range = presetRange();
    var fromTime = $('visitFromTime').value || '00:00';
    var toTime = $('visitToTime').value || '23:59';
    var params = new URLSearchParams({
      from: range.from, to: range.to,
      fromTs: range.from + 'T' + fromTime + ':00',
      toTs: range.to + 'T' + toTime + ':59.999',
      q: $('visitSearch').value.trim(),
      department: $('visitDept').value,
      status: $('visitStatus').value,
      method: $('visitMethod').value,
      registeredBy: $('visitRegBy').value
    });
    try {
      var data = await window.lcApiFetch('/income/visits?' + params.toString());
      state.rows = data.rows || [];
      state.totals = data.totals || {};
      // Refresh filter choices from what exists (keep current picks).
      var depts = {}, methods = {}, regs = {};
      state.rows.forEach(function (r) {
        (r.departments || []).forEach(function (d) { depts[d] = 1; });
        (r.paymentMethods || []).forEach(function (m) { methods[m] = 1; });
        if (r.registeredBy) regs[r.registeredBy] = 1;
      });
      fillSelect('visitDept', Object.keys(depts).sort(), true);
      fillSelect('visitMethod', Object.keys(methods).sort(), true);
      fillSelect('visitRegBy', (data.registrars && data.registrars.length ? data.registrars : Object.keys(regs).sort()), true);
      render();
    } catch (e) {
      body.innerHTML = '<tr><td colspan="13">Could not load visits: ' +
        esc(e.message || 'error') + '</td></tr>';
    }
  }
  function statusPill(s) {
    var colors = { Paid: '#0f6e56', Partial: '#b45309', Unpaid: '#b91c1c',
      'Refund due': '#7c3aed', Voided: '#6b6864', 'No charge': '#6b6864' };
    return '<span style="font-weight:700;color:' + (colors[s] || '#333') + '">' +
      esc(s) + '</span>';
  }
  function render() {
    var body = $('visitBody');
    if (!state.rows.length) {
      body.innerHTML = '<tr><td colspan="13">No visits match these filters.</td></tr>';
    } else {
      body.innerHTML = state.rows.map(function (r) {
        var reqs = (r.requests || []).map(function (q) {
          return esc(q.item) + ' — ' + money(q.price);
        }).join('<br>');
        var when = r.timestamp ? new Date(r.timestamp).toLocaleString('en-GB') : '';
        return '<tr data-visit="' + esc(r.visitId) + '" data-patient="' + esc(r.patientId) +
          '" style="cursor:pointer" title="Open this visit / bill">' +
          '<td>' + esc(r.visitId) + '</td>' +
          '<td>' + esc(r.patientId || '—') + '</td>' +
          '<td><strong>' + esc(r.patientName) + '</strong></td>' +
          '<td>' + (r.age == null ? '—' : r.age) + '</td>' +
          '<td>' + esc(r.sex || '—') + '</td>' +
          '<td>' + (reqs || '—') + '</td>' +
          '<td class="num">' + money(r.totalBilled) + '</td>' +
          '<td class="num">' + money(r.discount) + '</td>' +
          '<td class="num">' + money(r.amountPaid) + '</td>' +
          '<td class="num">' + money(r.balance) + '</td>' +
          '<td>' + statusPill(r.billingStatus) + '</td>' +
          '<td>' + esc(r.registeredBy || '—') + '</td>' +
          '<td>' + esc(when) + '</td></tr>';
      }).join('');
      body.querySelectorAll('tr[data-visit]').forEach(function (tr) {
        tr.addEventListener('click', function () {
          location.href = 'billing.html?patient=' +
            encodeURIComponent(tr.dataset.patient) + '&visit=' +
            encodeURIComponent(tr.dataset.visit);
        });
      });
    }
    var t = state.totals || {};
    $('visitTotals').innerHTML =
      '<td colspan="6"><strong>Totals (' + state.rows.length + ' visits)</strong></td>' +
      '<td class="num"><strong>' + money(t.billed) + '</strong></td>' +
      '<td class="num"><strong>' + money(t.discount) + '</strong></td>' +
      '<td class="num"><strong>' + money(t.paid) + '</strong></td>' +
      '<td class="num"><strong>' + money(t.balance) + '</strong></td>' +
      '<td colspan="3">Refunded: ' + money(t.refunded) + '</td>';
  }
  function exportVisits(event) {
    if (!window.lcExportMenu) return;
    window.lcExportMenu(event, function () {
      return {
        title: 'Income & Payments — visits',
        filename: 'income-visits',
        subtitle: state.rows.length + ' visits (filtered view, newest first)',
        columns: ['Visit ID', 'Patient ID', 'Patient', 'Age', 'Sex', 'Diagnostic requests (price)',
          'Total billed', 'Discount', 'Amount paid', 'Balance', 'Billing status',
          'Registered by', 'Timestamp'],
        rows: state.rows.map(function (r) {
          return [r.visitId, r.patientId || '', r.patientName, r.age == null ? '' : r.age, r.sex || '',
            (r.requests || []).map(function (q) {
              return q.item + ' (' + (Number(q.price) || 0).toFixed(2) + ')';
            }).join('; '),
            r.totalBilled, r.discount, r.amountPaid, r.balance, r.billingStatus,
            r.registeredBy || '', r.timestamp || ''];
        })
      };
    });
  }
  document.addEventListener('DOMContentLoaded', function () {
    if (!$('visitBody')) return;
    ['visitPreset', 'visitFrom', 'visitTo', 'visitFromTime', 'visitToTime',
     'visitDept', 'visitStatus', 'visitMethod', 'visitRegBy'].forEach(function (id) {
      $(id).addEventListener('change', function () {
        $('visitCustom').style.display =
          $('visitPreset').value === 'custom' ? 'inline-flex' : 'none';
        load();
      });
    });
    var searchTimer = null;
    $('visitSearch').addEventListener('input', function () {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(load, 350);
    });
    $('visitExport').addEventListener('click', exportVisits);
    $('visitRefresh').addEventListener('click', load);
    load();
  });
  window.lcIncomeVisitsReload = load;
})();
