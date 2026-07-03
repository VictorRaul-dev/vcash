/* =========================================================================
   VCash — app.js
   JavaScript modular para la casa de cambio digital VCash (USD/PEN).
   Toda la persistencia (usuarios, cuentas, operaciones, empresas) se simula
   con localStorage. Los puntos de integración con un backend real están
   marcados con comentarios "BACKEND:".
   ========================================================================= */

/* ============================================================
   1. CONFIGURACIÓN Y CONSTANTES
   ============================================================ */
const STORAGE_KEYS = {
  USERS: 'vcash_users',
  SESSION: 'vcash_session',
  ACCOUNTS: 'vcash_accounts',
  OPERATIONS: 'vcash_operations',
  COMPANIES: 'vcash_companies',
};

// Spread aplicado sobre el punto medio de la referencia de Cambio Mundial.
// 40 pips = 0.040 (cotización a 3 decimales, 1 pip = 0.001).
const VCASH_SPREAD = 0.040;

// Duración del cronómetro de la operación de cambio (7 minutos).
const OPERATION_DURATION_SECONDS = 7 * 60;

// Frecuencia de actualización del tipo de cambio (mock).
const RATE_UPDATE_INTERVAL_MS = 6000;

// Cuentas bancarias de VCash a las que el cliente debe transferir,
// según la moneda que esté enviando.
const VCASH_BANK_ACCOUNTS = {
  PEN: {
    banco: 'BCP', tipoCuenta: 'Cuenta Corriente Soles',
    numero: '194-2345678-0-11', cci: '00219400234567801135',
    titular: 'VCash Perú S.A.C.', ruc: '20601234567',
  },
  USD: {
    banco: 'BCP', tipoCuenta: 'Cuenta Corriente Dólares',
    numero: '194-2345679-1-22', cci: '00219400234567912246',
    titular: 'VCash Perú S.A.C.', ruc: '20601234567',
  },
};

/* ============================================================
   2. ESTADO GLOBAL EN MEMORIA
   ============================================================ */
const state = {
  rates: { compra: null, venta: null, updatedAt: null },
  currentUser: null,
  calculators: {},      // instancias activas de calculadora, por prefijo
  currentOperation: null,
  timerInterval: null,
  timeLeft: 0,
};

/* ============================================================
   3. UTILIDADES GENERALES
   ============================================================ */
const qs = (sel, ctx = document) => ctx.querySelector(sel);
const qsa = (sel, ctx = document) => Array.from(ctx.querySelectorAll(sel));

