import { firebaseConfig as fileFirebaseConfig } from './firebase-config.js';
import { initializeApp, getApps } from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js';
import {
  initializeFirestore,
  getFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
  doc,
  setDoc,
  getDoc,
  getDocs,
  deleteDoc,
  collection
} from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js';

// ============================================================================
// CONSTANTES E FALLBACK DA ESTRUTURA PADRÃO
// ============================================================================
const STORAGE_KEY = 'sesi_cabo_notas_em_v1';
const FB_CONFIG_OVERRIDE_KEY = 'sesi_cabo_fb_config_v1';
const MAX_HISTORY = 50;

const FALLBACK_TEMPLATE = {
  passingScore: 60,
  divideOnlyGradedAxes: true,
  treatEmptyItemsAsZero: false,
  units: [
    { id: 'u1', name: '1ª Unidade' },
    { id: 'u2', name: '2ª Unidade' },
    { id: 'u3', name: '3ª Unidade' }
  ],
  defaultClasses: [
    { serie: '1º ANO', turma: 'A', disciplina: 'Ensino Médio' },
    { serie: '1º ANO', turma: 'B', disciplina: 'Ensino Médio' },
    { serie: '2º ANO', turma: 'A', disciplina: 'Ensino Médio' },
    { serie: '2º ANO', turma: 'B', disciplina: 'Ensino Médio' }
  ],
  defaultAxes: [
    {
      id: 'av1',
      name: '1ª AV',
      weight: 1,
      items: [
        { id: 'av1_portfolio', name: 'Portfólio', weight: 50, mode: 'percent', totalQuestions: 100 },
        { id: 'av1_avalia', name: 'Avalia', weight: 50, mode: 'percent', totalQuestions: 100 }
      ]
    },
    {
      id: 'av2',
      name: '2ª AV',
      weight: 1,
      items: [
        { id: 'av2_projetos', name: 'Projetos', weight: 20, mode: 'decimal', totalQuestions: 10 },
        { id: 'av2_livro', name: 'Livro', weight: 20, mode: 'decimal', totalQuestions: 10 },
        { id: 'av2_fichas', name: 'Fichas', weight: 20, mode: 'decimal', totalQuestions: 10 },
        { id: 'av2_testes', name: 'Testes', weight: 20, mode: 'decimal', totalQuestions: 10 },
        { id: 'av2_comportamento', name: 'Comportamento', weight: 20, mode: 'decimal', totalQuestions: 10 }
      ]
    },
    {
      id: 'av3',
      name: '3ª AV',
      weight: 1,
      items: [
        { id: 'av3_simulado', name: 'Simulado', weight: 100, mode: 'questions', totalQuestions: 35 }
      ]
    }
  ]
};

// ============================================================================
// ESTADO GLOBAL
// ============================================================================
let defaultTemplate = structuredClone(FALLBACK_TEMPLATE);
let state = null;
let undoStack = [];
let redoStack = [];
let db = null;
let firebaseReady = false;
let syncTimer = null;
let hasPendingSync = false;
let deletedClassIds = new Set();
let activeTab = 'grades';
let modalCancelCallback = null;

// ============================================================================
// UTILITÁRIOS
// ============================================================================
const uid = (prefix = 'id') => `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;

function deepClone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function parseLocaleNumber(val) {
  if (val === null || val === undefined) return null;
  const cleaned = String(val).trim().replace(',', '.');
  if (cleaned === '') return null;
  const num = Number(cleaned);
  return Number.isFinite(num) ? num : null;
}

function formatPct(value) {
  if (value === null || value === undefined || Number.isNaN(value)) return '—';
  const rounded = Math.round(value * 10) / 10;
  return `${String(rounded).replace('.', ',')}%`;
}

function formatDec(pctValue) {
  if (pctValue === null || pctValue === undefined || Number.isNaN(pctValue)) return '—';
  const dec = Math.round((pctValue / 10) * 10) / 10;
  return dec.toFixed(1).replace('.', ',');
}

function formatInputDisplay(val) {
  if (val === null || val === undefined || val === '') return '';
  return String(val).replace('.', ',');
}

function getModeLabel(mode, totalQuestions) {
  if (mode === 'percent') return 'Porcentagem (0–100%)';
  if (mode === 'decimal') return 'Decimal (0–10)';
  return `Acertos / ${totalQuestions || 1}q`;
}

function showToast(message, type = 'default') {
  const container = document.getElementById('toastContainer');
  const el = document.createElement('div');
  el.className = `toast ${type !== 'default' ? `toast-${type}` : ''}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    setTimeout(() => el.remove(), 220);
  }, 3200);
}

function setSyncStatus(mode, text) {
  const btn = document.getElementById('syncStatusBtn');
  const label = document.getElementById('syncStatusText');
  btn.className = `sync-pill sync-${mode}`;
  label.textContent = text;
}

// ============================================================================
// CÁLCULOS AVALIATIVOS E CONVERSÃO ENTRE MODOS
// ============================================================================
function calculateItemPercentage(rawValue, item) {
  const num = parseLocaleNumber(rawValue);
  if (num === null) return null;

  if (item.mode === 'percent') {
    return Math.max(0, Math.min(100, num));
  }
  if (item.mode === 'decimal') {
    return Math.max(0, Math.min(100, num * 10));
  }
  if (item.mode === 'questions') {
    const total = Math.max(1, Number(item.totalQuestions) || 1);
    return Math.max(0, Math.min(100, (num / total) * 100));
  }
  return null;
}

function convertValueToMode(rawValue, oldItem, newMode, newTotalQuestions = 20, decimalPlaces = 1) {
  const pct = calculateItemPercentage(rawValue, oldItem);
  if (pct === null) return null;

  const factor = Math.pow(10, decimalPlaces);

  if (newMode === 'decimal') {
    return Math.round((pct / 10) * factor) / factor;
  }
  if (newMode === 'percent') {
    return Math.round(pct * factor) / factor;
  }
  if (newMode === 'questions') {
    const total = Math.max(1, Number(newTotalQuestions) || 1);
    return Math.round((pct / 100) * total);
  }
  return rawValue;
}

function convertClassItemGrades(targetClass, unitId, itemId, oldItem, newMode, newTotalQuestions, decimalPlaces) {
  const unitGrades = targetClass.gradesByUnit?.[unitId];
  if (!unitGrades) return 0;
  let convertedCount = 0;

  for (const studentId of Object.keys(unitGrades)) {
    const raw = unitGrades[studentId]?.[itemId];
    const num = parseLocaleNumber(raw);
    if (num === null) continue;
    unitGrades[studentId][itemId] = convertValueToMode(num, oldItem, newMode, newTotalQuestions, decimalPlaces);
    convertedCount++;
  }
  return convertedCount;
}

function calculateAxisAverage(studentGrades, axis, treatEmptyAsZero) {
  if (!axis.items || axis.items.length === 0) return null;

  let weightedSum = 0;
  let weightTotal = 0;
  let hasAnyGrade = false;

  for (const item of axis.items) {
    const raw = studentGrades ? studentGrades[item.id] : null;
    const pct = calculateItemPercentage(raw, item);
    const w = Math.max(0, Number(item.weight) || 0);

    if (pct !== null) {
      hasAnyGrade = true;
      weightedSum += pct * (w > 0 ? w : 1);
      weightTotal += (w > 0 ? w : 1);
    } else if (treatEmptyAsZero) {
      weightTotal += (w > 0 ? w : 1);
    }
  }

  if (!hasAnyGrade) return null;
  if (weightTotal === 0) return null;
  return weightedSum / weightTotal;
}

function calculateStudentSummary(cls, unitId, studentId) {
  const axes = getAxesForUnit(cls, unitId);
  const unitGrades = (cls.gradesByUnit && cls.gradesByUnit[unitId]) || {};
  const studentGrades = unitGrades[studentId] || {};
  const treatEmpty = !!state.settings.treatEmptyItemsAsZero;
  const divideOnlyGraded = !!state.settings.divideOnlyGradedAxes;

  const axisResults = {};
  let totalWeighted = 0;
  let totalWeights = 0;
  let gradedAxesCount = 0;

  for (const axis of axes) {
    const avg = calculateAxisAverage(studentGrades, axis, treatEmpty);
    axisResults[axis.id] = avg;
    const axisWeight = Math.max(0.01, Number(axis.weight) || 1);

    if (avg !== null) {
      gradedAxesCount++;
      totalWeighted += avg * axisWeight;
      totalWeights += axisWeight;
    } else if (!divideOnlyGraded) {
      totalWeights += axisWeight;
    }
  }

  const finalAvg = gradedAxesCount > 0 && totalWeights > 0
    ? totalWeighted / totalWeights
    : null;

  const passing = Number(state.settings.passingScore) || 60;
  let status = 'pending';
  if (finalAvg !== null) {
    status = finalAvg >= passing ? 'passed' : 'failed';
  }

  return { axisResults, finalAvg, status, gradedAxesCount };
}

// ============================================================================
// ESTRUTURA E ESTADO INICIAL
// ============================================================================
async function loadDefaultTemplate() {
  try {
    const res = await fetch('./estrutura-padrao.json', { cache: 'no-store' });
    if (res.ok) {
      defaultTemplate = await res.json();
    }
  } catch {
    defaultTemplate = deepClone(FALLBACK_TEMPLATE);
  }
}

