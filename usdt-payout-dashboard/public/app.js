/* USDT Payouts merchant dashboard. Vanilla JS, no build step. Server data is only ever written with textContent. */
(() => {
  'use strict';

  const PRESETS = [1000, 5000, 10000, 25000];
  const ADDRESS_PATTERNS = {
    TRC20: /^T[1-9A-HJ-NP-Za-km-z]{33}$/,
    BEP20: /^0x[0-9a-fA-F]{40}$/,
    ERC20: /^0x[0-9a-fA-F]{40}$/,
  };
  const PAGES = {
    overview: { title: 'Overview', sub: 'Balance, settlements and the live rate.' },
    withdraw: { title: 'Withdraw', sub: 'Convert INR to USDT and send it to a wallet you control.' },
    withdrawals: { title: 'Withdrawals', sub: 'Every withdrawal and where it stands.' },
    ledger: { title: 'Ledger', sub: 'Every change to your INR balance.' },
  };
  const STATUS_FILTERS = [
    ['all', 'All'],
    ['pending', 'Queued'],
    ['processing', 'Processing'],
    ['completed', 'Completed'],
    ['failed', 'Failed'],
  ];
  const STATUS_LABEL = { pending: 'Queued', processing: 'Processing', completed: 'Completed', failed: 'Failed' };
  const KIND_LABEL = { topup: 'Top-up', withdrawal_debit: 'Withdrawal', withdrawal_refund: 'Refund' };
  const QUOTE_ERRORS_THAT_CLEAR_QUOTE = ['quote_expired', 'quote_already_used', 'quote_not_found'];

  const state = {
    config: null,
    signedIn: false,
    page: null,
    network: 'TRC20',
    balanceInr: 0,
    maxInr: 500000,
    quote: null,
    idempotencyKey: null,
    submitting: false,
    filter: 'all',
    withdrawals: [],
    timers: {},
  };

  const $ = (id) => document.getElementById(id);
  const inrFormat = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' });
  const fmtInr = (value) => inrFormat.format(Number(value));
  const fmtUsdt = (value) =>
    `${Number(value).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 6 })} USDT`;
  const fmtTime = (iso) =>
    new Date(iso).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
  const shorten = (value, head = 8, tail = 6) =>
    value && value.length > head + tail + 1 ? `${value.slice(0, head)}…${value.slice(-tail)}` : value || '—';
  const uuid = () =>
    globalThis.crypto?.randomUUID
      ? crypto.randomUUID()
      : Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');

  function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
      if (key === 'text') node.textContent = value;
      else if (key === 'class') node.className = value;
      else node.setAttribute(key, value);
    }
    node.append(...children);
    return node;
  }

  const setText = (id, text) => {
    $(id).textContent = text;
  };
  const setError = (id, message) => {
    $(id).textContent = message || '';
  };
  const emptyRow = (columns, message) =>
    el('tr', {}, el('td', { colspan: String(columns), class: 'empty', text: message }));

  let toastTimer;
  function toast(message) {
    const node = $('toast');
    node.textContent = message;
    node.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      node.hidden = true;
    }, 4500);
  }

  async function api(method, path, body) {
    const init = { method, credentials: 'same-origin', headers: {} };
    if (body !== undefined) {
      init.headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const res = await fetch(path, init);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const error = new Error(data?.error?.message || `Request failed (${res.status})`);
      error.status = res.status;
      error.code = data?.error?.code;
      throw error;
    }
    return data;
  }

  const currentNetwork = () => state.config.networks.find((n) => n.id === state.network);

  // ----- routing and views -----

  function pageFromHash() {
    const name = location.hash.replace(/^#\/?/, '');
    return Object.hasOwn(PAGES, name) ? name : 'overview';
  }

  function showPage(name) {
    state.page = name;
    for (const section of document.querySelectorAll('[data-page]')) {
      section.hidden = section.dataset.page !== name;
    }
    for (const link of document.querySelectorAll('[data-route]')) {
      if (link.dataset.route === name) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    }
    setText('page-title', PAGES[name].title);
    setText('page-sub', PAGES[name].sub);
    document.title = `${PAGES[name].title} · USDT Payouts`;
  }

  function showLogin() {
    state.signedIn = false;
    stopTimers();
    clearQuote();
    $('app').hidden = true;
    $('login-view').hidden = false;
    $('login-form').password.value = '';
  }

  function showApp(merchant) {
    state.signedIn = true;
    setText('merchant-email', merchant.email);
    setText('avatar', merchant.email.charAt(0).toUpperCase());
    $('login-view').hidden = true;
    $('app').hidden = false;
    showPage(pageFromHash());
    refreshRate();
    refreshLists();
    startTimers();
  }

  window.addEventListener('hashchange', () => {
    if (state.signedIn) showPage(pageFromHash());
  });

  function startTimers() {
    stopTimers();
    state.timers.lists = setInterval(refreshLists, 4000);
    state.timers.rate = setInterval(refreshRate, 20000);
    state.timers.quote = setInterval(tickQuote, 1000);
  }

  function stopTimers() {
    Object.values(state.timers).forEach(clearInterval);
    state.timers = {};
  }

  // ----- data loading -----

  async function refreshLists() {
    if (!state.signedIn) return;
    try {
      const [summary, withdrawals, ledger] = await Promise.all([
        api('GET', '/api/summary'),
        api('GET', '/api/withdrawals'),
        api('GET', '/api/ledger'),
      ]);
      renderSummary(summary);
      state.withdrawals = withdrawals.withdrawals;
      renderRecent();
      renderWithdrawalsTable();
      renderLedger(ledger.entries);
    } catch (err) {
      if (err.status === 401) showLogin();
      else console.warn(err.message);
    }
  }

  async function refreshRate() {
    if (!state.signedIn) return;
    try {
      renderRate(await api('GET', '/api/rate'));
    } catch (err) {
      if (err.status === 401) return showLogin();
      $('rate-dot').classList.add('off');
      setText('rate-value', 'Unavailable');
      setText('rate-source', '');
      setText('stat-rate', 'Unavailable');
      setText('stat-rate-hint', err.message);
    }
  }

  // ----- rendering: overview and rate -----

  function renderSummary(s) {
    state.balanceInr = Number(s.balanceInr);
    setText('stat-balance', fmtInr(s.balanceInr));
    setText('stat-settled', fmtUsdt(s.settledUsdt));
    setText('stat-settled-count', `${s.settledCount} completed withdrawal${s.settledCount === 1 ? '' : 's'}`);
    setText('stat-inflight', String(s.openCount));
    setText('stat-inflight-hint', s.openCount ? `${fmtInr(s.openInr)} awaiting settlement` : 'Nothing pending');
    const badge = $('nav-open');
    badge.hidden = !s.openCount;
    badge.textContent = String(s.openCount);
  }

  function renderRate(rate) {
    const stale = rate.stale ? ' · cached' : '';
    $('rate-dot').classList.remove('off');
    setText('rate-value', `₹${Number(rate.rate).toFixed(2)}`);
    setText('rate-source', `${rate.label}${stale}`);
    setText('stat-rate', `₹${Number(rate.rate).toFixed(2)}`);
    setText('stat-rate-hint', `per USDT · ${rate.label}${rate.stale ? ' (cached)' : ''}`);
  }

  // ----- rendering: withdrawals and ledger -----

  function withdrawalRow(w, { compact }) {
    const status = el('td', { 'data-label': 'Status', class: 'status-cell' }, el('span', { class: `pill pill-${w.status}`, text: STATUS_LABEL[w.status] ?? w.status }));
    if (w.provider === 'sandbox') status.append(el('span', { class: 'tag', text: 'SANDBOX' }));
    if (w.failureReason) status.title = w.failureReason;
    if (w.txHash) status.title = `Transaction ${w.txHash}`;

    const cells = [el('td', { 'data-label': 'Created', text: fmtTime(w.createdAt) })];
    if (!compact) cells.push(el('td', { class: 'num', 'data-label': 'Amount', text: fmtInr(w.inrAmount) }));
    cells.push(el('td', { class: 'num', 'data-label': 'You receive', text: fmtUsdt(w.usdtNet) }));
    if (!compact) {
      cells.push(el('td', { 'data-label': 'Network', text: w.network }));
      cells.push(el('td', { class: 'mono', 'data-label': 'To', title: w.address, text: shorten(w.address) }));
    }
    cells.push(status);
    return el('tr', {}, ...cells);
  }

  function renderRecent() {
    const body = $('recent-body');
    body.replaceChildren();
    const list = state.withdrawals.slice(0, 5);
    if (!list.length) {
      body.append(emptyRow(3, 'No withdrawals yet. Start one from the Withdraw page.'));
      return;
    }
    for (const w of list) body.append(withdrawalRow(w, { compact: true }));
  }

  function buildFilters() {
    const wrap = $('filters');
    wrap.replaceChildren();
    for (const [value, label] of STATUS_FILTERS) {
      const button = el('button', {
        type: 'button',
        class: 'filter',
        text: label,
        'aria-pressed': String(value === state.filter),
      });
      button.addEventListener('click', () => {
        state.filter = value;
        buildFilters();
        renderWithdrawalsTable();
      });
      wrap.append(button);
    }
  }

  function renderWithdrawalsTable() {
    const body = $('wd-body');
    body.replaceChildren();
    const list = state.filter === 'all' ? state.withdrawals : state.withdrawals.filter((w) => w.status === state.filter);
    if (!list.length) {
      const message =
        state.filter === 'all' ? 'No withdrawals yet' : `No ${STATUS_LABEL[state.filter].toLowerCase()} withdrawals`;
      body.append(emptyRow(6, message));
      return;
    }
    for (const w of list) body.append(withdrawalRow(w, { compact: false }));
  }

  function renderLedger(entries) {
    const body = $('ledger-body');
    body.replaceChildren();
    if (!entries.length) {
      body.append(emptyRow(4, 'No ledger entries yet'));
      return;
    }
    for (const e of entries) {
      const negative = e.amountInr.startsWith('-');
      body.append(
        el(
          'tr',
          {},
          el('td', { 'data-label': 'Time', text: fmtTime(e.createdAt) }),
          el('td', { 'data-label': 'Type', text: KIND_LABEL[e.kind] ?? e.kind }),
          el('td', {
            class: `num ${negative ? 'neg' : 'pos'}`,
            'data-label': 'Amount',
            text: `${negative ? '−' : '+'}${fmtInr(e.amountInr.slice(1))}`,
          }),
          el('td', { class: 'wrap-text', 'data-label': 'Memo', text: e.memo }),
        ),
      );
    }
  }

  // ----- withdraw: form, networks, presets -----

  function renderNetworks() {
    const wrap = $('networks');
    wrap.replaceChildren();
    for (const n of state.config.networks) {
      const input = el('input', { type: 'radio', name: 'network', value: n.id, id: `net-${n.id}` });
      input.checked = n.id === state.network;
      input.addEventListener('change', () => {
        state.network = n.id;
        clearQuote();
        updateAddressHint();
      });
      wrap.append(
        el(
          'label',
          { class: 'seg', for: `net-${n.id}` },
          input,
          el('strong', { text: n.id }),
          el('small', { text: `${n.label} · fee ${fmtUsdt(n.feeUsdt)}` }),
        ),
      );
    }
  }

  function renderChips() {
    const wrap = $('chips');
    wrap.replaceChildren();
    for (const value of PRESETS) {
      const chip = el('button', { type: 'button', class: 'chip', text: fmtInr(value).replace('.00', '') });
      chip.addEventListener('click', () => setAmount(value));
      wrap.append(chip);
    }
    const max = el('button', { type: 'button', class: 'chip', text: 'Max' });
    max.addEventListener('click', () => setAmount(Math.floor(Math.min(state.balanceInr, state.maxInr) * 100) / 100));
    wrap.append(max);
  }

  function setAmount(value) {
    $('amount').value = String(value);
    clearQuote();
  }

  function updateAddressHint() {
    const hint = $('address-hint');
    const value = $('address').value.trim();
    const network = currentNetwork();
    if (!value) {
      hint.className = 'hint';
      hint.textContent = network.addressHint;
      return;
    }
    const ok = ADDRESS_PATTERNS[state.network].test(value);
    hint.className = ok ? 'hint ok' : 'hint bad';
    hint.textContent = ok
      ? 'Format looks right. The server checks the address checksum when you get a quote.'
      : `Expected: ${network.addressHint}`;
  }

  // ----- quote and withdrawal flow -----

  async function requestQuote(event) {
    event.preventDefault();
    const address = $('address').value.trim();
    const amountInr = $('amount').value.replace(/[\s,₹]/g, '');
    setError('quote-error', '');
    if (!ADDRESS_PATTERNS[state.network].test(address)) {
      setError('quote-error', `Enter a valid ${state.network} address.`);
      return;
    }
    const button = $('quote-btn');
    button.disabled = true;
    try {
      const quote = await api('POST', '/api/quotes', { amountInr, network: state.network });
      state.quote = { ...quote, address, receivedAt: Date.now() };
      state.idempotencyKey = uuid();
      renderQuote();
    } catch (err) {
      if (err.status === 401) return showLogin();
      setError('quote-error', err.message);
    } finally {
      button.disabled = false;
    }
  }

  function renderQuote() {
    const q = state.quote;
    $('quote').hidden = !q;
    $('quote-empty').hidden = !!q;
    if (!q) return;
    setText('quote-receive', fmtUsdt(q.usdtNet));
    const rows = [
      ['You pay', fmtInr(q.inrAmount)],
      ['Rate', `₹${q.rate.effective} per USDT`],
      ['Spread included', `${(q.rate.markupBps / 100).toFixed(2)}%${q.rateStale ? ' · cached rate' : ''}`],
      ['Converted', fmtUsdt(q.usdtGross)],
      ['Network fee', `− ${fmtUsdt(q.networkFeeUsdt)}`],
      ['Network', q.networkLabel],
      ['To', shorten(q.address, 10, 8)],
    ];
    const dl = $('quote-rows');
    dl.replaceChildren();
    for (const [term, value] of rows) {
      const dd = el('dd', { text: value });
      if (term === 'To') dd.className = 'mono';
      dl.append(el('dt', { text: term }), dd);
    }
    tickQuote();
  }

  function tickQuote() {
    const q = state.quote;
    if (!q) return;
    const expiresAt = Date.parse(q.expiresAt);
    const total = Math.max(1, expiresAt - q.receivedAt);
    const msLeft = expiresAt - Date.now();
    const expired = msLeft <= 0;
    const pct = expired ? 0 : Math.min(100, (msLeft / total) * 100);
    $('quote-bar').style.width = `${pct.toFixed(2)}%`;
    setText(
      'quote-expiry',
      expired ? 'This quote has expired. Start over to get a new one.' : `Rate locked for ${Math.ceil(msLeft / 1000)} seconds`,
    );
    $('confirm-btn').disabled = expired || state.submitting;
  }

  function clearQuote() {
    state.quote = null;
    state.idempotencyKey = null;
    renderQuote();
  }

  async function confirmWithdrawal() {
    const q = state.quote;
    if (!q || state.submitting) return;
    state.submitting = true;
    $('confirm-btn').disabled = true;
    setError('quote-error', '');
    try {
      const { withdrawal } = await api('POST', '/api/withdrawals', {
        quoteId: q.id,
        address: q.address,
        idempotencyKey: state.idempotencyKey,
      });
      toast(`Withdrawal ${STATUS_LABEL[withdrawal.status].toLowerCase()}: ${fmtUsdt(withdrawal.usdtNet)} to ${withdrawal.networkLabel}`);
      $('amount').value = '';
      clearQuote();
      location.hash = '#/withdrawals';
      await refreshLists();
    } catch (err) {
      if (err.status === 401) return showLogin();
      setError('quote-error', err.message);
      if (QUOTE_ERRORS_THAT_CLEAR_QUOTE.includes(err.code)) clearQuote();
    } finally {
      state.submitting = false;
      tickQuote();
    }
  }

  async function topUp() {
    try {
      await api('POST', '/api/sandbox/topup', { amountInr: 10000 });
      toast('Added ₹10,000 to the sandbox balance');
      await refreshLists();
    } catch (err) {
      toast(err.message);
    }
  }

  // ----- auth -----

  async function login(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const submit = form.querySelector('button[type="submit"]');
    setError('login-error', '');
    submit.disabled = true;
    try {
      const { merchant } = await api('POST', '/api/auth/login', {
        email: form.email.value.trim(),
        password: form.password.value,
      });
      form.password.value = '';
      if (!state.config) await loadConfig();
      showApp(merchant);
    } catch (err) {
      setError('login-error', err.message);
    } finally {
      submit.disabled = false;
    }
  }

  async function logout() {
    try {
      await api('POST', '/api/auth/logout', {});
    } catch {
      // The session is dropped locally either way.
    }
    showLogin();
  }

  // ----- boot -----

  async function loadConfig() {
    state.config = await api('GET', '/api/config');
    state.maxInr = state.config.limits.maxInr;
    setText('ttl-1', String(state.config.quoteTtlSeconds));
    $('sandbox-banner').hidden = !state.config.sandbox;
    $('topup-btn').hidden = !state.config.sandbox;
    $('logout-btn').hidden = !state.config.loginRequired;
    renderNetworks();
    renderChips();
    updateAddressHint();
  }

  async function init() {
    buildFilters();
    try {
      await loadConfig();
    } catch (err) {
      // The dashboard cannot render without its config, so show the sign-in screen with the reason.
      showLogin();
      setError('login-error', err.message || 'The dashboard could not start. Try again in a few minutes.');
      return;
    }
    try {
      const { merchant } = await api('GET', '/api/auth/me');
      showApp(merchant);
    } catch {
      showLogin();
    }
  }

  $('login-form').addEventListener('submit', login);
  $('logout-btn').addEventListener('click', logout);
  $('quote-form').addEventListener('submit', requestQuote);
  $('confirm-btn').addEventListener('click', confirmWithdrawal);
  $('cancel-quote-btn').addEventListener('click', clearQuote);
  $('topup-btn').addEventListener('click', topUp);
  $('amount').addEventListener('input', clearQuote);
  $('address').addEventListener('input', () => {
    updateAddressHint();
    clearQuote();
  });

  init().catch((err) => toast(err.message || 'Could not load the dashboard'));
})();
