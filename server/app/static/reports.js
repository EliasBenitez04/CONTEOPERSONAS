(function () {
  'use strict';

  const el = id => document.getElementById(id);
  const allCameras = Array.from(document.querySelectorAll('#cameraSelect option[data-branch-id]'))
    .map(option => ({value: option.value, text: option.textContent, branch: option.dataset.branchId}));
  let reportData = null;
  let visibleData = null;
  let cutoffSelection = null;
  let requestId = 0;
  let pendingRequest = null;

  const chart = new Chart(el('trendChart'), {
    type: 'bar',
    data: {labels: [], datasets: [
      {label: 'Entradas', data: [], backgroundColor: 'rgba(22,163,74,.75)', borderRadius: 4},
      {label: 'Salidas', data: [], backgroundColor: 'rgba(220,38,38,.72)', borderRadius: 4}
    ]},
    options: {
      responsive: true,
      interaction: {mode: 'index', intersect: false},
      scales: {y: {beginAtZero: true, ticks: {precision: 0}}},
      onClick(event, elements, currentChart) {
        const area = currentChart.chartArea;
        if (!reportData || !area || event.x < area.left || event.x > area.right ||
            event.y < area.top || event.y > area.bottom) return;
        // La escala permite seleccionar tambien franjas con cero movimientos.
        const index = currentChart.scales.x.getValueForPixel(event.x);
        applyCutoff(index);
      },
      onHover(event, elements, currentChart) {
        currentChart.canvas.style.cursor = reportData ? 'pointer' : 'default';
      }
    }
  });

  function esc(value) {
    return String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#039;');
  }

  function alertMsg(message) {
    el('alertContainer').innerHTML = message ? `<div class="alert alert-danger">${esc(message)}</div>` : '';
  }

  async function errorText(response) {
    try {
      const detail = (await response.json()).detail;
      return typeof detail === 'string' ? detail : 'Revisá las fechas y los filtros seleccionados.';
    } catch {
      return `HTTP ${response.status}`;
    }
  }

  function params(filters) {
    const source = filters || {
      start_date: el('startDate').value,
      end_date: el('endDate').value,
      branch_id: el('branchSelect').value,
      camera_id: el('cameraSelect').value,
      event_type: el('eventType').value
    };
    const query = new URLSearchParams({start_date: source.start_date, end_date: source.end_date});
    for (const key of ['branch_id', 'camera_id', 'event_type', 'cutoff_date', 'cutoff_hour']) {
      if (source[key] !== null && source[key] !== undefined && source[key] !== '') {
        query.set(key, source[key]);
      }
    }
    return query;
  }

  function filterCameras() {
    const select = el('cameraSelect');
    const previous = select.value;
    select.replaceChildren(new Option('Todas', ''));
    allCameras.filter(camera => !el('branchSelect').value || camera.branch === el('branchSelect').value)
      .forEach(camera => select.add(new Option(camera.text, camera.value)));
    if (Array.from(select.options).some(option => option.value === previous)) select.value = previous;
  }

  function dateLabel(value) {
    return value.split('-').reverse().join('/');
  }

  function cutoffFor(mode, index) {
    if (!reportData || !Number.isInteger(index) || index < 0 || index >= reportData[mode].labels.length) return null;
    if (mode === 'hourly') return {mode, index, cutoff_hour: index};
    const key = reportData[mode].labels[index];
    let end = key;
    if (mode === 'weekly') {
      const day = new Date(`${key}T00:00:00Z`);
      day.setUTCDate(day.getUTCDate() + 6);
      end = day.toISOString().slice(0, 10);
    } else if (mode === 'monthly') {
      const [year, month] = key.split('-').map(Number);
      end = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
    }
    return {mode, index, cutoff_date: end < reportData.filters.end_date ? end : reportData.filters.end_date};
  }

  function drawTrend() {
    if (!reportData) return;
    const mode = el('trendMode').value;
    const series = reportData[mode];
    chart.data.labels = series.labels;
    const selected = cutoffSelection?.mode === mode ? cutoffSelection.index : null;
    for (let dataset = 0; dataset < 2; dataset++) {
      const row = chart.data.datasets[dataset];
      const color = dataset === 0 ? 'rgba(22,163,74,.75)' : 'rgba(220,38,38,.72)';
      row.data = dataset === 0 ? series.in : series.out;
      row.backgroundColor = series.labels.map((_, index) => {
        const included = selected === null || (mode === 'hourly' ? index < selected : index <= selected);
        return included ? color : 'rgba(148,163,184,.3)';
      });
      row.borderColor = series.labels.map((_, index) => index === selected ? '#1d4ed8' : 'transparent');
      row.borderWidth = series.labels.map((_, index) => index === selected ? 2 : 0);
    }
    const select = el('cutoffSelect');
    select.replaceChildren(new Option('Todo el rango', ''));
    series.labels.forEach((label, index) => {
      const cutoff = cutoffFor(mode, index);
      const text = mode === 'hourly' ? label : dateLabel(cutoff.cutoff_date);
      select.add(new Option(text, String(index)));
    });
    select.value = selected === null ? '' : String(selected);
    el('hourlyNote').classList.toggle('d-none', mode !== 'hourly');
    chart.update();
  }

  function renderBranches(rows) {
    el('branchSummary').innerHTML = rows.length ? rows.map(row => `<tr><td class="ps-4">${esc(row.branch_name)}</td><td class="text-success fw-semibold">${row.entries}</td><td class="text-danger fw-semibold">${row.exits}</td><td class="pe-4 fw-semibold">${row.traffic}</td></tr>`).join('') : '<tr><td colspan="4" class="text-center text-secondary py-4">Sin datos</td></tr>';
  }

  function renderDetail(rows) {
    el('detailTable').innerHTML = rows.length ? rows.map(row => `<tr><td class="ps-4">${esc(row.date)}</td><td>${esc(row.time)}</td><td>${esc(row.branch_name)}</td><td>${esc(row.camera_name)}</td><td><span class="badge ${row.event_type === 'IN' ? 'text-bg-success' : 'text-bg-danger'}">${row.event_type}</span></td><td class="pe-4">${row.track_id ?? '-'}</td></tr>`).join('') : '<tr><td colspan="6" class="text-center text-secondary py-4">Sin eventos</td></tr>';
  }

  function renderReport(data) {
    visibleData = data;
    const values = {
      entriesValue: data.totals.entries, exitsValue: data.totals.exits,
      insideValue: data.totals.inside, trafficValue: data.totals.traffic,
      avgDaily: data.insights.average_daily_traffic, avgHour: data.insights.average_active_hour_traffic,
      peakDay: data.insights.peak_day || '-', peakHour: data.insights.peak_hour || '-',
      peakDayTraffic: data.insights.peak_day ? `${data.insights.peak_day_traffic} movimientos` : 'Sin datos',
      peakHourTraffic: data.insights.peak_hour ? `${data.insights.peak_hour_traffic} movimientos` : 'Sin datos'
    };
    Object.entries(values).forEach(([id, value]) => {el(id).textContent = value;});
    const filters = data.filters;
    const range = `${dateLabel(filters.start_date)} → ${dateLabel(filters.cutoff_date || filters.end_date)}`;
    const hour = filters.cutoff_hour;
    const description = hour !== null && hour !== undefined
      ? `Acumulado de 00:00 a ${String(hour).padStart(2, '0')}:00 de cada día · ${range} (hora de Paraguay)`
      : `Acumulado: ${range}`;
    el('rangeLabel').textContent = cutoffSelection ? description : range;
    el('cutoffLabel').textContent = description;
    el('cutoffStatus').classList.toggle('d-none', !cutoffSelection);
    el('cutoffStatus').classList.toggle('d-flex', Boolean(cutoffSelection));
    el('detailNotice').textContent = data.detail_truncated
      ? `Mostrando los últimos ${data.detail.length} eventos; CSV incluye todos los del corte seleccionado.`
      : `${data.detail.length} evento(s) mostrados`;
    renderBranches(data.branches);
    renderDetail(data.detail);
  }

  function setBusy(busy) {
    el('reportLoading').classList.toggle('d-none', !busy);
    document.querySelector('main').setAttribute('aria-busy', String(busy));
  }

  function cancelRequest() {
    requestId++;
    pendingRequest?.abort();
    pendingRequest = null;
    setBusy(false);
  }

  async function requestReport(query) {
    const id = ++requestId;
    pendingRequest?.abort();
    const controller = new AbortController();
    pendingRequest = controller;
    setBusy(true);
    try {
      const response = await fetch(`/api/reports/data?${query}`, {signal: controller.signal});
      if (id !== requestId) return null;
      if (response.status === 401) {location.href = '/login'; return null;}
      if (response.status === 403) {location.href = '/dashboard?forbidden=1'; return null;}
      if (!response.ok) throw new Error(await errorText(response));
      const data = await response.json();
      if (id !== requestId) return null;
      alertMsg('');
      return data;
    } catch (error) {
      if (id === requestId && error.name !== 'AbortError') {
        alertMsg(error.message || 'No se pudo actualizar el reporte.');
      }
      return null;
    } finally {
      if (id === requestId) {pendingRequest = null; setBusy(false);}
    }
  }

  async function load() {
    if (!el('startDate').value || !el('endDate').value) {alertMsg('Seleccioná ambas fechas.'); return;}
    const data = await requestReport(params());
    if (!data) return;
    reportData = data;
    cutoffSelection = null;
    renderReport(data);
    drawTrend();
  }

  async function applyCutoff(index) {
    const selection = cutoffFor(el('trendMode').value, index);
    if (!selection) return;
    const query = params(reportData.filters);
    if (selection.cutoff_hour !== undefined) query.set('cutoff_hour', selection.cutoff_hour);
    if (selection.cutoff_date !== undefined) query.set('cutoff_date', selection.cutoff_date);
    const data = await requestReport(query);
    if (!data) {drawTrend(); return;}
    cutoffSelection = selection;
    renderReport(data);
    drawTrend();
  }

  function clearCutoff() {
    cancelRequest();
    cutoffSelection = null;
    if (reportData) {renderReport(reportData); drawTrend();}
  }

  function localDate(daysBack) {
    const parts = new Intl.DateTimeFormat('en', {
      timeZone: 'America/Asuncion', year: 'numeric', month: '2-digit', day: '2-digit'
    }).formatToParts(new Date());
    const fields = Object.fromEntries(parts.map(part => [part.type, part.value]));
    const day = new Date(Date.UTC(Number(fields.year), Number(fields.month) - 1, Number(fields.day)));
    day.setUTCDate(day.getUTCDate() - daysBack);
    return day.toISOString().slice(0, 10);
  }

  function quickRange(daysBack) {
    el('startDate').value = localDate(daysBack);
    el('endDate').value = localDate(0);
    return load();
  }

  el('todayButton').onclick = () => quickRange(0);
  el('weekButton').onclick = () => quickRange(6);
  el('monthButton').onclick = () => quickRange(29);
  el('searchButton').onclick = load;
  el('exportButton').onclick = () => {location.href = `/api/reports/export.csv?${params(visibleData?.filters)}`;};
  el('branchSelect').onchange = filterCameras;
  el('trendMode').onchange = clearCutoff;
  el('clearCutoffButton').onclick = clearCutoff;
  el('cutoffSelect').onchange = () => el('cutoffSelect').value === ''
    ? clearCutoff() : applyCutoff(Number(el('cutoffSelect').value));
  load();
})();