function createInitialState() {
  const now = Date.now();
  const classes = defaultTemplate.defaultClasses.map((c, idx) => ({
    id: `turma_${idx + 1}_${c.serie.replace(/\W+/g, '').toLowerCase()}_${c.turma.toLowerCase()}`,
    serie: c.serie,
    turma: c.turma,
    disciplina: c.disciplina || '',
    students: [],
    axesByUnit: {},
    gradesByUnit: {},
    updatedAt: now
  }));

  return {
    version: 1,
    updatedAt: now,
    settings: {
      passingScore: defaultTemplate.passingScore ?? 60,
      divideOnlyGradedAxes: defaultTemplate.divideOnlyGradedAxes ?? true,
      treatEmptyItemsAsZero: defaultTemplate.treatEmptyItemsAsZero ?? false
    },
    units: deepClone(defaultTemplate.units),
    classes,
    selectedClassId: classes[0]?.id || null,
    selectedUnitId: defaultTemplate.units[0]?.id || 'u1'
  };
}

function getCurrentClass() {
  if (!state.classes.length) return null;
  let cls = state.classes.find(c => c.id === state.selectedClassId);
  if (!cls) {
    cls = state.classes[0];
    state.selectedClassId = cls.id;
  }
  return cls;
}

function getAxesForUnit(cls, unitId) {
  if (!cls.axesByUnit) cls.axesByUnit = {};
  if (!cls.axesByUnit[unitId]) {
    cls.axesByUnit[unitId] = deepClone(defaultTemplate.defaultAxes);
  }
  return cls.axesByUnit[unitId];
}

function ensureGradeSlot(cls, unitId, studentId) {
  if (!cls.gradesByUnit) cls.gradesByUnit = {};
  if (!cls.gradesByUnit[unitId]) cls.gradesByUnit[unitId] = {};
  if (!cls.gradesByUnit[unitId][studentId]) cls.gradesByUnit[unitId][studentId] = {};
  return cls.gradesByUnit[unitId][studentId];
}

// ============================================================================
// HISTÓRICO UNDO / REDO (DESFAZER E REFAZER)
// ============================================================================
function recordUndo(label) {
  undoStack.push({
    label,
    time: new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
    snapshot: deepClone(state)
  });
  if (undoStack.length > MAX_HISTORY) undoStack.shift();
  redoStack = [];
  updateHistoryButtons();
}

function undoAction() {
  if (!undoStack.length) return;
  const entry = undoStack.pop();
  redoStack.push({
    label: entry.label,
    time: new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
    snapshot: deepClone(state)
  });
  state = entry.snapshot;
  state.updatedAt = Date.now();
  state.classes.forEach(c => { c.updatedAt = Date.now(); });
  deletedClassIds.clear();
  updateHistoryButtons();
  saveLocal();
  scheduleCloudSync(true);
  renderAll();
  showToast(`Desfeito: ${entry.label}`, 'warn');
}

function redoAction() {
  if (!redoStack.length) return;
  const entry = redoStack.pop();
  undoStack.push({
    label: entry.label,
    time: new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
    snapshot: deepClone(state)
  });
  state = entry.snapshot;
  state.updatedAt = Date.now();
  state.classes.forEach(c => { c.updatedAt = Date.now(); });
  updateHistoryButtons();
  saveLocal();
  scheduleCloudSync(true);
  renderAll();
  showToast(`Refeito: ${entry.label}`, 'success');
}

function updateHistoryButtons() {
  const btnUndo = document.getElementById('btnUndo');
  const btnRedo = document.getElementById('btnRedo');
  btnUndo.disabled = undoStack.length === 0;
  btnRedo.disabled = redoStack.length === 0;
  document.getElementById('undoCount').textContent = undoStack.length ? `(${undoStack.length})` : '';
  document.getElementById('redoCount').textContent = redoStack.length ? `(${redoStack.length})` : '';
}

// ============================================================================
// PERSISTÊNCIA LOCAL + FIREBASE FIRESTORE (ZERO PERDA DE DADOS)
// ============================================================================
function saveLocal() {
  try {
    state.updatedAt = Date.now();
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch (err) {
    console.error('Erro ao salvar localmente:', err);
    showToast('Atenção: espaço local do navegador cheio. Faça um Backup JSON!', 'error');
  }
}

function loadLocal() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && Array.isArray(parsed.classes)) return parsed;
  } catch (err) {
    console.error('Erro ao ler cache local:', err);
  }
  return null;
}

function getEffectiveFirebaseConfig() {
  try {
    const override = localStorage.getItem(FB_CONFIG_OVERRIDE_KEY);
    if (override) {
      const parsed = JSON.parse(override);
      if (parsed && parsed.apiKey && parsed.projectId) return parsed;
    }
  } catch { /* ignora */ }
  return fileFirebaseConfig;
}

function isFirebaseConfigured(cfg) {
  return !!(
    cfg &&
    cfg.apiKey &&
    cfg.projectId &&
    !String(cfg.apiKey).includes('COLE_SUA') &&
    !String(cfg.projectId).includes('SEU_PROJECT')
  );
}

async function initFirebase() {
  const cfg = getEffectiveFirebaseConfig();
  if (!isFirebaseConfigured(cfg)) {
    firebaseReady = false;
    setSyncStatus('local', 'Modo Local • Configure o Firebase');
    return;
  }

  try {
    setSyncStatus('saving', 'Conectando ao Firebase...');
    const app = getApps().length ? getApps()[0] : initializeApp(cfg);
    try {
      db = initializeFirestore(app, {
        localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() })
      });
    } catch {
      db = getFirestore(app);
    }
    firebaseReady = true;
    await pullAndMergeFromCloud();
  } catch (err) {
    console.error('Falha ao conectar Firebase:', err);
    firebaseReady = false;
    setSyncStatus('error', 'Erro Firebase • Dados seguros localmente');
  }
}

async function pullAndMergeFromCloud() {
  if (!firebaseReady || !db) return;

  try {
    const metaSnap = await getDoc(doc(db, 'sesi_cabo_em_meta', 'global'));
    const classesSnap = await getDocs(collection(db, 'sesi_cabo_em_classes'));

    const cloudClasses = [];
    classesSnap.forEach(d => cloudClasses.push(d.data()));

    if (cloudClasses.length === 0 && !metaSnap.exists()) {
      await pushAllToCloud();
      return;
    }

    const localMap = new Map(state.classes.map(c => [c.id, c]));
    const mergedMap = new Map();

    for (const cc of cloudClasses) {
      const lc = localMap.get(cc.id);
      if (!lc || (cc.updatedAt || 0) >= (lc.updatedAt || 0)) {
        mergedMap.set(cc.id, cc);
      } else {
        mergedMap.set(lc.id, lc);
      }
    }

    for (const lc of state.classes) {
      if (!mergedMap.has(lc.id)) {
        const hasContent = (lc.students && lc.students.length > 0) ||
          (lc.gradesByUnit && Object.keys(lc.gradesByUnit).length > 0);
        if (hasContent || cloudClasses.length === 0) {
          mergedMap.set(lc.id, lc);
        }
      }
    }

    if (metaSnap.exists()) {
      const meta = metaSnap.data();
      if ((meta.updatedAt || 0) >= (state.updatedAt || 0)) {
        if (meta.settings) state.settings = { ...state.settings, ...meta.settings };
        if (Array.isArray(meta.units) && meta.units.length) state.units = meta.units;
      }
    }

    state.classes = Array.from(mergedMap.values()).sort((a, b) =>
      `${a.serie} ${a.turma}`.localeCompare(`${b.serie} ${b.turma}`, 'pt-BR')
    );

    if (!state.classes.some(c => c.id === state.selectedClassId)) {
      state.selectedClassId = state.classes[0]?.id || null;
    }

    saveLocal();
    await pushAllToCloud();
    renderAll();
  } catch (err) {
    console.error('Erro ao sincronizar com Firestore:', err);
    if (String(err.message).includes('permission')) {
      setSyncStatus('error', 'Sem permissão no Firestore (ver regras)');
      showToast('Erro de permissão no Firebase. Verifique as regras do Firestore.', 'error');
    } else {
      setSyncStatus('local', 'Offline • Salvo no navegador');
    }
  }
}

function scheduleCloudSync(immediate = false) {
  saveLocal();
  if (!firebaseReady) {
    setSyncStatus('local', 'Salvo Localmente (sem Firebase)');
    return;
  }

  hasPendingSync = true;
  setSyncStatus('saving', 'Salvando na nuvem...');

  if (syncTimer) clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    pushAllToCloud();
  }, immediate ? 80 : 700);
}

async function pushAllToCloud() {
  if (!firebaseReady || !db) return;
  try {
    setSyncStatus('saving', 'Sincronizando Firebase...');

    await setDoc(doc(db, 'sesi_cabo_em_meta', 'global'), {
      settings: state.settings,
      units: state.units,
      updatedAt: state.updatedAt || Date.now()
    });

    const writes = state.classes.map(cls =>
      setDoc(doc(db, 'sesi_cabo_em_classes', cls.id), {
        ...cls,
        updatedAt: cls.updatedAt || Date.now()
      })
    );

    const deletes = Array.from(deletedClassIds).map(id =>
      deleteDoc(doc(db, 'sesi_cabo_em_classes', id))
    );

    await Promise.all([...writes, ...deletes]);
    deletedClassIds.clear();
    hasPendingSync = false;

    const hora = new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    setSyncStatus('saved', `Salvo na nuvem • ${hora}`);
  } catch (err) {
    console.error('Erro ao gravar no Firestore:', err);
    hasPendingSync = true;
    setSyncStatus('error', 'Falha na nuvem • Salvo localmente');
  }
}

window.addEventListener('beforeunload', (e) => {
  if (hasPendingSync && firebaseReady) {
    e.preventDefault();
    e.returnValue = 'Ainda existem notas sendo sincronizadas com o Firebase. Aguarde um segundo.';
  }
});