function uid(prefix = 'id') {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function formatMoney(value, currency) {
  if (value === null || value === undefined || isNaN(value)) return '--';
  const symbol = currency === 'USD' ? 'US$' : 'S/';
  return `${symbol} ${Number(value).toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function formatRate(value) {
  if (value === null || value === undefined || isNaN(value)) return '--';
  return Number(value).toFixed(3);
}

function formatDate(iso) {
  const d = new Date(iso);
  return d.toLocaleString('es-PE', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str ?? '';
  return div.innerHTML;
}

/* ============================================================
   4. TOASTS (notificaciones flotantes)
   ============================================================ */
function showToast(message, type = 'success', duration = 3800) {
  const stack = qs('#toastStack');
  const toast = document.createElement('div');
  toast.className = `toast ${type}`;
  toast.textContent = message;
  stack.appendChild(toast);
  setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transform = 'translateX(30px)';
    toast.style.transition = 'all .3s ease';
    setTimeout(() => toast.remove(), 300);
  }, duration);
}

/* ============================================================
   5. PERSISTENCIA (localStorage)
   ============================================================ */
function readStore(key) {
  try {
    return JSON.parse(localStorage.getItem(key)) || [];
  } catch (e) {
    return [];
  }
}
function writeStore(key, value) {
  localStorage.setItem(key, JSON.stringify(value));
}

const UsersStore = {
  all: () => readStore(STORAGE_KEYS.USERS),
  save: (list) => writeStore(STORAGE_KEYS.USERS, list),
  findByEmail: (email) => UsersStore.all().find(u => u.email.toLowerCase() === email.toLowerCase()),
  add: (user) => { const list = UsersStore.all(); list.push(user); UsersStore.save(list); },
};

const SessionStore = {
  get: () => { try { return JSON.parse(localStorage.getItem(STORAGE_KEYS.SESSION)); } catch (e) { return null; } },
  set: (userId) => localStorage.setItem(STORAGE_KEYS.SESSION, JSON.stringify({ userId })),
  clear: () => localStorage.removeItem(STORAGE_KEYS.SESSION),
};

const AccountsStore = {
  all: () => readStore(STORAGE_KEYS.ACCOUNTS),
  save: (list) => writeStore(STORAGE_KEYS.ACCOUNTS, list),
  byUser: (userId) => AccountsStore.all().filter(a => a.userId === userId),
  add: (acc) => { const list = AccountsStore.all(); list.push(acc); AccountsStore.save(list); },
};

const OperationsStore = {
  all: () => readStore(STORAGE_KEYS.OPERATIONS),
  save: (list) => writeStore(STORAGE_KEYS.OPERATIONS, list),
  byUser: (userId) => OperationsStore.all().filter(o => o.userId === userId).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)),
  add: (op) => { const list = OperationsStore.all(); list.push(op); OperationsStore.save(list); },
  update: (id, patch) => {
    const list = OperationsStore.all();
    const idx = list.findIndex(o => o.id === id);
    if (idx !== -1) { list[idx] = { ...list[idx], ...patch }; OperationsStore.save(list); }
    return list[idx];
  },
};

const CompaniesStore = {
  all: () => readStore(STORAGE_KEYS.COMPANIES),
  save: (list) => writeStore(STORAGE_KEYS.COMPANIES, list),
  byUser: (userId) => CompaniesStore.all().filter(c => c.userId === userId),
  add: (c) => { const list = CompaniesStore.all(); list.push(c); CompaniesStore.save(list); },
};

/* ============================================================
   6. VALIDACIONES
   ============================================================ */
const Validators = {
  email: (v) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.trim()),
  notEmpty: (v) => v.trim().length > 0,
  password: (v) => /^(?=.*[A-Za-z])(?=.*\d).{8,}$/.test(v),
  phone: (v) => /^[0-9]{6,12}$/.test(v.trim()),
  docNumber: (v) => /^[A-Za-z0-9]{5,15}$/.test(v.trim()),
  cci: (v) => /^[0-9]{20}$/.test(v.trim()),
  ruc: (v) => /^[0-9]{11}$/.test(v.trim()),
};

function setFieldError(groupId, hasError) {
  const group = qs(`#${groupId}`);
  if (!group) return;
  group.classList.toggle('has-error', hasError);
}

/* ============================================================
   7. TIPO DE CAMBIO — Mock de Cambio Mundial + placeholder backend
   ============================================================ */

/**
 * BACKEND: Punto de integración real.
 * Cuando exista un backend/proxy propio, reemplazar el cuerpo de esta
 * función por una llamada fetch a tu endpoint, por ejemplo:
 *
 *   const res = await fetch('/api/exchange-rate/cambiomundial');
 *   const data = await res.json();
 *   return { compra: data.compra, venta: data.venta };
 *
 * El proxy propio es necesario porque cambiomundial.com no expone una
 * API pública con CORS habilitado para ser consumida directamente
 * desde el navegador.
 */
async function fetchReferenceRates() {
  return mockCambioMundialRates();
}

// Simulación de los valores publicados por Cambio Mundial, con una
// pequeña variación aleatoria para imitar el movimiento del mercado.
let mockReferenceMid = 3.780;
function mockCambioMundialRates() {
  const drift = (Math.random() - 0.5) * 0.006; // pequeño paseo aleatorio
  mockReferenceMid = Math.min(3.95, Math.max(3.55, mockReferenceMid + drift));
  const referenceSpread = 0.020; // spread propio de Cambio Mundial (referencial)
  return {
    compra: Number((mockReferenceMid - referenceSpread / 2).toFixed(3)),
    venta: Number((mockReferenceMid + referenceSpread / 2).toFixed(3)),
  };
}

// Aplica el spread de VCash (40 pips) sobre el punto medio de la referencia.
function computeVCashRates(reference) {
  const mid = (reference.compra + reference.venta) / 2;
  return {
    compra: Number((mid - VCASH_SPREAD / 2).toFixed(3)),
    venta: Number((mid + VCASH_SPREAD / 2).toFixed(3)),
  };
}

async function updateExchangeRates() {
  try {
    const reference = await fetchReferenceRates();
    const vcashRates = computeVCashRates(reference);
    state.rates = { ...vcashRates, updatedAt: new Date() };
    renderRatesInAllCalculators();
  } catch (err) {
    console.error('No se pudo actualizar el tipo de cambio', err);
  }
}

function startRatePolling() {
  updateExchangeRates();
  setInterval(updateExchangeRates, RATE_UPDATE_INTERVAL_MS);
}

/* ============================================================
   8. HEADER / NAVEGACIÓN
   ============================================================ */
function initHeader() {
  const header = qs('#siteHeader');
  window.addEventListener('scroll', () => {
    header.classList.toggle('is-scrolled', window.scrollY > 8);
  });

  const navToggle = qs('#navToggle');
  navToggle.addEventListener('click', () => {
    const dashboardVisible = !qs('#dashboardView').classList.contains('hidden');
    if (dashboardVisible) {
      toggleSidebar();
    } else {
      const nav = qs('#mainNav');
      nav.classList.toggle('mobile-open');
      navToggle.classList.toggle('is-active');
    }
  });

  qsa('#mainNav a').forEach(a => a.addEventListener('click', () => {
    qs('#mainNav').classList.remove('mobile-open');
    navToggle.classList.remove('is-active');
  }));
}

function toggleSidebar(forceOpen) {
  const sidebar = qs('#sidebar');
  const backdrop = qs('#sidebarBackdrop');
  const open = forceOpen !== undefined ? forceOpen : !sidebar.classList.contains('open');
  sidebar.classList.toggle('open', open);
  backdrop.classList.toggle('open', open);
}

/* ============================================================
   9. MODALES genéricos
   ============================================================ */
function openModal(id) {
  const overlay = qs(`#${id}`);
  if (!overlay) return;
  overlay.classList.add('open');
  document.body.style.overflow = 'hidden';
}
function closeModal(id) {
  const overlay = qs(`#${id}`);
  if (!overlay) return;
  overlay.classList.remove('open');
  document.body.style.overflow = '';
}
function initModals() {
  qsa('.modal-overlay').forEach(overlay => {
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay && overlay.id !== 'modalOperation') {
        closeModal(overlay.id);
      }
    });
  });
  qsa('[data-close-modal]').forEach(btn => {
    btn.addEventListener('click', () => closeModal(btn.closest('.modal-overlay').id));
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      qsa('.modal-overlay.open').forEach(o => {
        if (o.id !== 'modalOperation') closeModal(o.id);
      });
    }
  });

  // Mostrar/ocultar contraseña
  qsa('[data-toggle-pass]').forEach(btn => {
    btn.addEventListener('click', () => {
      const input = qs(`#${btn.dataset.togglePass}`);
      const isPass = input.type === 'password';
      input.type = isPass ? 'text' : 'password';
      btn.textContent = isPass ? 'Ocultar' : 'Ver';
    });
  });

  // Navegación entre modales
  qs('#btnOpenLogin').addEventListener('click', () => openModal('modalLogin'));
  qs('#btnOpenRegister').addEventListener('click', () => openModal('modalRegister'));
  qs('#goToRegister').addEventListener('click', () => { closeModal('modalLogin'); openModal('modalRegister'); });
  qs('#goToLogin').addEventListener('click', () => { closeModal('modalRegister'); openModal('modalLogin'); });
  qs('#btnForgotPassword').addEventListener('click', () => { closeModal('modalLogin'); openModal('modalForgot'); });
  qs('#btnGoDashboard').addEventListener('click', () => showDashboard());
}

/* ============================================================
   10. CALCULADORA (factory reutilizable: landing + dashboard)
   ============================================================ */
