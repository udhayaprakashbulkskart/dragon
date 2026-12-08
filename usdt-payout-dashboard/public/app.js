/* USDT Payouts merchant dashboard. Vanilla JS, no build step. Server data is only ever written with textContent. */
(() => {
  'use strict';

  const PRESETS = [1000, 5000, 10000, 25000];
  const ADDRESS_PATTERNS = {
    TRC20: /^T[1-9A-HJ-NP-Za-km-z]{33}$/,
    BEP20: /^0x[0-9a-fA-F]{40}$/,
    ERC20: /^0x[0-9a-fA-F]{40}$/,
  };
  const STATUS_LABEL = { pending: 'Queued', processing: 'Processing', completed: 'Completed', failed: 'Failed' };
  const KIND_LABEL = { topup: 'Top-up', withdrawal_debit: 'Withdrawal', withdrawal_refund: 'Refund' };
  const QUOTE_ERRORS_THAT_CLEAR_QUOTE = ['quote_expired', 'quote_already_used', 'quote_not_found'];

  const state = {
    config: null,
    network: 'TRC20',
    balanceInr: 0,
    maxInr: 500000,
    quote: null,
    idempotencyKey: null,
    submitting: false,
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

  const setError = (id, message) => {
    $(id).textContent = message || '';
  };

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

  // ----- views -----

  function showLogin() {
    stopTimers();
    clearQuote();
    $('dashboard').hidden = true;
    $('session').hidden = true;
    $('login-view').hidden = false;
    $('login-form').password.value = '';
  }

  function showDashboard(merchant) {
    $('merchant-email').textContent = merchant.email;
    $('login-view').hidden = true;
    $('session').hidden = false;
    $('dashboard').hidden = false;
    refreshRate();
    refreshLists();
    startTimers();
  }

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
    try {
      const [summary, withdrawals, ledger] = await Promise.all([
        api('GET', '/api/summary'),
        api('GET', '/api/withdrawals'),
        api('GET', '/api/ledger'),
      ]);
      renderSummary(summary);
      renderWithdrawals(withdrawals.withdrawals);
      renderLedger(ledger.entries);
    } catch (err) {
      if (err.status === 401) showLogin();
      else console.warn(err.message);
    }
  }

  async function refreshRate() {
    try {
      renderRate(await api('GET', '/api/rate'));
    } catch (err) {
      if (err.status === 401) return showLogin();
      $('stat-rate').textContent = 'Unavailable';
      $('stat-rate-hint').textContent = err.message;
    }
  }

  // ----- rendering -----

  function renderSummary(s) {
    state.balanceInr = Number(s.balanceInr);
    $('stat-balance').textContent = fmtInr(s.balanceInr);
    $('stat-settled').textContent = fmtUsdt(s.settledUsdt);
    $('stat-settled-count').textContent = `${s.settledCount} completed withdrawal${s.settledCount === 1 ? '' : 's'}`;
    $('stat-inflight').textContent = String(s.openCount);
    $('stat-inflight-hint').textContent = s.openCount ? `${fmtInr(s.openInr)} awaiting settlement` : 'Nothing pending';
  }

  function renderRate(rate) {
    $('stat-rate').textContent = `₹${Number(rate.rate).toFixed(2)}`;
    $('stat-rate-hint').textContent = `per USDT · ${rate.label}${rate.stale ? ' (cached)' : ''}`;
  }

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
      ? 'Format looks right. The server verifies the checksum when you confirm.'
      : `Expected: ${network.addressHint}`;
  }

  function renderWithdrawals(list) {
    const body = $('wd-body');
    body.replaceChildren();
    if (!list.length) {
      body.append(el('tr', {}, el('td', { colspan: '6', class: 'empty', text: 'No withdrawals yet' })));
      return;
    }
    for (const w of list) {
      const cell = el(
        'td',
        { class: 'status-cell' },
        el('span', { class: `pill pill-${w.status}`, text: STATUS_LABEL[w.status] ?? w.status }),
      );
      if (w.provider === 'sandbox') cell.append(el('span', { class: 'tag', text: 'SANDBOX' }));
      if (w.failureReason) cell.title = w.failureReason;
      if (w.txHash) cell.title = `Transaction ${w.txHash}`;
      body.append(
        el(
          'tr',
          {},
          el('td', { text: fmtTime(w.createdAt) }),
          el('td', { class: 'num', text: fmtInr(w.inrAmount) }),
          el('td', { class: 'num', text: fmtUsdt(w.usdtNet) }),
          el('td', { text: w.network }),
          el('td', { class: 'mono', title: w.address, text: shorten(w.address) }),
          cell,
        ),
      );
    }
  }

  function renderLedger(entries) {
    const body = $('ledger-body');
    body.replaceChildren();
    if (!entries.length) {
      body.append(el('tr', {}, el('td', { colspan: '4', class: 'empty', text: 'No ledger entries yet' })));
      return;
    }
    for (const e of entries) {
      const negative = e.amountInr.startsWith('-');
      body.append(
        el(
          'tr',
          {},
          el('td', { text: fmtTime(e.createdAt) }),
          el('td', { text: KIND_LABEL[e.kind] ?? e.kind }),
          el('td', { class: `num ${negative ? 'neg' : 'pos'}`, text: `${negative ? '−' : '+'}${fmtInr(e.amountInr.slice(1))}` }),
          el('td', { text: e.memo }),
        ),
      );
    }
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
      state.quote = { ...quote, address };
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
    if (!q) return;
    const rows = [
      ['You pay', fmtInr(q.inrAmount)],
      ['Rate', `₹${q.rate.effective} per USDT (includes ${q.rate.markupBps / 100}% spread${q.rateStale ? ', cached' : ''})`],
      ['Converted', fmtUsdt(q.usdtGross)],
      ['Network fee', `− ${fmtUsdt(q.networkFeeUsdt)}`],
      ['You receive', fmtUsdt(q.usdtNet)],
      ['Network', `${q.networkLabel} (${q.network})`],
      ['Destination', shorten(q.address)],
    ];
    const dl = $('quote-rows');
    dl.replaceChildren();
    for (const [term, value] of rows) dl.append(el('dt', { text: term }), el('dd', { text: value }));
    tickQuote();
  }

  function tickQuote() {
    const q = state.quote;
    if (!q) return;
    const msLeft = Date.parse(q.expiresAt) - Date.now();
    const expired = msLeft <= 0;
    $('quote-expiry').textContent = expired
      ? 'This quote expired. Get a new quote to continue.'
      : `Rate locked for ${Math.ceil(msLeft / 1000)}s`;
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
      showDashboard(merchant);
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

  async function init() {
    state.config = await api('GET', '/api/config');
    state.maxInr = state.config.limits.maxInr;
    $('sandbox-banner').hidden = !state.config.sandbox;
    $('topup-btn').hidden = !state.config.sandbox;
    renderNetworks();
    renderChips();
    updateAddressHint();
    try {
      const { merchant } = await api('GET', '/api/auth/me');
      showDashboard(merchant);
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