// ============================================================================
// RENDERIZAÇÃO GERAL
// ============================================================================
function renderAll() {
  renderSelectors();
  renderKPIs();
  renderGradeTable();
  renderAxesEditor();
  renderClassesTab();
  updateHistoryButtons();
  document.getElementById('headerPassingScore').textContent = `${state.settings.passingScore}%`;
  document.querySelectorAll('.passing-ref').forEach(el => {
    el.textContent = `${state.settings.passingScore}%`;
  });
}

function renderSelectors() {
  const selectClass = document.getElementById('selectClass');
  const selectUnit = document.getElementById('selectUnit');

  selectClass.innerHTML = state.classes.length
    ? state.classes.map(c =>
        `<option value="${escapeHtml(c.id)}" ${c.id === state.selectedClassId ? 'selected' : ''}>
          ${escapeHtml(c.serie)} — Turma ${escapeHtml(c.turma)}${c.disciplina ? ` (${escapeHtml(c.disciplina)})` : ''}
        </option>`
      ).join('')
    : '<option value="">Nenhuma turma cadastrada</option>';

  selectUnit.innerHTML = state.units.map(u =>
    `<option value="${escapeHtml(u.id)}" ${u.id === state.selectedUnitId ? 'selected' : ''}>${escapeHtml(u.name)}</option>`
  ).join('');
}

function renderKPIs() {
  const cls = getCurrentClass();
  const unitId = state.selectedUnitId;

  if (!cls || !cls.students.length) {
    document.getElementById('kpiTotal').textContent = '0';
    document.getElementById('kpiAvg').textContent = '—';
    document.getElementById('kpiPassed').textContent = '0';
    document.getElementById('kpiFailed').textContent = '0';
    return;
  }

  let passed = 0;
  let failed = 0;
  let sumAvg = 0;
  let countWithAvg = 0;

  for (const st of cls.students) {
    const res = calculateStudentSummary(cls, unitId, st.id);
    if (res.finalAvg !== null) {
      sumAvg += res.finalAvg;
      countWithAvg++;
      if (res.status === 'passed') passed++;
      else if (res.status === 'failed') failed++;
    }
  }

  const classAvg = countWithAvg ? sumAvg / countWithAvg : null;
  document.getElementById('kpiTotal').textContent = String(cls.students.length);
  document.getElementById('kpiAvg').textContent = classAvg !== null
    ? `${formatPct(classAvg)} (${formatDec(classAvg)})`
    : '—';
  document.getElementById('kpiPassed').textContent = `${passed} ${countWithAvg ? `(${Math.round((passed / countWithAvg) * 100)}%)` : ''}`;
  document.getElementById('kpiFailed').textContent = `${failed} ${countWithAvg ? `(${Math.round((failed / countWithAvg) * 100)}%)` : ''}`;
}

// ============================================================================
// ABA 1: PLANILHA DE NOTAS (COM MÉDIA EM % E EQUIVALENTE DECIMAL 0-10)
// ============================================================================
function renderGradeTable() {
  const wrapper = document.getElementById('gradeTableWrapper');
  const cls = getCurrentClass();

  if (!cls) {
    wrapper.innerHTML = `
      <div class="empty-state">
        <h3>Nenhuma turma criada</h3>
        <p>Vá em <strong>Turmas & Alunos</strong> para criar suas turmas do 1º e 2º Ano.</p>
      </div>`;
    return;
  }

  if (!cls.students.length) {
    wrapper.innerHTML = `
      <div class="empty-state">
        <h3>${escapeHtml(cls.serie)} — Turma ${escapeHtml(cls.turma)} ainda não tem alunos</h3>
        <p>Cadastre os alunos individualmente ou cole a lista inteira da turma de uma só vez.</p>
        <button class="btn btn-primary" data-action="open-bulk-students">📋 Colar Lista de Alunos</button>
      </div>`;
    return;
  }

  const unitId = state.selectedUnitId;
  const axes = getAxesForUnit(cls, unitId);
  const query = document.getElementById('searchStudent').value.trim().toLowerCase();
  const statusFilter = document.getElementById('filterStatus').value;

  const filteredStudents = cls.students.filter(st => {
    const matchName = st.name.toLowerCase().includes(query);
    if (!matchName) return false;
    if (statusFilter === 'all') return true;
    const summary = calculateStudentSummary(cls, unitId, st.id);
    return summary.status === statusFilter;
  });

  // Cabeçalho nível 1: cada eixo agora abriga itens + Média (%) + Nota (0–10)
  let groupHeaders = `<th rowspan="2" class="sticky-col">Aluno (${filteredStudents.length})</th>`;
  axes.forEach((axis, idx) => {
    const colspan = Math.max(1, axis.items.length) + 2;
    groupHeaders += `<th colspan="${colspan}" class="axis-color-${idx % 4}">${escapeHtml(axis.name)}</th>`;
  });
  groupHeaders += `
    <th rowspan="2">Média Final<br>(%)</th>
    <th rowspan="2" class="final-dec-header">Média Final<br>(0–10)</th>
    <th rowspan="2">Situação</th>
    <th rowspan="2">Ações</th>
  `;

  // Cabeçalho nível 2: instrumentos + subtotal % + equivalente decimal
  let itemHeaders = '';
  axes.forEach(axis => {
    axis.items.forEach(item => {
      let modeBadge = '';
      if (item.mode === 'percent') {
        modeBadge = `<span class="mode-badge mode-percent">0–100% • Peso ${item.weight}%</span>`;
      } else if (item.mode === 'decimal') {
        modeBadge = `<span class="mode-badge mode-decimal">Nota 0–10 • Peso ${item.weight}%</span>`;
      } else {
        modeBadge = `<span class="mode-badge mode-questions" data-action="quick-edit-questions" data-axis-id="${escapeHtml(axis.id)}" data-item-id="${escapeHtml(item.id)}" title="Clique para alterar o total de questões">Acertos / ${item.totalQuestions}q ✏️</span>`;
      }
      itemHeaders += `
        <th>
          <div>${escapeHtml(item.name)}</div>
          <div class="item-meta">${modeBadge}</div>
        </th>`;
    });
    itemHeaders += `
      <th class="av-subtotal-col">Média<br>${escapeHtml(axis.name)} (%)</th>
      <th class="av-decimal-col">Nota<br>${escapeHtml(axis.name)} (0–10)</th>
    `;
  });

  const passing = Number(state.settings.passingScore) || 60;
  let bodyRows = '';

  filteredStudents.forEach((student, rowIndex) => {
    const unitGrades = (cls.gradesByUnit && cls.gradesByUnit[unitId]) || {};
    const studentGrades = unitGrades[student.id] || {};
    const summary = calculateStudentSummary(cls, unitId, student.id);

    let cells = `
      <td class="sticky-col">
        <div class="student-cell">
          <div class="student-name-wrap">
            <span class="student-index">${rowIndex + 1}.</span>
            <span class="student-name" title="${escapeHtml(student.name)}">${escapeHtml(student.name)}</span>
          </div>
        </div>
      </td>`;

    axes.forEach(axis => {
      axis.items.forEach(item => {
        const raw = studentGrades[item.id];
        const pct = calculateItemPercentage(raw, item);
        const placeholder = item.mode === 'percent' ? '%' : item.mode === 'decimal' ? '0-10' : `0-${item.totalQuestions}`;
        const chipClass = pct === null ? 'chip-empty' : (pct >= passing ? 'chip-pass' : 'chip-fail');
        const showChip = item.mode !== 'percent';

        cells += `
          <td>
            <div class="grade-input-wrap">
              <input
                type="text"
                inputmode="decimal"
                class="grade-input ${raw !== null && raw !== undefined && raw !== '' ? 'has-value' : ''}"
                value="${escapeHtml(formatInputDisplay(raw))}"
                placeholder="${placeholder}"
                data-grade-input="1"
                data-student-id="${escapeHtml(student.id)}"
                data-axis-id="${escapeHtml(axis.id)}"
                data-item-id="${escapeHtml(item.id)}"
                data-col-key="${escapeHtml(axis.id)}__${escapeHtml(item.id)}"
                data-row-idx="${rowIndex}"
              />
              ${showChip ? `<span class="calc-chip ${chipClass}" data-chip="${escapeHtml(student.id)}__${escapeHtml(item.id)}">${formatPct(pct)}</span>` : ''}
            </div>
          </td>`;
      });

      const avAvg = summary.axisResults[axis.id];
      const avColor = avAvg === null ? 'color: #94a3b8' : (avAvg >= passing ? 'color: var(--green)' : 'color: var(--red)');
      const avDecClass = avAvg === null ? 'dec-empty' : (avAvg >= passing ? 'dec-pass' : 'dec-fail');

      cells += `
        <td class="av-subtotal-col" data-axis-avg="${escapeHtml(student.id)}__${escapeHtml(axis.id)}" style="${avColor}">${formatPct(avAvg)}</td>
        <td class="av-decimal-col" data-axis-dec="${escapeHtml(student.id)}__${escapeHtml(axis.id)}">
          <span class="dec-pill ${avDecClass}">${formatDec(avAvg)}</span>
        </td>`;
    });

    const finalColor = summary.finalAvg === null ? 'color: #94a3b8' : (summary.finalAvg >= passing ? 'color: var(--green)' : 'color: var(--red)');
    const finalDecClass = summary.finalAvg === null ? 'dec-empty' : (summary.finalAvg >= passing ? 'dec-pass' : 'dec-fail');
    const statusHtml = getStatusBadgeHtml(summary.status);

    cells += `
      <td class="final-avg-col" data-final-avg="${escapeHtml(student.id)}" style="${finalColor}">${formatPct(summary.finalAvg)}</td>
      <td class="final-dec-col" data-final-dec="${escapeHtml(student.id)}">
        <span class="dec-pill dec-pill-final ${finalDecClass}">${formatDec(summary.finalAvg)}</span>
      </td>
      <td style="text-align:center" data-status-cell="${escapeHtml(student.id)}">${statusHtml}</td>
      <td>
        <div class="row-actions">
          <button class="btn btn-xs btn-outline" data-action="edit-student" data-student-id="${escapeHtml(student.id)}" title="Renomear aluno">✏️</button>
          <button class="btn btn-xs btn-danger-soft" data-action="clear-student-grades" data-student-id="${escapeHtml(student.id)}" title="Apagar notas deste aluno na unidade">🧹</button>
          <button class="btn btn-xs btn-danger-soft" data-action="delete-student" data-student-id="${escapeHtml(student.id)}" title="Excluir aluno">🗑️</button>
        </div>
      </td>`;

    bodyRows += `<tr data-student-row="${escapeHtml(student.id)}">${cells}</tr>`;
  });

  wrapper.innerHTML = `
    <table class="grade-table">
      <thead>
        <tr class="axis-group-row">${groupHeaders}</tr>
        <tr class="item-header-row">${itemHeaders}</tr>
      </thead>
      <tbody>${bodyRows}</tbody>
    </table>`;
}