function createCalculator(prefix) {
  const ids = {
    tabVenta: `${prefix}TabVenta`, tabCompra: `${prefix}TabCompra`,
    rateCompra: `${prefix}RateCompra`, rateVenta: `${prefix}RateVenta`,
    inputSend: `${prefix}InputSend`, inputReceive: `${prefix}InputReceive`,
    pillSend: `${prefix}PillSend`, pillReceive: `${prefix}PillReceive`,
    btnSwap: `${prefix}BtnSwap`, btnStart: `${prefix}BtnStart`,
    updatedText: `${prefix}RateUpdatedText`,
  };
  // El prefijo 'landing' usa los IDs originales fijos del HTML estático.
  const el = (key, staticId) => document.getElementById(prefix === 'landing' ? staticId : ids[key]);

  const entry = {
    prefix,
    opType: 'venta', // 'venta' = VCash vende USD | 'compra' = VCash compra USD
    lastEdited: 'send',
    els: {
      tabVenta: el('tabVenta', 'tabVenta'),
      tabCompra: el('tabCompra', 'tabCompra'),
      rateCompra: el('rateCompra', 'rateCompra'),
      rateVenta: el('rateVenta', 'rateVenta'),
      inputSend: el('inputSend', 'inputSend'),
      inputReceive: el('inputReceive', 'inputReceive'),
      pillSend: el('pillSend', 'pillSend'),
      pillReceive: el('pillReceive', 'pillReceive'),
      btnSwap: el('btnSwap', 'btnSwapOp'),
      btnStart: el('btnStart', 'btnStartOperation'),
      updatedText: el('updatedText', 'rateUpdatedText'),
    },
  };
  if (!entry.els.inputSend) return null; // markup aún no está en el DOM

  function currencies() {
    // 'venta' (VCash vende dólares): cliente envía PEN, recibe USD.
    // 'compra' (VCash compra dólares): cliente envía USD, recibe PEN.
    return entry.opType === 'venta'
      ? { send: 'PEN', receive: 'USD' }
      : { send: 'USD', receive: 'PEN' };
  }

  function updatePills() {
    const { send, receive } = currencies();
    entry.els.pillSend.textContent = send === 'PEN' ? '🇵🇪 PEN' : '🇺🇸 USD';
    entry.els.pillReceive.textContent = receive === 'PEN' ? '🇵🇪 PEN' : '🇺🇸 USD';
  }

  function recalculate() {
    const { compra, venta } = state.rates;
    if (compra === null) return;
    const rate = entry.opType === 'venta' ? venta : compra;
    const sendVal = parseFloat(entry.els.inputSend.value.replace(',', '.'));
    const receiveVal = parseFloat(entry.els.inputReceive.value.replace(',', '.'));

    if (entry.lastEdited === 'send') {
      if (isNaN(sendVal)) { entry.els.inputReceive.value = ''; return; }
      const result = entry.opType === 'venta' ? sendVal / rate : sendVal * rate;
      entry.els.inputReceive.value = result.toFixed(2);
    } else {
      if (isNaN(receiveVal)) { entry.els.inputSend.value = ''; return; }
      const result = entry.opType === 'venta' ? receiveVal * rate : receiveVal / rate;
      entry.els.inputSend.value = result.toFixed(2);
    }
  }

  function renderRates() {
    if (state.rates.compra === null) {
      entry.els.rateCompra.textContent = '--';
      entry.els.rateVenta.textContent = '--';
      entry.els.updatedText.textContent = 'Actualizando tipo de cambio…';
      return;
    }
    entry.els.rateCompra.textContent = formatRate(state.rates.compra);
    entry.els.rateVenta.textContent = formatRate(state.rates.venta);
    [entry.els.rateCompra, entry.els.rateVenta].forEach(elm => {
      elm.classList.remove('pulse');
      void elm.offsetWidth; // reinicia animación
      elm.classList.add('pulse');
    });
    const time = state.rates.updatedAt.toLocaleTimeString('es-PE', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    entry.els.updatedText.textContent = `Actualizado a las ${time}`;
    recalculate();
  }

  function setOp(op) {
    entry.opType = op;
    entry.els.tabVenta.classList.toggle('active', op === 'venta');
    entry.els.tabCompra.classList.toggle('active', op === 'compra');
    entry.els.tabVenta.setAttribute('aria-selected', op === 'venta');
    entry.els.tabCompra.setAttribute('aria-selected', op === 'compra');
    updatePills();
    entry.els.inputSend.value = '';
    entry.els.inputReceive.value = '';
  }

  entry.els.tabVenta.addEventListener('click', () => setOp('venta'));
  entry.els.tabCompra.addEventListener('click', () => setOp('compra'));
  entry.els.btnSwap.addEventListener('click', () => setOp(entry.opType === 'venta' ? 'compra' : 'venta'));
  entry.els.inputSend.addEventListener('input', () => { entry.lastEdited = 'send'; recalculate(); });
  entry.els.inputReceive.addEventListener('input', () => { entry.lastEdited = 'receive'; recalculate(); });
  entry.els.btnStart.addEventListener('click', () => handleStartOperation(entry));

  updatePills();
  renderRates();
  entry.renderRates = renderRates;
  state.calculators[prefix] = entry;
  return entry;
}

function renderRatesInAllCalculators() {
  Object.values(state.calculators).forEach(entry => entry.renderRates());
}

function handleStartOperation(entry) {
  if (!state.currentUser) {
    showToast('Inicia sesión para continuar con tu operación.', 'warning');
    openModal('modalLogin');
    return;
  }
  const sendVal = parseFloat(entry.els.inputSend.value.replace(',', '.'));
  const receiveVal = parseFloat(entry.els.inputReceive.value.replace(',', '.'));
  if (isNaN(sendVal) || sendVal <= 0 || isNaN(receiveVal) || receiveVal <= 0) {
    showToast('Ingresa un monto válido para continuar.', 'error');
    return;
  }
  const { send, receive } = entry.opType === 'venta' ? { send: 'PEN', receive: 'USD' } : { send: 'USD', receive: 'PEN' };
  const rate = entry.opType === 'venta' ? state.rates.venta : state.rates.compra;

  startOperationWizard({
    tipo: entry.opType,
    sendAmount: sendVal,
    sendCurrency: send,
    receiveAmount: receiveVal,
    receiveCurrency: receive,
    rate,
  });
}

/* ============================================================
   11. AUTENTICACIÓN
   ============================================================ */
function initAuthForms() {
  qs('#registerForm').addEventListener('submit', handleRegisterSubmit);
  qs('#loginForm').addEventListener('submit', handleLoginSubmit);
  qs('#forgotForm').addEventListener('submit', handleForgotSubmit);
  qs('#btnLogout').addEventListener('click', handleLogout);
}

function handleRegisterSubmit(e) {
  e.preventDefault();
  const nombres = qs('#regNombres').value;
  const apellidos = qs('#regApellidos').value;
  const tipoDoc = qs('#regTipoDoc').value;
  const numDoc = qs('#regNumDoc').value;
  const ocupacion = qs('#regOcupacion').value;
  const pep = qs('input[name="pep"]:checked');
  const prefijo = qs('#regPrefijo').value;
  const celular = qs('#regCelular').value;
  const email = qs('#regEmail').value;
  const password = qs('#regPassword').value;
  const password2 = qs('#regPassword2').value;
  const terms = qs('#regTerms').checked;

  let valid = true;
  const check = (cond, groupId) => { setFieldError(groupId, !cond); if (!cond) valid = false; };

  check(Validators.notEmpty(nombres), 'grpNombres');
  check(Validators.notEmpty(apellidos), 'grpApellidos');
  check(Validators.notEmpty(tipoDoc), 'grpTipoDoc');
  check(Validators.docNumber(numDoc), 'grpNumDoc');
  check(Validators.notEmpty(ocupacion), 'grpOcupacion');
  check(!!pep, 'grpPep');
  check(Validators.phone(celular), 'grpCelular');
  check(Validators.email(email), 'grpEmail');
  check(Validators.password(password), 'grpPassword');
  check(password === password2 && password2.length > 0, 'grpPassword2');
  check(terms, 'grpTerms');

  const alertSlot = qs('#registerAlertSlot');
  alertSlot.innerHTML = '';

  if (UsersStore.findByEmail(email)) {
    valid = false;
    setFieldError('grpEmail', true);
    alertSlot.innerHTML = '<div class="alert alert-error">⚠ Ya existe una cuenta registrada con este correo.</div>';
  }

  if (!valid) {
    if (!alertSlot.innerHTML) {
      alertSlot.innerHTML = '<div class="alert alert-error">⚠ Revisa los campos marcados en rojo.</div>';
    }
    return;
  }

  // NOTA: en un backend real, la contraseña se debe enviar por HTTPS y
  // almacenarse hasheada (bcrypt/argon2) en el servidor, nunca en texto
  // plano ni en localStorage. Aquí se simula solo con fines de demo.
  const user = {
    id: uid('user'),
    nombres, apellidos, tipoDoc, numDoc, ocupacion,
    pep: pep.value, prefijo, celular,
    email, password,
    createdAt: new Date().toISOString(),
  };
  UsersStore.add(user);
  showToast('¡Cuenta creada exitosamente! Ya puedes iniciar sesión.', 'success');
  closeModal('modalRegister');
  qs('#registerForm').reset();
  loginUser(user);
}

function handleLoginSubmit(e) {
  e.preventDefault();
  const email = qs('#loginEmail').value;
  const password = qs('#loginPassword').value;
  let valid = true;
  setFieldError('grpLoginEmail', !Validators.email(email)); if (!Validators.email(email)) valid = false;
  setFieldError('grpLoginPassword', !Validators.notEmpty(password)); if (!Validators.notEmpty(password)) valid = false;

  const alertSlot = qs('#loginAlertSlot');
  alertSlot.innerHTML = '';
  if (!valid) return;

  // BACKEND: reemplazar por una llamada POST /api/auth/login que valide
  // credenciales en el servidor y devuelva un token de sesión (JWT, etc).
  const user = UsersStore.findByEmail(email);
  if (!user || user.password !== password) {
    alertSlot.innerHTML = '<div class="alert alert-error">⚠ Correo o contraseña incorrectos.</div>';
    return;
  }
  closeModal('modalLogin');
  qs('#loginForm').reset();
  loginUser(user);
  showToast(`¡Bienvenido de nuevo, ${user.nombres}!`, 'success');
}

function handleForgotSubmit(e) {
  e.preventDefault();
  const email = qs('#forgotEmail').value;
  const valid = Validators.email(email);
  setFieldError('grpForgotEmail', !valid);
  const alertSlot = qs('#forgotAlertSlot');
  alertSlot.innerHTML = '';
  if (!valid) return;
  // BACKEND: reemplazar por POST /api/auth/forgot-password
  alertSlot.innerHTML = '<div class="alert alert-success">✅ Si el correo existe, te enviamos instrucciones para restablecer tu contraseña.</div>';
  qs('#forgotForm').reset();
}

function loginUser(user) {
  state.currentUser = user;
  SessionStore.set(user.id);
  syncHeaderAuthState();
  showDashboard();
}

function handleLogout() {
  state.currentUser = null;
  SessionStore.clear();
  syncHeaderAuthState();
  showLanding();
  showToast('Sesión cerrada correctamente.', 'success');
}

function restoreSession() {
  const session = SessionStore.get();
  if (!session) return;
  const user = UsersStore.all().find(u => u.id === session.userId);
  if (user) {
    state.currentUser = user;
    syncHeaderAuthState();
  }
}

function syncHeaderAuthState() {
  const guest = qs('#guestActions');
  const userActions = qs('#userActions');
  if (state.currentUser) {
    guest.classList.add('hidden');
    userActions.classList.remove('hidden');
    const initial = state.currentUser.nombres.charAt(0).toUpperCase();
    qs('#userAvatarInitial').textContent = initial;
    qs('#userChipName').textContent = state.currentUser.nombres;
  } else {
    guest.classList.remove('hidden');
    userActions.classList.add('hidden');
  }
}

/* ============================================================
   12. NAVEGACIÓN DE VISTAS (Landing <-> Dashboard)
   ============================================================ */
function showLanding() {
  qs('#landingView').classList.remove('hidden');
  qs('#dashboardView').classList.add('hidden');
  window.scrollTo({ top: 0 });
}

function showDashboard() {
  if (!state.currentUser) { openModal('modalLogin'); return; }
  qs('#landingView').classList.add('hidden');
  qs('#dashboardView').classList.remove('hidden');
  window.scrollTo({ top: 0 });

  const u = state.currentUser;
  qs('#sidebarUserName').textContent = `${u.nombres} ${u.apellidos}`;
  qs('#sidebarUserDoc').textContent = `${u.tipoDoc} ${u.numDoc}`;
  qs('#sidebarAvatar').textContent = u.nombres.charAt(0).toUpperCase();

  renderDashboardView('operar');
}

function initSidebar() {
  qsa('.side-link[data-view]').forEach(btn => {
    btn.addEventListener('click', () => {
      renderDashboardView(btn.dataset.view);
      toggleSidebar(false);
    });
  });

  const toggleGroup = (toggleId, submenuId) => {
    qs(`#${toggleId}`).addEventListener('click', () => {
      qs(`#${toggleId}`).classList.toggle('open');
      qs(`#${submenuId}`).classList.toggle('hidden');
    });
  };
  toggleGroup('toggleCuentas', 'submenuCuentas');
  toggleGroup('toggleEmpresas', 'submenuEmpresas');

  qs('#sidebarBackdrop').addEventListener('click', () => toggleSidebar(false));
}

function setActiveSideLink(view) {
  qsa('.side-link[data-view]').forEach(btn => btn.classList.toggle('active', btn.dataset.view === view));
}

/* ============================================================
   13. RENDER DE VISTAS DEL DASHBOARD
   ============================================================ */
function renderDashboardView(view) {
  setActiveSideLink(view);
  // Si salimos de la vista "operar", eliminamos su calculadora activa.
  delete state.calculators.dash;

  const content = qs('#dashboardContent');
  const renderers = {
    'operar': renderViewOperar,
    'operaciones': renderViewOperaciones,
    'cuentas-propias': () => renderViewCuentas(true),
    'cuentas-terceros': () => renderViewCuentas(false),
    'agregar-cuenta': () => { openModal('modalAddAccount'); renderViewCuentas(true); },
    'perfil': renderViewPerfil,
    'agregar-empresa': () => { openModal('modalAddCompany'); renderViewEmpresas(); },
    'mis-empresas': renderViewEmpresas,
  };
  (renderers[view] || renderViewOperar)();
  content.scrollTop = 0;
}

function renderViewOperar() {
  const content = qs('#dashboardContent');
  content.innerHTML = `
    <div class="dash-header">
      <h1>Inicia tu operación</h1>
      <p>Cotiza tu cambio de USD/PEN al mejor tipo de cambio del mercado.</p>
    </div>
    <div class="calculator-card card" style="max-width:520px;">
      <div class="op-toggle" role="tablist" aria-label="Tipo de operación">
        <button type="button" class="active" id="dashTabVenta" data-op="venta" role="tab">Vendemos dólares</button>
        <button type="button" id="dashTabCompra" data-op="compra" role="tab">Compramos dólares</button>
      </div>
      <div class="rate-banner">
        <div class="rate-item"><div class="rate-label">Compra</div><div class="rate-value" id="dashRateCompra">--</div></div>
        <div class="rate-divider"></div>
        <div class="rate-item"><div class="rate-label">Venta</div><div class="rate-value" id="dashRateVenta">--</div></div>
      </div>
      <div class="rate-status"><span class="live-dot"></span><span id="dashRateUpdatedText">Actualizando…</span></div>
      <div class="calc-field">
        <label for="dashInputSend">Tú envías</label>
        <div class="calc-field-row">
          <input type="text" inputmode="decimal" id="dashInputSend" placeholder="0.00" autocomplete="off" />
          <span class="currency-pill" id="dashPillSend">🇵🇪 PEN</span>
        </div>
      </div>
      <div class="calc-swap">
        <button type="button" id="dashBtnSwap" aria-label="Invertir operación">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none"><path d="M7 7h11l-3-3M17 17H6l3 3" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </button>
      </div>
      <div class="calc-field">
        <label for="dashInputReceive">Tú recibes</label>
        <div class="calc-field-row">
          <input type="text" inputmode="decimal" id="dashInputReceive" placeholder="0.00" autocomplete="off" />
          <span class="currency-pill" id="dashPillReceive">🇺🇸 USD</span>
        </div>
      </div>
      <div class="calc-note"><span>💡</span><span>Consulta por tipo de cambio especial para montos mayores a US$ 5,000.</span></div>
      <div class="calc-cta"><button class="btn btn-primary btn-block" id="dashBtnStart">Iniciar operación</button></div>
    </div>
  `;
  createCalculator('dash');
}

function renderViewOperaciones() {
  const ops = OperationsStore.byUser(state.currentUser.id);
  const content = qs('#dashboardContent');
  const statusBadge = (status) => ({
    pendiente_transferencia: '<span class="badge badge-warning">Pendiente de transferencia</span>',
    pendiente_comprobante: '<span class="badge badge-warning">Pendiente de comprobante</span>',
    en_validacion: '<span class="badge badge-info">En validación</span>',
    completada: '<span class="badge badge-success">Completada</span>',
    cancelada: '<span class="badge badge-danger">Cancelada</span>',
  }[status] || status);

  content.innerHTML = `
    <div class="dash-header"><h1>Mis operaciones</h1><p>Historial de tus operaciones de cambio realizadas en VCash.</p></div>
    <div class="stat-grid">
      <div class="stat-card card"><div class="stat-label">Total operaciones</div><div class="stat-value">${ops.length}</div></div>
      <div class="stat-card card"><div class="stat-label">En validación</div><div class="stat-value">${ops.filter(o => o.status === 'en_validacion').length}</div></div>
      <div class="stat-card card"><div class="stat-label">Completadas</div><div class="stat-value">${ops.filter(o => o.status === 'completada').length}</div></div>
    </div>
    <div class="card">
      ${ops.length === 0 ? `
        <div class="empty-state"><div class="icon">📭</div><p>Aún no tienes operaciones registradas.</p></div>
      ` : `
        <div class="table-wrap">
          <table class="data-table">
            <thead><tr><th>Fecha</th><th>Tipo</th><th>Envías</th><th>Recibes</th><th>T. Cambio</th><th>Estado</th></tr></thead>
            <tbody>
              ${ops.map(o => `
                <tr>
                  <td>${formatDate(o.createdAt)}</td>
                  <td>${o.tipo === 'venta' ? 'Compra de USD (VCash vende)' : 'Venta de USD (VCash compra)'}</td>
                  <td>${formatMoney(o.sendAmount, o.sendCurrency)}</td>
                  <td>${formatMoney(o.receiveAmount, o.receiveCurrency)}</td>
                  <td>${formatRate(o.rate)}</td>
                  <td>${statusBadge(o.status)}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      `}
    </div>
  `;
}

function renderViewCuentas(esPropia) {
  const accounts = AccountsStore.byUser(state.currentUser.id).filter(a => a.esPropia === esPropia);
  const content = qs('#dashboardContent');
  content.innerHTML = `
    <div class="section-toolbar">
      <div class="dash-header" style="margin-bottom:0;">
        <h1>${esPropia ? 'Cuentas propias' : 'Cuentas de terceros'}</h1>
        <p>${esPropia ? 'Cuentas bancarias a tu nombre para recibir tu cambio.' : 'Cuentas bancarias de terceros autorizadas para recibir tu cambio.'}</p>
      </div>
      <button class="btn btn-primary" id="btnGoAddAccount">+ Agregar cuenta</button>
    </div>
    <div class="account-card-list">
      ${accounts.map(a => `
        <div class="account-card card">
          <span class="acc-tag badge ${a.moneda === 'USD' ? 'badge-info' : 'badge-success'}">${a.moneda}</span>
          <div class="bank-name">${escapeHtml(a.banco)}</div>
          <div class="acc-detail">${escapeHtml(a.tipoCuenta)}</div>
          <div class="acc-detail">N° ${escapeHtml(a.numero)}</div>
          <div class="acc-detail">CCI ${escapeHtml(a.cci)}</div>
          <div class="acc-detail">Titular: ${escapeHtml(a.titular)}</div>
        </div>
      `).join('')}
      <button class="add-account-tile" id="btnAddAccountTile">
        <span style="font-size:1.6rem;">＋</span>
        <span>Agregar cuenta</span>
      </button>
    </div>
  `;
  const openAddModal = () => openModal('modalAddAccount');
  qs('#btnGoAddAccount').addEventListener('click', openAddModal);
  qs('#btnAddAccountTile').addEventListener('click', openAddModal);
}

function renderViewPerfil() {
  const u = state.currentUser;
  const content = qs('#dashboardContent');
  const tipoDocLabel = { DNI: 'DNI', CE: 'Carnet de Extranjería', PAS: 'Pasaporte' }[u.tipoDoc] || u.tipoDoc;
  content.innerHTML = `
    <div class="dash-header"><h1>Mi perfil</h1><p>Esta es la información registrada en tu cuenta VCash.</p></div>
    <div class="profile-grid">
      <div class="profile-item card"><div class="label">Nombres</div><div class="value">${escapeHtml(u.nombres)}</div></div>
      <div class="profile-item card"><div class="label">Apellidos</div><div class="value">${escapeHtml(u.apellidos)}</div></div>
      <div class="profile-item card"><div class="label">Tipo de documento</div><div class="value">${tipoDocLabel}</div></div>
      <div class="profile-item card"><div class="label">N° de documento</div><div class="value">${escapeHtml(u.numDoc)}</div></div>
      <div class="profile-item card"><div class="label">Ocupación</div><div class="value">${escapeHtml(u.ocupacion)}</div></div>
      <div class="profile-item card"><div class="label">Persona expuesta políticamente</div><div class="value">${u.pep === 'si' ? 'Sí' : 'No'}</div></div>
      <div class="profile-item card"><div class="label">Celular</div><div class="value">${u.prefijo} ${escapeHtml(u.celular)}</div></div>
      <div class="profile-item card"><div class="label">Correo electrónico</div><div class="value">${escapeHtml(u.email)}</div></div>
    </div>
  `;
}

function renderViewEmpresas() {
  const companies = CompaniesStore.byUser(state.currentUser.id);
  const content = qs('#dashboardContent');
  content.innerHTML = `
    <div class="section-toolbar">
      <div class="dash-header" style="margin-bottom:0;"><h1>Mis empresas</h1><p>Empresas vinculadas a tu cuenta para operar a nombre de ellas.</p></div>
      <button class="btn btn-primary" id="btnGoAddCompany">+ Agregar empresa</button>
    </div>
    ${companies.length === 0 ? `
      <div class="card"><div class="empty-state"><div class="icon">🏢</div><p>Aún no has agregado ninguna empresa.</p></div></div>
    ` : `
      <div class="table-wrap card">
        <table class="data-table">
          <thead><tr><th>Razón social</th><th>RUC</th><th>Representante legal</th><th>Correo</th><th>Teléfono</th></tr></thead>
          <tbody>
            ${companies.map(c => `
              <tr>
                <td>${escapeHtml(c.razonSocial)}</td>
                <td>${escapeHtml(c.ruc)}</td>
                <td>${escapeHtml(c.representante)}</td>
                <td>${escapeHtml(c.email)}</td>
                <td>${escapeHtml(c.telefono)}</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    `}
  `;
  qs('#btnGoAddCompany').addEventListener('click', () => openModal('modalAddCompany'));
}

/* ============================================================
   14. CUENTAS BANCARIAS — formulario
   ============================================================ */
function initAddAccountForm() {
  qs('#addAccountForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const banco = qs('#accBanco').value;
    const tipoCuenta = qs('#accTipoCuenta').value;
    const moneda = qs('#accMoneda').value;
    const numero = qs('#accNumero').value;
    const cci = qs('#accCci').value;
    const titular = qs('#accTitular').value;
    const docTitular = qs('#accDocTitular').value;
    const esPropia = qs('input[name="accTitularType"]:checked').value === 'propia';

    let valid = true;
    const check = (cond, groupId) => { setFieldError(groupId, !cond); if (!cond) valid = false; };
    check(Validators.notEmpty(banco), 'grpAccBanco');
    check(Validators.notEmpty(tipoCuenta), 'grpAccTipoCuenta');
    check(Validators.notEmpty(moneda), 'grpAccMoneda');
    check(Validators.notEmpty(numero), 'grpAccNumero');
    check(Validators.cci(cci), 'grpAccCci');
    check(Validators.notEmpty(titular), 'grpAccTitular');
    check(Validators.docNumber(docTitular), 'grpAccDocTitular');
    if (!valid) {
      qs('#addAccountAlertSlot').innerHTML = '<div class="alert alert-error">⚠ Revisa los campos marcados en rojo.</div>';
      return;
    }

    const account = {
      id: uid('acc'), userId: state.currentUser.id,
      banco, tipoCuenta, moneda, numero, cci, titular, docTitular, esPropia,
      createdAt: new Date().toISOString(),
    };
    AccountsStore.add(account);
    showToast('Cuenta bancaria agregada correctamente.', 'success');
    closeModal('modalAddAccount');
    e.target.reset();
    qs('#addAccountAlertSlot').innerHTML = '';

    // Si el wizard de operación está abierto esperando cuenta, refrescamos la lista.
    if (state.currentOperation && qs('#modalOperation').classList.contains('open')) {
      renderWizardStep2();
    } else if (!qs('#dashboardView').classList.contains('hidden')) {
      renderDashboardView(esPropia ? 'cuentas-propias' : 'cuentas-terceros');
    }
  });
}

function initAddCompanyForm() {
  qs('#addCompanyForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const razonSocial = qs('#empRazon').value;
    const ruc = qs('#empRuc').value;
    const representante = qs('#empRepresentante').value;
    const email = qs('#empEmail').value;
    const telefono = qs('#empTelefono').value;

    let valid = true;
    const check = (cond, groupId) => { setFieldError(groupId, !cond); if (!cond) valid = false; };
    check(Validators.notEmpty(razonSocial), 'grpEmpRazon');
    check(Validators.ruc(ruc), 'grpEmpRuc');
    check(Validators.notEmpty(representante), 'grpEmpRepresentante');
    check(Validators.email(email), 'grpEmpEmail');
    check(Validators.phone(telefono.replace(/\s/g, '')), 'grpEmpTelefono');
    if (!valid) {
      qs('#addCompanyAlertSlot').innerHTML = '<div class="alert alert-error">⚠ Revisa los campos marcados en rojo.</div>';
      return;
    }

    CompaniesStore.add({
      id: uid('emp'), userId: state.currentUser.id,
      razonSocial, ruc, representante, email, telefono,
      createdAt: new Date().toISOString(),
    });
    showToast('Empresa agregada correctamente.', 'success');
    closeModal('modalAddCompany');
    e.target.reset();
    qs('#addCompanyAlertSlot').innerHTML = '';
    if (!qs('#dashboardView').classList.contains('hidden')) renderDashboardView('mis-empresas');
  });
}

/* ============================================================
   15. FLUJO DE OPERACIÓN (WIZARD + CRONÓMETRO)
   ============================================================ */
function startOperationWizard(details) {
  state.currentOperation = {
    id: uid('op'),
    userId: state.currentUser.id,
    tipo: details.tipo,
    sendAmount: details.sendAmount,
    sendCurrency: details.sendCurrency,
    receiveAmount: details.receiveAmount,
    receiveCurrency: details.receiveCurrency,
    rate: details.rate,
    destinationAccountId: null,
    status: 'borrador',
    proofFileName: null,
    createdAt: null,
  };
  goToWizardStep(1);
  openModal('modalOperation');
}

function goToWizardStep(step) {
  qsa('.op-step-dot').forEach(dot => {
    const n = Number(dot.dataset.step);
    dot.classList.toggle('active', n === step);
    dot.classList.toggle('done', n < step);
  });
  const renderers = { 1: renderWizardStep1, 2: renderWizardStep2, 3: renderWizardStep3 };
  (renderers[step] || renderWizardStep1)();
}

function renderWizardStep1() {
  const op = state.currentOperation;
  const content = qs('#opStepContent');
  content.innerHTML = `
    <div class="summary-list">
      <div class="summary-row"><span class="label">Operación</span><span>${op.tipo === 'venta' ? 'Compra de dólares (VCash te vende USD)' : 'Venta de dólares (VCash te compra USD)'}</span></div>
      <div class="summary-row"><span class="label">Tipo de cambio aplicado</span><span>${formatRate(op.rate)}</span></div>
      <div class="summary-row"><span class="label">Tú envías</span><span>${formatMoney(op.sendAmount, op.sendCurrency)}</span></div>
      <div class="summary-row"><span class="label">Tú recibes</span><span>${formatMoney(op.receiveAmount, op.receiveCurrency)}</span></div>
    </div>
    <div class="calc-note"><span>⏱️</span><span>Al confirmar, tendrás <strong>7 minutos</strong> para realizar la transferencia antes de que la operación se cancele automáticamente.</span></div>
    <div class="wizard-actions">
      <button class="btn btn-outline" id="btnCancelWizard1">Cancelar</button>
      <button class="btn btn-primary" id="btnConfirmWizard1">Confirmar e iniciar operación</button>
    </div>
  `;
  qs('#btnCancelWizard1').addEventListener('click', () => closeModal('modalOperation'));
  qs('#btnConfirmWizard1').addEventListener('click', () => {
    op.status = 'pendiente_transferencia';
    op.createdAt = new Date().toISOString();
    OperationsStore.add({ ...op });
    startOperationTimer();
    goToWizardStep(2);
  });
}

function startOperationTimer() {
  clearInterval(state.timerInterval);
  state.timeLeft = OPERATION_DURATION_SECONDS;
  updateTimerDisplay();
  state.timerInterval = setInterval(() => {
    state.timeLeft--;
    updateTimerDisplay();
    if (state.timeLeft <= 0) {
      clearInterval(state.timerInterval);
      cancelOperationByTimeout();
    }
  }, 1000);
}

function updateTimerDisplay() {
  const box = qs('#timerBox');
  const valueEl = qs('#timerValue');
  if (!box || !valueEl) return;
  const m = Math.floor(state.timeLeft / 60).toString().padStart(2, '0');
  const s = (state.timeLeft % 60).toString().padStart(2, '0');
  valueEl.textContent = `${m}:${s}`;
  box.classList.toggle('warning', state.timeLeft <= 120 && state.timeLeft > 30);
  box.classList.toggle('danger', state.timeLeft <= 30);
}

function cancelOperationByTimeout() {
  const op = state.currentOperation;
  if (!op) return;
  op.status = 'cancelada';
  OperationsStore.update(op.id, { status: 'cancelada' });
  renderWizardResult({
    icon: '⏰', iconClass: 'danger',
    title: 'Operación cancelada',
    message: 'El tiempo para realizar la transferencia ha finalizado y la operación fue cancelada automáticamente. Puedes iniciar una nueva operación cuando gustes.',
  });
}

function renderWizardStep2() {
  const op = state.currentOperation;
  const bank = VCASH_BANK_ACCOUNTS[op.sendCurrency];
  const myAccounts = AccountsStore.byUser(state.currentUser.id).filter(a => a.moneda === op.receiveCurrency);
  const content = qs('#opStepContent');

  content.innerHTML = `
    <div class="timer-box" id="timerBox">
      <div class="timer-label">Tiempo restante para transferir</div>
      <div class="timer-value" id="timerValue">07:00</div>
    </div>

    <div class="warning-strip">
      <span>⚠️</span>
      <span>Solo se aceptan <strong>transferencias bancarias</strong>. No se aceptan depósitos en ventanilla ni en agente.</span>
    </div>

    <p style="font-size:0.85rem;font-weight:700;color:var(--color-text-soft);margin-bottom:8px;">Transfiere ${formatMoney(op.sendAmount, op.sendCurrency)} a la siguiente cuenta:</p>
    <div class="bank-details">
      <div class="row"><span class="k">Banco</span><span class="v">${bank.banco}</span></div>
      <div class="row"><span class="k">Tipo de cuenta</span><span class="v">${bank.tipoCuenta}</span></div>
      <div class="row"><span class="k">N° de cuenta</span><span class="v">${bank.numero} <button class="copy-btn" data-copy="${bank.numero}">Copiar</button></span></div>
      <div class="row"><span class="k">CCI</span><span class="v">${bank.cci} <button class="copy-btn" data-copy="${bank.cci}">Copiar</button></span></div>
      <div class="row"><span class="k">Titular</span><span class="v">${bank.titular}</span></div>
    </div>

    <p style="font-size:0.85rem;font-weight:700;color:var(--color-text-soft);margin-bottom:8px;">¿En qué cuenta deseas recibir tu ${op.receiveCurrency === 'USD' ? 'dólares' : 'soles'}?</p>
    <div class="account-select-list" id="accountSelectList">
      ${myAccounts.length === 0 ? `<p style="font-size:0.85rem;color:var(--color-text-muted);">Aún no tienes cuentas en ${op.receiveCurrency} registradas.</p>` : myAccounts.map(a => `
        <div class="account-select-item" data-account-id="${a.id}">
          <div class="info"><b>${escapeHtml(a.banco)} · ${escapeHtml(a.tipoCuenta)}</b><span>N° ${escapeHtml(a.numero)} · ${escapeHtml(a.titular)}</span></div>
          <span class="badge ${a.esPropia ? 'badge-success' : 'badge-info'}">${a.esPropia ? 'Propia' : 'Tercero'}</span>
        </div>
      `).join('')}
    </div>
    <button type="button" class="link-btn" id="btnAddAccountInline" style="margin-bottom:18px;">+ Agregar una nueva cuenta</button>

    <div class="wizard-actions">
      <button class="btn btn-outline" id="btnCancelWizard2">Cancelar operación</button>
      <button class="btn btn-primary" id="btnConfirmTransfer" disabled>Ya realicé la transferencia</button>
    </div>
  `;

  updateTimerDisplay();

  qsa('.copy-btn').forEach(btn => btn.addEventListener('click', () => {
    navigator.clipboard?.writeText(btn.dataset.copy).then(() => showToast('Copiado al portapapeles', 'success', 1800));
  }));

  qsa('.account-select-item').forEach(item => item.addEventListener('click', () => {
    qsa('.account-select-item').forEach(i => i.classList.remove('selected'));
    item.classList.add('selected');
    op.destinationAccountId = item.dataset.accountId;
    qs('#btnConfirmTransfer').disabled = false;
  }));

  qs('#btnAddAccountInline').addEventListener('click', () => openModal('modalAddAccount'));

  qs('#btnCancelWizard2').addEventListener('click', () => {
    clearInterval(state.timerInterval);
    op.status = 'cancelada';
    OperationsStore.update(op.id, { status: 'cancelada' });
    renderWizardResult({
      icon: '✕', iconClass: 'danger',
      title: 'Operación cancelada',
      message: 'Has cancelado la operación. Puedes iniciar una nueva cuando lo desees.',
    });
  });

  qs('#btnConfirmTransfer').addEventListener('click', () => {
    if (!op.destinationAccountId) { showToast('Selecciona una cuenta para recibir tu cambio.', 'warning'); return; }
    clearInterval(state.timerInterval);
    op.status = 'pendiente_comprobante';
    OperationsStore.update(op.id, { status: 'pendiente_comprobante', destinationAccountId: op.destinationAccountId });
    goToWizardStep(3);
  });
}

function renderWizardStep3() {
  const content = qs('#opStepContent');
  content.innerHTML = `
    <p style="font-size:0.9rem;color:var(--color-text-soft);margin-bottom:14px;">Adjunta el comprobante o constancia de tu transferencia para validar tu operación.</p>
    <label class="file-drop" id="fileDrop">
      <span id="fileDropText">📎 Haz clic para adjuntar tu comprobante (imagen o PDF)</span>
      <input type="file" id="proofInput" accept="image/*,application/pdf" />
    </label>
    <div id="proofError" class="field-error" style="display:none;margin-top:8px;">⚠ Debes adjuntar un comprobante para continuar.</div>

    <div class="form-group" style="margin-top:16px;">
      <label for="proofRef">N° de operación / referencia (opcional)</label>
      <input type="text" class="form-control" id="proofRef" placeholder="Ej. 0000123456" />
    </div>

    <div class="wizard-actions">
      <button class="btn btn-outline" id="btnBackWizard3">Volver</button>
      <button class="btn btn-primary" id="btnConfirmProof">Confirmar transferencia</button>
    </div>
  `;

  const fileDrop = qs('#fileDrop');
  const fileInput = qs('#proofInput');
  let attachedFile = null;

  fileDrop.addEventListener('click', (e) => { if (e.target !== fileInput) fileInput.click(); });
  fileInput.addEventListener('change', () => {
    if (fileInput.files.length) {
      attachedFile = fileInput.files[0];
      fileDrop.classList.add('has-file');
      qs('#fileDropText').textContent = `✅ ${attachedFile.name}`;
      qs('#proofError').style.display = 'none';
    }
  });
  ['dragover', 'dragleave', 'drop'].forEach(evt => {
    fileDrop.addEventListener(evt, (e) => {
      e.preventDefault();
      fileDrop.classList.toggle('drag-over', evt === 'dragover');
      if (evt === 'drop' && e.dataTransfer.files.length) {
        fileInput.files = e.dataTransfer.files;
        fileInput.dispatchEvent(new Event('change'));
      }
    });
  });

  qs('#btnBackWizard3').addEventListener('click', () => goToWizardStep(2));

  qs('#btnConfirmProof').addEventListener('click', () => {
    if (!attachedFile) {
      qs('#proofError').style.display = 'flex';
      showToast('Adjunta tu comprobante de transferencia.', 'error');
      return;
    }
    const btn = qs('#btnConfirmProof');
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner"></span> Enviando…';

    const op = state.currentOperation;
    // BACKEND: aquí se debería subir `attachedFile` a un storage (S3, etc.)
    // mediante FormData y guardar la URL devuelta por el servidor.
    setTimeout(() => {
      op.status = 'en_validacion';
      OperationsStore.update(op.id, { status: 'en_validacion', proofFileName: attachedFile.name });
      renderWizardResult({
        icon: '⏳', iconClass: 'info',
        title: 'Estamos validando tu operación',
        message: 'Luego de verificar la transferencia, realizaremos el abono en la cuenta indicada. Te avisaremos por correo y WhatsApp cuando esté lista.',
      });
    }, 1200);
  });
}

function renderWizardResult({ icon, iconClass, title, message }) {
  qsa('.op-step-dot').forEach(dot => dot.classList.toggle('active', Number(dot.dataset.step) === 4));
  const content = qs('#opStepContent');
  content.innerHTML = `
    <div class="result-panel">
      <div class="result-icon ${iconClass}">${icon}</div>
      <h3>${title}</h3>
      <p>${message}</p>
      <div class="wizard-actions" style="margin-top:22px;">
        <button class="btn btn-primary btn-block" id="btnResultClose">Ir a Mis operaciones</button>
      </div>
    </div>
  `;
  qs('#btnResultClose').addEventListener('click', () => {
    closeModal('modalOperation');
    state.currentOperation = null;
    if (!qs('#dashboardView').classList.contains('hidden')) {
      renderDashboardView('operaciones');
    } else {
      showDashboard();
      renderDashboardView('operaciones');
    }
  });
}

function initOperationWizard() {
  qs('#btnCloseOperation').addEventListener('click', () => {
    const op = state.currentOperation;
    if (op && (op.status === 'pendiente_transferencia' || op.status === 'pendiente_comprobante')) {
      const confirmClose = confirm('Si cierras ahora, tu operación en curso será cancelada. ¿Deseas continuar?');
      if (!confirmClose) return;
      clearInterval(state.timerInterval);
      OperationsStore.update(op.id, { status: 'cancelada' });
    }
    clearInterval(state.timerInterval);
    state.currentOperation = null;
    closeModal('modalOperation');
  });
}

/* ============================================================
   16. TRADINGVIEW WIDGET
   ============================================================ */
function initTradingViewWidget() {
  const container = qs('#tradingview-widget-container');
  if (!container || typeof TradingView === 'undefined') return;
  new TradingView.widget({
    autosize: true,
    symbol: 'FX_IDC:USDPEN',
    interval: '60',
    timezone: 'America/Lima',
    theme: 'light',
    style: '3',
    locale: 'es',
    toolbar_bg: '#f4f8f7',
    enable_publishing: false,
    hide_top_toolbar: false,
    hide_legend: false,
    save_image: false,
    container_id: 'tradingview-widget-container',
  });
}

/* ============================================================
   17. WHATSAPP FLOTANTE
   ============================================================ */
function initWhatsAppBubble() {
  const bubble = qs('#whatsappFloat');
  setTimeout(() => bubble.classList.add('show-tip'), 2500);
  setTimeout(() => bubble.classList.remove('show-tip'), 8000);
}

/* ============================================================
   18. INICIALIZACIÓN
   ============================================================ */
document.addEventListener('DOMContentLoaded', () => {
  initHeader();
  initModals();
  initAuthForms();
  initSidebar();
  initAddAccountForm();
  initAddCompanyForm();
  initOperationWizard();
  initWhatsAppBubble();
  initTradingViewWidget();

  createCalculator('landing');
  startRatePolling();
  restoreSession();
});