function getStatusBadgeHtml(status) {
  if (status === 'passed') return `<span class="status-badge status-pass">✓ Na Média</span>`;
  if (status === 'failed') return `<span class="status-badge status-fail">⚠ Abaixo</span>`;
  return `<span class="status-badge status-pending">• Pendente</span>`;
}

function updateRowCalculationsDOM(studentId, itemId, rawVal) {
  const cls = getCurrentClass();
  const unitId = state.selectedUnitId;
  const axes = getAxesForUnit(cls, unitId);
  const passing = Number(state.settings.passingScore) || 60;

  for (const axis of axes) {
    const item = axis.items.find(i => i.id === itemId);
    if (item) {
      const chip = document.querySelector(`[data-chip="${CSS.escape(studentId)}__${CSS.escape(itemId)}"]`);
      if (chip) {
        const pct = calculateItemPercentage(rawVal, item);
        chip.textContent = formatPct(pct);
        chip.className = `calc-chip ${pct === null ? 'chip-empty' : (pct >= passing ? 'chip-pass' : 'chip-fail')}`;
      }
      break;
    }
  }

  const summary = calculateStudentSummary(cls, unitId, studentId);
  axes.forEach(axis => {
    const avg = summary.axisResults[axis.id];
    const tdAvg = document.querySelector(`[data-axis-avg="${CSS.escape(studentId)}__${CSS.escape(axis.id)}"]`);
    if (tdAvg) {
      tdAvg.textContent = formatPct(avg);
      tdAvg.style.color = avg === null ? '#94a3b8' : (avg >= passing ? 'var(--green)' : 'var(--red)');
    }

    const tdDec = document.querySelector(`[data-axis-dec="${CSS.escape(studentId)}__${CSS.escape(axis.id)}"]`);
    if (tdDec) {
      const decClass = avg === null ? 'dec-empty' : (avg >= passing ? 'dec-pass' : 'dec-fail');
      tdDec.innerHTML = `<span class="dec-pill ${decClass}">${formatDec(avg)}</span>`;
    }
  });

  const finalTd = document.querySelector(`[data-final-avg="${CSS.escape(studentId)}"]`);
  if (finalTd) {
    finalTd.textContent = formatPct(summary.finalAvg);
    finalTd.style.color = summary.finalAvg === null ? '#94a3b8' : (summary.finalAvg >= passing ? 'var(--green)' : 'var(--red)');
  }

  const finalDecTd = document.querySelector(`[data-final-dec="${CSS.escape(studentId)}"]`);
  if (finalDecTd) {
    const finalDecClass = summary.finalAvg === null ? 'dec-empty' : (summary.finalAvg >= passing ? 'dec-pass' : 'dec-fail');
    finalDecTd.innerHTML = `<span class="dec-pill dec-pill-final ${finalDecClass}">${formatDec(summary.finalAvg)}</span>`;
  }

  const statusTd = document.querySelector(`[data-status-cell="${CSS.escape(studentId)}"]`);
  if (statusTd) statusTd.innerHTML = getStatusBadgeHtml(summary.status);

  renderKPIs();
}

// ============================================================================
// ABA 2: EDITOR DE AVALIAÇÕES E CÁLCULO
// ============================================================================
function renderAxesEditor() {
  const cls = getCurrentClass();
  const container = document.getElementById('axesContainer');
  const titleEl = document.getElementById('axesClassTitle');

  document.getElementById('settingPassingScore').value = state.settings.passingScore;
  document.getElementById('settingDivideOnlyGraded').checked = !!state.settings.divideOnlyGradedAxes;
  document.getElementById('settingEmptyAsZero').checked = !!state.settings.treatEmptyItemsAsZero;

  if (!cls) {
    titleEl.textContent = 'Sem turma';
    container.innerHTML = '<div class="empty-state"><p>Crie uma turma primeiro.</p></div>';
    return;
  }

  const unit = state.units.find(u => u.id === state.selectedUnitId);
  titleEl.textContent = `${cls.serie} ${cls.turma} • ${unit ? unit.name : ''}`;
  const axes = getAxesForUnit(cls, state.selectedUnitId);

  container.innerHTML = axes.map(axis => {
    const sumWeights = axis.items.reduce((acc, it) => acc + (Number(it.weight) || 0), 0);
    const weightClass = Math.round(sumWeights) === 100 ? 'weight-sum-ok' : 'weight-sum-warn';

    const itemsHtml = axis.items.map(item => `
      <div class="eval-item-row">
        <div class="eval-item-top">
          <input type="text" value="${escapeHtml(item.name)}" data-axis-edit="item-name" data-axis-id="${escapeHtml(axis.id)}" data-item-id="${escapeHtml(item.id)}" placeholder="Nome da avaliação" />
          <button class="btn btn-xs btn-danger-soft" data-action="delete-eval-item" data-axis-id="${escapeHtml(axis.id)}" data-item-id="${escapeHtml(item.id)}" title="Remover avaliação">🗑️</button>
        </div>
        <div class="eval-item-bottom">
          <label>
            Cálculo:
            <select data-axis-edit="item-mode" data-axis-id="${escapeHtml(axis.id)}" data-item-id="${escapeHtml(item.id)}">
              <option value="percent" ${item.mode === 'percent' ? 'selected' : ''}>Porcentagem (0–100%)</option>
              <option value="decimal" ${item.mode === 'decimal' ? 'selected' : ''}>Decimal (0–10)</option>
              <option value="questions" ${item.mode === 'questions' ? 'selected' : ''}>Acertos / Questões</option>
            </select>
          </label>
          <label>
            Peso (%):
            <input type="number" min="0" max="1000" step="1" value="${item.weight}" data-axis-edit="item-weight" data-axis-id="${escapeHtml(axis.id)}" data-item-id="${escapeHtml(item.id)}" />
          </label>
          ${item.mode === 'questions' ? `
            <label>
              Nº Questões:
              <input type="number" min="1" max="500" step="1" value="${item.totalQuestions}" data-axis-edit="item-questions" data-axis-id="${escapeHtml(axis.id)}" data-item-id="${escapeHtml(item.id)}" />
            </label>
          ` : ''}
        </div>
      </div>
    `).join('');

    return `
      <div class="axis-card">
        <div class="axis-card-head">
          <div class="axis-title-inputs">
            <input type="text" class="axis-name-input" value="${escapeHtml(axis.name)}" data-axis-edit="axis-name" data-axis-id="${escapeHtml(axis.id)}" />
            <label class="axis-weight-label">
              Peso eixo:
              <input type="number" class="axis-weight-input" min="0.1" step="0.5" value="${axis.weight}" data-axis-edit="axis-weight" data-axis-id="${escapeHtml(axis.id)}" />
            </label>
          </div>
          <button class="btn btn-xs btn-danger-soft" data-action="delete-axis" data-axis-id="${escapeHtml(axis.id)}" title="Excluir eixo inteiro">Excluir</button>
        </div>
        <div class="axis-items-list">
          ${itemsHtml || '<p style="font-size:0.82rem;color:var(--text-muted)">Nenhuma avaliação neste eixo.</p>'}
        </div>
        <div class="axis-card-foot">
          <span class="${weightClass}">Soma dos pesos: ${sumWeights}%</span>
          <button class="btn btn-xs btn-primary-soft" data-action="add-eval-item" data-axis-id="${escapeHtml(axis.id)}">+ Adicionar Avaliação</button>
        </div>
      </div>`;
  }).join('');
}

// ============================================================================
// ABA 3: TURMAS E ALUNOS
// ============================================================================
function renderClassesTab() {
  const listEl = document.getElementById('classesList');
  const rosterEl = document.getElementById('studentsRoster');
  const current = getCurrentClass();

  if (!state.classes.length) {
    listEl.innerHTML = '<div class="empty-state"><p>Nenhuma turma cadastrada.</p></div>';
  } else {
    listEl.innerHTML = state.classes.map(c => `
      <div class="class-item ${current && c.id === current.id ? 'active' : ''}" data-action="select-class-card" data-class-id="${escapeHtml(c.id)}">
        <div class="class-item-info">
          <strong>${escapeHtml(c.serie)} — Turma ${escapeHtml(c.turma)}</strong>
          <small>${c.students.length} aluno(s)${c.disciplina ? ` • ${escapeHtml(c.disciplina)}` : ''}</small>
        </div>
        <div class="row-actions">
          <button class="btn btn-xs btn-outline" data-action="edit-class" data-class-id="${escapeHtml(c.id)}" title="Editar/Renomear série ou turma">✏️</button>
          <button class="btn btn-xs btn-danger-soft" data-action="delete-class" data-class-id="${escapeHtml(c.id)}" title="Excluir turma">🗑️</button>
        </div>
      </div>
    `).join('');
  }

  if (!current) {
    document.getElementById('rosterTitle').textContent = 'Selecione uma turma';
    document.getElementById('rosterSubtitle').textContent = '';
    rosterEl.innerHTML = '<div class="empty-state"><p>Crie ou selecione uma turma ao lado.</p></div>';
    return;
  }

  document.getElementById('rosterTitle').textContent = `${current.serie} — Turma ${current.turma}`;
  document.getElementById('rosterSubtitle').textContent = `${current.students.length} aluno(s) matriculado(s) nesta turma.`;

  if (!current.students.length) {
    rosterEl.innerHTML = `
      <div class="empty-state">
        <h3>Nenhum aluno nesta turma</h3>
        <p>Adicione um por um ou cole a lista completa de nomes.</p>
      </div>`;
    return;
  }

  rosterEl.innerHTML = current.students.map((st, idx) => `
    <div class="roster-row">
      <div class="roster-row-left">
        <span class="roster-num">${idx + 1}</span>
        <strong>${escapeHtml(st.name)}</strong>
      </div>
      <div class="row-actions">
        <button class="btn btn-xs btn-outline" data-action="edit-student" data-student-id="${escapeHtml(st.id)}">✏️ Renomear</button>
        <button class="btn btn-xs btn-danger-soft" data-action="delete-student" data-student-id="${escapeHtml(st.id)}">🗑️ Excluir</button>
      </div>
    </div>
  `).join('');
}

// ============================================================================
// MODAIS (INCLUINDO CONVERSOR AUTOMÁTICO DE NOTAS)
// ============================================================================
function openModal({ title, bodyHtml, footerHtml, onCancel = null }) {
  modalCancelCallback = onCancel;
  document.getElementById('modalTitle').textContent = title;
  document.getElementById('modalBody').innerHTML = bodyHtml;
  document.getElementById('modalFooter').innerHTML = footerHtml;
  document.getElementById('modalOverlay').classList.remove('hidden');
}

function closeModal(runCancel = true) {
  document.getElementById('modalOverlay').classList.add('hidden');
  if (runCancel && typeof modalCancelCallback === 'function') {
    const cb = modalCancelCallback;
    modalCancelCallback = null;
    cb();
  } else {
    modalCancelCallback = null;
  }
}

function openModeConversionModal({ cls, unitId, axis, item, newMode }) {
  const oldItemSnapshot = deepClone(item);
  const unitGrades = cls.gradesByUnit?.[unitId] || {};

  const gradedStudents = cls.students
    .map(st => ({ student: st, raw: parseLocaleNumber(unitGrades[st.id]?.[item.id]) }))
    .filter(entry => entry.raw !== null);

  const otherMatchingClasses = state.classes.filter(c => {
    if (c.id === cls.id) return false;
    const cAxes = getAxesForUnit(c, unitId);
    const matchItem = cAxes.flatMap(a => a.items).find(i => i.id === item.id);
    return matchItem && matchItem.mode === oldItemSnapshot.mode;
  });

  const oldLabel = getModeLabel(oldItemSnapshot.mode, oldItemSnapshot.totalQuestions);
  const newLabel = getModeLabel(newMode, oldItemSnapshot.totalQuestions || 20);

  openModal({
    title: `Converter notas de "${item.name}"`,
    onCancel: () => {
      renderAxesEditor();
    },
    bodyHtml: `
      <p style="font-size:0.86rem;color:var(--text)">
        Existem <strong>${gradedStudents.length} nota(s) já lançada(s)</strong> em <strong>${escapeHtml(cls.serie)} ${escapeHtml(cls.turma)}</strong> no formato <strong>${escapeHtml(oldLabel)}</strong>.
        Deseja converter esses valores automaticamente para <strong>${escapeHtml(newLabel)}</strong>?
      </p>

      ${newMode === 'questions' ? `
        <div class="form-group">
          <label>Total de questões da prova no novo modo</label>
          <input type="number" id="mConvTotalQ" class="form-input" min="1" max="500" value="${oldItemSnapshot.totalQuestions || 20}" />
        </div>
      ` : `
        <div class="form-group">
          <label>Arredondamento da conversão</label>
          <select id="mConvDecimals" class="form-input">
            <option value="1" selected>1 casa decimal (ex: 6,4 — padrão escolar)</option>
            <option value="2">2 casas decimais (ex: 6,36 — mantém a % idêntica)</option>
          </select>
        </div>
      `}

      <div style="background:var(--surface-alt);border:1px solid var(--border);border-radius:10px;padding:12px;">
        <div style="font-size:0.76rem;font-weight:800;color:var(--text-muted);text-transform:uppercase;margin-bottom:8px;">
          Prévia da conversão (${Math.min(5, gradedStudents.length)} de ${gradedStudents.length} alunos)
        </div>
        <div id="mConvPreviewList" style="display:flex;flex-direction:column;gap:6px;font-size:0.84rem;"></div>
      </div>

      ${otherMatchingClasses.length > 0 ? `
        <label class="setting-toggle">
          <input type="checkbox" id="mConvAllClasses" />
          <div>
            <strong>Converter e aplicar também em mais ${otherMatchingClasses.length} turma(s)</strong>
            <small>Converte automaticamente as notas de "${escapeHtml(item.name)}" nas outras turmas que ainda estão em ${escapeHtml(oldLabel)}.</small>
          </div>
        </label>
      ` : ''}

      <p style="font-size:0.78rem;color:var(--text-muted)">
        🔒 Seguro: se precisar voltar atrás depois, basta clicar em <strong>↶ Desfazer (Ctrl+Z)</strong>.
      </p>
    `,
    footerHtml: `
      <button class="btn btn-outline" data-action="close-modal">Cancelar</button>
      <button class="btn btn-danger-soft" id="btnSwitchNoConvert" title="Muda apenas o tipo de cálculo sem alterar os números digitados">Só trocar modo</button>
      <button class="btn btn-primary" id="btnConfirmConvert">✓ Converter Notas</button>
    `
  });

  const renderPreview = () => {
    const decimals = Number(document.getElementById('mConvDecimals')?.value || 1);
    const targetTotalQ = Math.max(1, Number(document.getElementById('mConvTotalQ')?.value || oldItemSnapshot.totalQuestions || 20));
    const listEl = document.getElementById('mConvPreviewList');

    const sample = gradedStudents.slice(0, 5);
    if (!sample.length) {
      listEl.innerHTML = '<span style="color:var(--text-muted)">Sem notas nesta turma para pré-visualizar.</span>';
      return;
    }

    listEl.innerHTML = sample.map(({ student, raw }) => {
      const converted = convertValueToMode(raw, oldItemSnapshot, newMode, targetTotalQ, decimals);
      const suffixOld = oldItemSnapshot.mode === 'questions' ? `/${oldItemSnapshot.totalQuestions}q` : oldItemSnapshot.mode === 'percent' ? '%' : '';
      const suffixNew = newMode === 'questions' ? `/${targetTotalQ}q` : newMode === 'percent' ? '%' : '';
      return `
        <div style="display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid var(--border);padding-bottom:4px;">
          <span style="font-weight:600;overflow:hidden;text-overflow:ellipsis;max-width:56%">${escapeHtml(student.name)}</span>
          <span>
            <strong style="color:var(--text-muted)">${formatInputDisplay(raw)}${suffixOld}</strong>
            <span style="margin:0 6px;color:var(--primary)">→</span>
            <strong style="color:var(--green)">${formatInputDisplay(converted)}${suffixNew}</strong>
          </span>
        </div>`;
    }).join('');
  };

  renderPreview();
  document.getElementById('mConvDecimals')?.addEventListener('change', renderPreview);
  document.getElementById('mConvTotalQ')?.addEventListener('input', renderPreview);

  document.getElementById('btnSwitchNoConvert').addEventListener('click', () => {
    recordUndo(`Modo alterado sem conversão (${item.name})`);
    item.mode = newMode;
    cls.updatedAt = Date.now();
    closeModal(false);
    scheduleCloudSync(true);
    renderAll();
    showToast(`Modo de "${item.name}" alterado sem modificar os números.`, 'warn');
  });

  document.getElementById('btnConfirmConvert').addEventListener('click', () => {
    const decimals = Number(document.getElementById('mConvDecimals')?.value || 1);
    const targetTotalQ = Math.max(1, Number(document.getElementById('mConvTotalQ')?.value || oldItemSnapshot.totalQuestions || 20));
    const applyOthers = !!document.getElementById('mConvAllClasses')?.checked;

    recordUndo(`Conversão de notas (${item.name}: ${oldItemSnapshot.mode} → ${newMode})`);

    let totalConverted = convertClassItemGrades(cls, unitId, item.id, oldItemSnapshot, newMode, targetTotalQ, decimals);
    item.mode = newMode;
    if (newMode === 'questions') item.totalQuestions = targetTotalQ;
    cls.updatedAt = Date.now();

    let classesAffected = 1;
    if (applyOthers) {
      otherMatchingClasses.forEach(otherCls => {
        const otherAxes = getAxesForUnit(otherCls, unitId);
        const otherItem = otherAxes.flatMap(a => a.items).find(i => i.id === item.id);
        if (otherItem && otherItem.mode === oldItemSnapshot.mode) {
          const otherOldSnapshot = deepClone(otherItem);
          totalConverted += convertClassItemGrades(otherCls, unitId, otherItem.id, otherOldSnapshot, newMode, targetTotalQ, decimals);
          otherItem.mode = newMode;
          if (newMode === 'questions') otherItem.totalQuestions = targetTotalQ;
          otherCls.updatedAt = Date.now();
          classesAffected++;
        }
      });
    }

    closeModal(false);
    scheduleCloudSync(true);
    renderAll();
    showToast(`${totalConverted} nota(s) convertida(s) em ${classesAffected} turma(s) com sucesso!`, 'success');
  });
}

function openClassModal(existingClass = null) {
  openModal({
    title: existingClass ? 'Editar Série / Turma' : 'Nova Série / Turma',
    bodyHtml: `
      <div class="form-group">
        <label>Série (ex: 1º ANO, 2º ANO, 3º ANO)</label>
        <input id="mClassSerie" class="form-input" value="${escapeHtml(existingClass?.serie || '1º ANO')}" placeholder="1º ANO" />
      </div>
      <div class="form-group">
        <label>Turma (ex: A, B, C, Integral)</label>
        <input id="mClassTurma" class="form-input" value="${escapeHtml(existingClass?.turma || '')}" placeholder="A" />
      </div>
      <div class="form-group">
        <label>Disciplina / Área (opcional)</label>
        <input id="mClassDisc" class="form-input" value="${escapeHtml(existingClass?.disciplina || 'Ensino Médio')}" placeholder="Ex: História, Filosofia..." />
      </div>
    `,
    footerHtml: `
      <button class="btn btn-outline" data-action="close-modal">Cancelar</button>
      <button class="btn btn-primary" id="btnSaveClassModal">Salvar Turma</button>
    `
  });

  document.getElementById('btnSaveClassModal').addEventListener('click', () => {
    const serie = document.getElementById('mClassSerie').value.trim();
    const turma = document.getElementById('mClassTurma').value.trim();
    const disciplina = document.getElementById('mClassDisc').value.trim();

    if (!serie || !turma) {
      showToast('Informe a Série e a Turma.', 'warn');
      return;
    }

    if (existingClass) {
      recordUndo(`Turma editada: ${existingClass.serie} ${existingClass.turma}`);
      existingClass.serie = serie;
      existingClass.turma = turma;
      existingClass.disciplina = disciplina;
      existingClass.updatedAt = Date.now();
    } else {
      recordUndo(`Turma criada: ${serie} ${turma}`);
      const newClass = {
        id: uid('turma'),
        serie,
        turma,
        disciplina,
        students: [],
        axesByUnit: {},
        gradesByUnit: {},
        updatedAt: Date.now()
      };
      state.classes.push(newClass);
      state.selectedClassId = newClass.id;
    }

    closeModal(false);
    scheduleCloudSync(true);
    renderAll();
    showToast('Turma salva com sucesso!', 'success');
  });
}

function openStudentModal(existingStudent = null) {
  const cls = getCurrentClass();
  if (!cls) return showToast('Crie uma turma antes de cadastrar alunos.', 'warn');

  openModal({
    title: existingStudent ? 'Renomear Aluno' : `Adicionar Aluno — ${cls.serie} ${cls.turma}`,
    bodyHtml: `
      <div class="form-group">
        <label>Nome completo do estudante</label>
        <input id="mStudentName" class="form-input" value="${escapeHtml(existingStudent?.name || '')}" placeholder="Ex: Maria Clara da Silva" />
      </div>
    `,
    footerHtml: `
      <button class="btn btn-outline" data-action="close-modal">Cancelar</button>
      <button class="btn btn-primary" id="btnSaveStudentModal">Salvar</button>
    `
  });

  const input = document.getElementById('mStudentName');
  input.focus();

  const save = () => {
    const name = input.value.trim();
    if (!name) return showToast('Digite o nome do aluno.', 'warn');

    if (existingStudent) {
      recordUndo(`Aluno renomeado: ${existingStudent.name}`);
      existingStudent.name = name;
    } else {
      recordUndo(`Aluno adicionado: ${name}`);
      cls.students.push({ id: uid('al'), name });
    }
    cls.updatedAt = Date.now();
    closeModal(false);
    scheduleCloudSync(true);
    renderAll();
    showToast(existingStudent ? 'Nome atualizado!' : 'Aluno cadastrado!', 'success');
  };

  document.getElementById('btnSaveStudentModal').addEventListener('click', save);
  input.addEventListener('keydown', e => { if (e.key === 'Enter') save(); });
}

function openBulkStudentsModal() {
  const cls = getCurrentClass();
  if (!cls) return showToast('Crie uma turma primeiro.', 'warn');

  openModal({
    title: `Colar Lista de Alunos — ${cls.serie} ${cls.turma}`,
    bodyHtml: `
      <div class="form-group">
        <label>Cole um nome por linha (pode copiar direto do Excel ou diário):</label>
        <textarea id="mBulkNames" class="form-input" placeholder="Ana Beatriz Souza&#10;Carlos Eduardo Lima&#10;Gabriel Henrique Silva"></textarea>
      </div>
    `,
    footerHtml: `
      <button class="btn btn-outline" data-action="close-modal">Cancelar</button>
      <button class="btn btn-primary" id="btnSaveBulkModal">Cadastrar Todos</button>
    `
  });

  document.getElementById('btnSaveBulkModal').addEventListener('click', () => {
    const lines = document.getElementById('mBulkNames').value
      .split(/\r?\n/)
      .map(s => s.trim())
      .filter(Boolean);

    if (!lines.length) return showToast('Cole pelo menos um nome.', 'warn');

    recordUndo(`Cadastro em lote (${lines.length} alunos)`);
    lines.forEach(name => cls.students.push({ id: uid('al'), name }));
    cls.students.sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
    cls.updatedAt = Date.now();
    closeModal(false);
    scheduleCloudSync(true);
    renderAll();
    showToast(`${lines.length} aluno(s) adicionado(s)!`, 'success');
  });
}

function openHistoryModal() {
  const items = [...undoStack].reverse();
  const html = items.length
    ? `<div class="history-list">${items.map((h, i) => `
        <div class="history-entry">
          <span><strong>#${items.length - i}</strong> ${escapeHtml(h.label)}</span>
          <small>${h.time}</small>
        </div>`).join('')}</div>`
    : '<p style="color:var(--text-muted);font-size:0.88rem">Nenhuma ação registrada nesta sessão ainda.</p>';

  openModal({
    title: 'Histórico Recente (Desfazer / Refazer)',
    bodyHtml: `
      <p style="font-size:0.82rem;color:var(--text-muted)">Use <strong>Desfazer (Ctrl+Z)</strong> ou <strong>Refazer (Ctrl+Y)</strong> para voltar ou avançar qualquer alteração em notas, turmas ou avaliações.</p>
      ${html}
    `,
    footerHtml: `
      <button class="btn btn-outline" data-action="close-modal">Fechar</button>
    `
  });
}

function openFirebaseConfigModal() {
  const current = getEffectiveFirebaseConfig();
  const pretty = JSON.stringify(current, null, 2);

  openModal({
    title: 'Configuração do Firebase Firestore',
    bodyHtml: `
      <p style="font-size:0.84rem;color:var(--text-muted)">
        Cole abaixo o objeto JSON do seu app da Web no Firebase Console (ou edite diretamente o arquivo <code>firebase-config.js</code> no GitHub).
        Suas notas ficam sempre salvas em <strong>duas camadas</strong>: no navegador e na nuvem Firestore.
      </p>
      <div class="form-group">
        <label>firebaseConfig (JSON válido)</label>
        <textarea id="mFirebaseJson" class="form-input" style="font-family:monospace;font-size:0.8rem">${escapeHtml(pretty)}</textarea>
      </div>
    `,
    footerHtml: `
      <button class="btn btn-outline" data-action="close-modal">Cancelar</button>
      <button class="btn btn-primary" id="btnSaveFirebaseCfg">Salvar e Conectar</button>
    `
  });

  document.getElementById('btnSaveFirebaseCfg').addEventListener('click', async () => {
    try {
      const raw = document.getElementById('mFirebaseJson').value.trim();
      const parsed = JSON.parse(raw);
      if (!parsed.apiKey || !parsed.projectId) {
        return showToast('Informe ao menos apiKey e projectId válidos.', 'warn');
      }
      localStorage.setItem(FB_CONFIG_OVERRIDE_KEY, JSON.stringify(parsed));
      closeModal(false);
      showToast('Configuração salva! Recarregando conexão Firebase...', 'success');
      setTimeout(() => location.reload(), 600);
    } catch {
      showToast('JSON inválido. Verifique aspas duplas e vírgulas.', 'error');
    }
  });
}

// ============================================================================
// BACKUP JSON E EXPORTAÇÃO CSV (EXCEL COM % E DECIMAL 0-10)
// ============================================================================
function downloadJsonBackup() {
  const data = JSON.stringify(state, null, 2);
  const blob = new Blob([data], { type: 'application/json;charset=utf-8' });
  const stamp = new Date().toISOString().slice(0, 16).replace('T', '_').replace(':', '-');
  triggerDownload(blob, `SESI_Cabo_Backup_Notas_${stamp}.json`);
  showToast('Backup JSON baixado com segurança!', 'success');
}

function restoreJsonBackup(file) {
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const parsed = JSON.parse(reader.result);
      if (!parsed || !Array.isArray(parsed.classes)) {
        return showToast('Arquivo de backup inválido.', 'error');
      }
      recordUndo('Restauração de Backup JSON');
      state = parsed;
      state.updatedAt = Date.now();
      state.classes.forEach(c => { c.updatedAt = Date.now(); });
      scheduleCloudSync(true);
      renderAll();
      showToast('Backup restaurado e sincronizado com sucesso!', 'success');
    } catch {
      showToast('Não foi possível ler este arquivo JSON.', 'error');
    }
  };
  reader.readAsText(file);
}

function exportCurrentClassCsv() {
  const cls = getCurrentClass();
  if (!cls || !cls.students.length) {
    return showToast('Não há alunos nesta turma para exportar.', 'warn');
  }

  const unitId = state.selectedUnitId;
  const unit = state.units.find(u => u.id === unitId);
  const axes = getAxesForUnit(cls, unitId);

  const headers = ['Aluno'];
  axes.forEach(axis => {
    axis.items.forEach(it => headers.push(`${axis.name} - ${it.name} (${it.mode === 'questions' ? `/${it.totalQuestions}q` : it.mode === 'decimal' ? '0-10' : '%'})`));
    headers.push(`Média ${axis.name} (%)`, `Nota ${axis.name} (0-10)`);
  });
  headers.push('Média Final (%)', 'Média Final (0-10)', 'Situação');

  const rows = [headers];
  const unitGrades = (cls.gradesByUnit && cls.gradesByUnit[unitId]) || {};

  cls.students.forEach(st => {
    const stGrades = unitGrades[st.id] || {};
    const summary = calculateStudentSummary(cls, unitId, st.id);
    const row = [st.name];

    axes.forEach(axis => {
      axis.items.forEach(it => {
        const raw = stGrades[it.id];
        row.push(raw !== null && raw !== undefined && raw !== '' ? formatInputDisplay(raw) : '');
      });
      const avAvg = summary.axisResults[axis.id];
      row.push(formatPct(avAvg), formatDec(avAvg));
    });

    row.push(
      formatPct(summary.finalAvg),
      formatDec(summary.finalAvg),
      summary.status === 'passed' ? 'Na Média' : summary.status === 'failed' ? 'Abaixo da Média' : 'Pendente'
    );
    rows.push(row);
  });

  const csvContent = '\uFEFF' + rows.map(r => r.map(cell => `"${String(cell).replace(/"/g, '""')}"`).join(';')).join('\n');
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8' });
  const safeName = `${cls.serie}_${cls.turma}_${unit?.name || unitId}`.replace(/\s+/g, '_');
  triggerDownload(blob, `Notas_SESI_${safeName}.csv`);
  showToast('Planilha CSV exportada!', 'success');
}

function triggerDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

// ============================================================================
// EVENTOS E INTERAÇÕES
// ============================================================================
let gradeEditSnapshotCaptured = false;

function bindEvents() {
  document.querySelectorAll('.tab').forEach(btn => {
    btn.addEventListener('click', () => {
      activeTab = btn.dataset.tab;
      document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t === btn));
      document.querySelectorAll('.tab-panel').forEach(p => p.classList.toggle('active', p.id === `tab-${activeTab}`));
    });
  });

  document.getElementById('selectClass').addEventListener('change', e => {
    state.selectedClassId = e.target.value;
    saveLocal();
    renderAll();
  });

  document.getElementById('selectUnit').addEventListener('change', e => {
    state.selectedUnitId = e.target.value;
    saveLocal();
    renderAll();
  });

  document.getElementById('searchStudent').addEventListener('input', renderGradeTable);
  document.getElementById('filterStatus').addEventListener('change', renderGradeTable);

  document.getElementById('btnUndo').addEventListener('click', undoAction);
  document.getElementById('btnRedo').addEventListener('click', redoAction);
  document.getElementById('btnHistoryLog').addEventListener('click', openHistoryModal);
  document.getElementById('btnBackupJson').addEventListener('click', downloadJsonBackup);
  document.getElementById('btnExportCsv').addEventListener('click', exportCurrentClassCsv);
  document.getElementById('btnFirebaseModal').addEventListener('click', openFirebaseConfigModal);

  document.getElementById('inputRestoreJson').addEventListener('change', e => {
    if (e.target.files[0]) restoreJsonBackup(e.target.files[0]);
    e.target.value = '';
  });

  document.getElementById('syncStatusBtn').addEventListener('click', () => {
    if (!firebaseReady) openFirebaseConfigModal();
    else pushAllToCloud();
  });

  window.addEventListener('keydown', e => {
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && !e.shiftKey) {
      e.preventDefault();
      undoAction();
    } else if ((e.ctrlKey || e.metaKey) && (e.key.toLowerCase() === 'y' || (e.shiftKey && e.key.toLowerCase() === 'z'))) {
      e.preventDefault();
      redoAction();
    }
  });

  document.getElementById('btnQuickAddStudent').addEventListener('click', () => openStudentModal(null));
  document.getElementById('btnAddSingleStudent').addEventListener('click', () => openStudentModal(null));
  document.getElementById('btnBulkStudents').addEventListener('click', openBulkStudentsModal);
  document.getElementById('btnNewClass').addEventListener('click', () => openClassModal(null));

  document.getElementById('btnSortStudents').addEventListener('click', () => {
    const cls = getCurrentClass();
    if (!cls || cls.students.length < 2) return;
    recordUndo('Alunos ordenados de A–Z');
    cls.students.sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
    cls.updatedAt = Date.now();
    scheduleCloudSync(true);
    renderAll();
    showToast('Lista ordenada alfabeticamente!', 'success');
  });

  document.getElementById('btnClearUnitGrades').addEventListener('click', () => {
    const cls = getCurrentClass();
    if (!cls) return;
    if (!confirm(`Deseja apagar TODAS as notas de ${cls.serie} ${cls.turma} nesta unidade? (Você poderá desfazer depois com Ctrl+Z)`)) return;
    recordUndo(`Notas apagadas: ${cls.serie} ${cls.turma}`);
    if (!cls.gradesByUnit) cls.gradesByUnit = {};
    cls.gradesByUnit[state.selectedUnitId] = {};
    cls.updatedAt = Date.now();
    scheduleCloudSync(true);
    renderAll();
    showToast('Notas da unidade limpas. Use Desfazer se precisar voltar.', 'warn');
  });

  document.getElementById('settingPassingScore').addEventListener('change', e => {
    recordUndo('Média mínima alterada');
    state.settings.passingScore = Math.max(1, Math.min(100, Number(e.target.value) || 60));
    scheduleCloudSync(true);
    renderAll();
  });

  document.getElementById('settingDivideOnlyGraded').addEventListener('change', e => {
    recordUndo('Regra de divisão dos eixos alterada');
    state.settings.divideOnlyGradedAxes = e.target.checked;
    scheduleCloudSync(true);
    renderAll();
  });

  document.getElementById('settingEmptyAsZero').addEventListener('change', e => {
    recordUndo('Regra de notas vazias alterada');
    state.settings.treatEmptyItemsAsZero = e.target.checked;
    scheduleCloudSync(true);
    renderAll();
  });

  document.getElementById('btnAddAxis').addEventListener('click', () => {
    const cls = getCurrentClass();
    if (!cls) return;
    const axes = getAxesForUnit(cls, state.selectedUnitId);
    recordUndo('Novo eixo avaliativo criado');
    axes.push({
      id: uid('av'),
      name: `${axes.length + 1}ª AV`,
      weight: 1,
      items: [
        { id: uid('it'), name: 'Atividade 1', weight: 100, mode: 'percent', totalQuestions: 100 }
      ]
    });
    cls.updatedAt = Date.now();
    scheduleCloudSync(true);
    renderAll();
    showToast('Novo eixo adicionado!', 'success');
  });

  document.getElementById('btnApplyStructureAll').addEventListener('click', () => {
    const cls = getCurrentClass();
    if (!cls) return;
    if (!confirm('Aplicar esta estrutura de AVs e métodos de cálculo para TODAS as turmas nesta unidade?')) return;

    const unitId = state.selectedUnitId;
    const sourceAxes = deepClone(getAxesForUnit(cls, unitId));
    const sourceItemsMap = new Map();
    sourceAxes.forEach(ax => ax.items.forEach(it => sourceItemsMap.set(it.id, it)));

    let needsConversion = false;
    state.classes.forEach(c => {
      if (c.id === cls.id) return;
      const oldAxes = getAxesForUnit(c, unitId);
      const unitGrades = c.gradesByUnit?.[unitId] || {};
      oldAxes.forEach(ax => {
        ax.items.forEach(oldIt => {
          const newIt = sourceItemsMap.get(oldIt.id);
          if (newIt && newIt.mode !== oldIt.mode) {
            const hasGrades = Object.values(unitGrades).some(stG => parseLocaleNumber(stG?.[oldIt.id]) !== null);
            if (hasGrades) needsConversion = true;
          }
        });
      });
    });

    const autoConvertOthers = needsConversion
      ? confirm('Outras turmas já possuem notas lançadas em avaliações cujo modo mudou (ex: Acertos → Decimal). Deseja converter essas notas automaticamente nas outras turmas também?')
      : false;

    recordUndo('Estrutura aplicada a todas as turmas');
    state.classes.forEach(c => {
      if (c.id !== cls.id && autoConvertOthers) {
        const oldAxes = getAxesForUnit(c, unitId);
        oldAxes.forEach(ax => {
          ax.items.forEach(oldIt => {
            const newIt = sourceItemsMap.get(oldIt.id);
            if (newIt && newIt.mode !== oldIt.mode) {
              convertClassItemGrades(c, unitId, oldIt.id, oldIt, newIt.mode, newIt.totalQuestions, 1);
            }
          });
        });
      }
      if (!c.axesByUnit) c.axesByUnit = {};
      c.axesByUnit[unitId] = deepClone(sourceAxes);
      c.updatedAt = Date.now();
    });
    scheduleCloudSync(true);
    renderAll();
    showToast('Estrutura replicada para todas as turmas!', 'success');
  });

  document.getElementById('btnResetDefaultAxes').addEventListener('click', () => {
    const cls = getCurrentClass();
    if (!cls) return;
    if (!confirm('Restaurar a estrutura padrão SESI (1ª AV, 2ª AV e 3ª AV Simulado) nesta turma?')) return;
    recordUndo('Estrutura restaurada para padrão SESI');
    cls.axesByUnit[state.selectedUnitId] = deepClone(defaultTemplate.defaultAxes);
    cls.updatedAt = Date.now();
    scheduleCloudSync(true);
    renderAll();
    showToast('Estrutura padrão restaurada!', 'success');
  });

  document.getElementById('axesContainer').addEventListener('change', e => {
    const target = e.target;
    const editType = target.dataset.axisEdit;
    if (!editType) return;

    const cls = getCurrentClass();
    const unitId = state.selectedUnitId;
    const axes = getAxesForUnit(cls, unitId);
    const axis = axes.find(a => a.id === target.dataset.axisId);
    if (!axis) return;

    if (editType === 'item-mode') {
      const item = axis.items.find(i => i.id === target.dataset.itemId);
      if (!item) return;
      const newMode = target.value;
      if (newMode === item.mode) return;

      const unitGrades = cls.gradesByUnit?.[unitId] || {};
      const hasGradesHere = cls.students.some(st => parseLocaleNumber(unitGrades[st.id]?.[item.id]) !== null);

      if (hasGradesHere) {
        openModeConversionModal({ cls, unitId, axis, item, newMode });
        return;
      }

      recordUndo(`Modo alterado (${item.name})`);
      item.mode = newMode;
      cls.updatedAt = Date.now();
      scheduleCloudSync(true);
      renderAll();
      return;
    }

    recordUndo(`Avaliação alterada (${axis.name})`);

    if (editType === 'axis-name') {
      axis.name = target.value.trim() || 'AV';
    } else if (editType === 'axis-weight') {
      axis.weight = Math.max(0.1, Number(target.value) || 1);
    } else {
      const item = axis.items.find(i => i.id === target.dataset.itemId);
      if (!item) return;
      if (editType === 'item-name') item.name = target.value.trim() || 'Avaliação';
      if (editType === 'item-weight') item.weight = Math.max(0, Number(target.value) || 0);
      if (editType === 'item-questions') item.totalQuestions = Math.max(1, Number(target.value) || 1);
    }

    cls.updatedAt = Date.now();
    scheduleCloudSync(true);
    renderAll();
  });

  const tableWrapper = document.getElementById('gradeTableWrapper');

  tableWrapper.addEventListener('focusin', e => {
    if (e.target.dataset.gradeInput) {
      gradeEditSnapshotCaptured = false;
      e.target.select();
    }
  });

  tableWrapper.addEventListener('input', e => {
    const input = e.target;
    if (!input.dataset.gradeInput) return;

    const cls = getCurrentClass();
    const { studentId, itemId } = input.dataset;
    const st = cls.students.find(s => s.id === studentId);

    if (!gradeEditSnapshotCaptured) {
      recordUndo(`Nota alterada: ${st?.name || 'Aluno'}`);
      gradeEditSnapshotCaptured = true;
    }

    const parsed = parseLocaleNumber(input.value);
    const slot = ensureGradeSlot(cls, state.selectedUnitId, studentId);
    slot[itemId] = input.value.trim() === '' ? null : (parsed !== null ? parsed : slot[itemId]);

    input.classList.toggle('has-value', input.value.trim() !== '');
    cls.updatedAt = Date.now();
    updateRowCalculationsDOM(studentId, itemId, slot[itemId]);
    scheduleCloudSync(false);
  });

  tableWrapper.addEventListener('keydown', e => {
    const input = e.target;
    if (!input.dataset.gradeInput) return;

    if (e.key === 'Enter' || e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const colKey = input.dataset.colKey;
      const rowIdx = Number(input.dataset.rowIdx);
      const nextIdx = e.key === 'ArrowUp' ? rowIdx - 1 : rowIdx + 1;
      const nextInput = tableWrapper.querySelector(
        `input[data-col-key="${CSS.escape(colKey)}"][data-row-idx="${nextIdx}"]`
      );
      if (nextInput) nextInput.focus();
    }
  });

  document.addEventListener('click', e => {
    const trigger = e.target.closest('[data-action]');
    if (!trigger) return;

    const action = trigger.dataset.action;
    const cls = getCurrentClass();

    if (action === 'close-modal') {
      closeModal(true);
      return;
    }

    if (action === 'open-bulk-students') {
      openBulkStudentsModal();
      return;
    }

    if (action === 'quick-edit-questions') {
      const axes = getAxesForUnit(cls, state.selectedUnitId);
      const axis = axes.find(a => a.id === trigger.dataset.axisId);
      const item = axis?.items.find(i => i.id === trigger.dataset.itemId);
      if (!item) return;

      const novoTotal = prompt(`Total de questões para "${item.name}":`, String(item.totalQuestions));
      if (novoTotal === null) return;
      const num = parseInt(novoTotal, 10);
      if (!num || num < 1) return showToast('Informe um número inteiro maior que zero.', 'warn');

      recordUndo(`Total de questões alterado (${item.name}: ${num})`);
      item.totalQuestions = num;
      cls.updatedAt = Date.now();
      scheduleCloudSync(true);
      renderAll();
      showToast(`Total de questões atualizado para ${num}!`, 'success');
      return;
    }

    if (action === 'add-eval-item') {
      const axes = getAxesForUnit(cls, state.selectedUnitId);
      const axis = axes.find(a => a.id === trigger.dataset.axisId);
      if (!axis) return;
      recordUndo(`Nova avaliação em ${axis.name}`);
      axis.items.push({
        id: uid('it'),
        name: `Avaliação ${axis.items.length + 1}`,
        weight: 20,
        mode: 'percent',
        totalQuestions: 30
      });
      cls.updatedAt = Date.now();
      scheduleCloudSync(true);
      renderAll();
      return;
    }

    if (action === 'delete-eval-item') {
      const axes = getAxesForUnit(cls, state.selectedUnitId);
      const axis = axes.find(a => a.id === trigger.dataset.axisId);
      if (!axis) return;
      const item = axis.items.find(i => i.id === trigger.dataset.itemId);
      recordUndo(`Avaliação excluída: ${item?.name || ''}`);
      axis.items = axis.items.filter(i => i.id !== trigger.dataset.itemId);
      cls.updatedAt = Date.now();
      scheduleCloudSync(true);
      renderAll();
      return;
    }

    if (action === 'delete-axis') {
      const axes = getAxesForUnit(cls, state.selectedUnitId);
      if (axes.length <= 1) return showToast('Mantenha pelo menos 1 eixo avaliativo.', 'warn');
      const axis = axes.find(a => a.id === trigger.dataset.axisId);
      if (!confirm(`Excluir o eixo "${axis?.name}"? (Você pode desfazer com Ctrl+Z)`)) return;
      recordUndo(`Eixo excluído: ${axis?.name}`);
      cls.axesByUnit[state.selectedUnitId] = axes.filter(a => a.id !== trigger.dataset.axisId);
      cls.updatedAt = Date.now();
      scheduleCloudSync(true);
      renderAll();
      return;
    }

    if (action === 'edit-student') {
      const st = cls?.students.find(s => s.id === trigger.dataset.studentId);
      if (st) openStudentModal(st);
      return;
    }

    if (action === 'clear-student-grades') {
      const st = cls?.students.find(s => s.id === trigger.dataset.studentId);
      if (!st) return;
      recordUndo(`Notas limpas: ${st.name}`);
      if (cls.gradesByUnit?.[state.selectedUnitId]) {
        delete cls.gradesByUnit[state.selectedUnitId][st.id];
      }
      cls.updatedAt = Date.now();
      scheduleCloudSync(true);
      renderAll();
      showToast(`Notas de ${st.name} apagadas.`, 'warn');
      return;
    }

    if (action === 'delete-student') {
      const st = cls?.students.find(s => s.id === trigger.dataset.studentId);
      if (!st) return;
      if (!confirm(`Remover "${st.name}" desta turma? (Pode ser desfeito com Ctrl+Z)`)) return;
      recordUndo(`Aluno excluído: ${st.name}`);
      cls.students = cls.students.filter(s => s.id !== st.id);
      Object.values(cls.gradesByUnit || {}).forEach(uGrades => { delete uGrades[st.id]; });
      cls.updatedAt = Date.now();
      scheduleCloudSync(true);
      renderAll();
      showToast(`Aluno ${st.name} excluído.`, 'warn');
      return;
    }

    if (action === 'select-class-card') {
      state.selectedClassId = trigger.dataset.classId;
      saveLocal();
      renderAll();
      return;
    }

    if (action === 'edit-class') {
      e.stopPropagation();
      const targetClass = state.classes.find(c => c.id === trigger.dataset.classId);
      if (targetClass) openClassModal(targetClass);
      return;
    }

    if (action === 'delete-class') {
      e.stopPropagation();
      const targetClass = state.classes.find(c => c.id === trigger.dataset.classId);
      if (!targetClass) return;
      if (!confirm(`Excluir a turma "${targetClass.serie} ${targetClass.turma}" e todos os seus registros? (Pode ser desfeito com Ctrl+Z)`)) return;
      recordUndo(`Turma excluída: ${targetClass.serie} ${targetClass.turma}`);
      state.classes = state.classes.filter(c => c.id !== targetClass.id);
      deletedClassIds.add(targetClass.id);
      if (state.selectedClassId === targetClass.id) {
        state.selectedClassId = state.classes[0]?.id || null;
      }
      scheduleCloudSync(true);
      renderAll();
      showToast('Turma excluída.', 'warn');
    }
  });

  document.getElementById('modalClose').addEventListener('click', () => closeModal(true));
  document.getElementById('modalOverlay').addEventListener('click', e => {
    if (e.target.id === 'modalOverlay') closeModal(true);
  });
}

// ============================================================================
// INICIALIZAÇÃO
// ============================================================================
async function bootstrap() {
  await loadDefaultTemplate();
  state = loadLocal() || createInitialState();
  saveLocal();
  bindEvents();
  renderAll();
  await initFirebase();
}

bootstrap();
