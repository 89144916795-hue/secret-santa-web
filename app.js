'use strict';

// Адрес сервера на Render
const API_BASE = 'https://secret-santa-web-0l4y.onrender.com';

// Утверждённый текст правил — не менять формулировки
const RULES_HTML = `
  <h2>Правила Тайного Санты</h2>
  <ul class="rules-list">
    <li>На подарок выделяем до 2500 ₽. Постарайтесь уложиться в эту сумму</li>
    <li>Встречаемся 31 декабря за праздничным столом, чтобы обменяться подарками</li>
    <li>Подарок должен быть упакован в праздничную бумагу. Пусть сюрприз останется сюрпризом до последнего момента!</li>
  </ul>
  <div class="main-rule">
    <h3>Главное правило</h3>
    <p>Не раскрываем имя человека, которому готовим подарок, до самого вручения</p>
  </div>
  <p>Заполните свои пожелания так, чтобы вашему Тайному Санте было проще подобрать подарок. Можно добавить ссылку на вишлист</p>
`;

// Утверждённый предупреждающий текст о коде доступа
const CODE_WARNING = 'Придумайте личный код доступа и обязательно сохраните его или запомните. Он понадобится вам, чтобы возвращаться в свой личный кабинет. Если вы потеряете код, восстановить доступ самостоятельно не получится.';

const CABINET_TABS = [
  ['symbol', 'Мой символ'],
  ['wishes', 'Мои пожелания'],
  ['recipient', 'Мой получатель'],
  ['chat', 'Анонимный чат'],
  ['rules', 'Правила игры'],
];

const TOKEN_KEY = 'ss_token';
const ADMIN_KEY = 'ss_admin_token';
const CHAT_POLL_MS = 15000;

const app = document.getElementById('app');
const state = {
  me: null,
  meLoadedAt: 0,
  chat: null,
  chatThread: 'recipient',
  replyTo: null,
};
let pollTimer = null;
let lastPage = null;

// ---------- Вспомогательное ----------

const store = {
  get(key) { try { return localStorage.getItem(key); } catch (e) { return null; } },
  set(key, value) { try { localStorage.setItem(key, value); } catch (e) { /* приватный режим */ } },
  del(key) { try { localStorage.removeItem(key); } catch (e) { /* приватный режим */ } },
};

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function safeUrl(url) {
  return /^https?:\/\/\S+$/i.test(url || '') ? url : null;
}

function normalizeUrl(raw) {
  const url = (raw || '').trim();
  if (!url) return '';
  return /^https?:\/\//i.test(url) ? url : `https://${url}`;
}

function formatDate(isoDate) {
  if (!isoDate) return '—';
  const d = new Date(`${String(isoDate).slice(0, 10)}T00:00:00`);
  if (Number.isNaN(d.getTime())) return String(isoDate);
  return new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' })
    .format(d).replace(/\s?г\.$/, '');
}

function formatTime(timestamp) {
  const d = new Date(timestamp);
  if (Number.isNaN(d.getTime())) return '';
  return new Intl.DateTimeFormat('ru-RU', {
    day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
  }).format(d);
}

function formatRub(amount) {
  return `${Number(amount || 0).toLocaleString('ru-RU')} ₽`;
}

function $(selector, root = document) { return root.querySelector(selector); }

let toastTimer = null;
function toast(message, isError = false) {
  const el = $('#toast');
  el.textContent = message;
  el.classList.toggle('error', isError);
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, isError ? 5000 : 3000);
}

let slowRequests = 0;
function setWaking(delta) {
  slowRequests = Math.max(0, slowRequests + delta);
  $('#waking').hidden = slowRequests === 0;
}

function confirmAction(text, okLabel) {
  const dialog = $('#confirm-dialog');
  if (typeof dialog.showModal !== 'function') {
    return Promise.resolve(window.confirm(text));
  }
  $('#confirm-text').textContent = text;
  $('#confirm-ok').textContent = okLabel;
  dialog.returnValue = '';
  dialog.showModal();
  return new Promise((resolve) => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'ok'), { once: true });
  });
}

// ---------- Запросы к серверу ----------

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function api(path, { method = 'GET', body, auth = null, quiet = false } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const tokenKey = auth === 'admin' ? ADMIN_KEY : auth === 'participant' ? TOKEN_KEY : null;
  const token = tokenKey ? store.get(tokenKey) : null;
  if (token) headers.Authorization = `Bearer ${token}`;

  // Бесплатный Render засыпает — первый запрос может идти до минуты
  let slow = false;
  const slowTimer = quiet ? null : setTimeout(() => { slow = true; setWaking(1); }, 4000);

  let response;
  try {
    response = await fetch(API_BASE + path, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    throw new ApiError(0, 'Нет связи с сервером. Проверьте интернет и попробуйте ещё раз');
  } finally {
    clearTimeout(slowTimer);
    if (slow) setWaking(-1);
  }

  let data = null;
  try { data = await response.json(); } catch (e) { /* пустой ответ */ }

  if (!response.ok) {
    if (response.status === 401 && tokenKey) {
      store.del(tokenKey);
      if (tokenKey === TOKEN_KEY) state.me = null;
    }
    const message = data && typeof data.detail === 'string'
      ? data.detail
      : 'Что-то пошло не так. Попробуйте ещё раз';
    throw new ApiError(response.status, message);
  }
  return data;
}

// ---------- Общие куски разметки ----------

function page(inner, back) {
  return `
    <main class="page">
      ${back ? `<a class="back" href="${back[0]}">${back[1]}</a>` : ''}
      ${inner}
    </main>`;
}

function errorBlock(message) {
  return `
    <p class="form-error" role="alert">${esc(message)}</p>
    <div class="actions"><button class="btn" type="button" data-retry>ПОПРОБОВАТЬ ЕЩЁ РАЗ</button></div>`;
}

function bindRetry(root) {
  const btn = $('[data-retry]', root);
  if (btn) btn.addEventListener('click', () => route(true));
}

function conditionsHtml(game) {
  if (!game) return '';
  return `
    <div class="conditions">
      <h3>Условия обмена</h3>
      <dl>
        <dt>Бюджет</dt><dd>до ${esc(formatRub(game.gift_budget_rub))}</dd>
        <dt>Дата обмена</dt><dd>${esc(formatDate(game.exchange_date))}</dd>
        ${game.exchange_details ? `<dt>Место, формат и условия</dt><dd>${esc(game.exchange_details)}</dd>` : ''}
        ${game.gift_wrapping_required ? '<dt>Упаковка</dt><dd>обязательно в праздничную бумагу</dd>' : ''}
      </dl>
    </div>`;
}

function wishlistHtml(url) {
  const safe = safeUrl(url);
  if (!safe) return '';
  return `<a class="wish-link" href="${esc(safe)}" target="_blank" rel="noopener noreferrer">${esc(safe)}</a>`;
}

function codeInput(id) {
  return `<input id="${id}" class="code-input" type="text" inputmode="numeric" autocomplete="off"
            maxlength="6" pattern="[0-9]{4,6}" aria-describedby="${id}-hint">`;
}

// ---------- Экран 1: главная ----------

function renderHome() {
  app.innerHTML = `
    <main class="hero">
      <div class="content">
        <h1>ТАЙНЫЙ САНТА</h1>
        <p class="subtitle">Время дарить чудеса и хранить секреты</p>
        <a class="cta" href="#/rules" aria-label="Вступить в игру">ВСТУПИТЬ В ИГРУ</a>
      </div>
    </main>`;
  // Будим сервер заранее, пока человек читает главную
  api('/api/game', { quiet: true }).catch(() => {});
}

// ---------- Экран 2: правила ----------

async function renderRules() {
  app.innerHTML = page(`
    <article class="paper">
      <figure class="polaroid rules-photo"><img src="./gingerbread-reference.png" alt=""></figure>
      ${RULES_HTML}
      <div id="conditions"></div>
      <div class="actions">
        <a class="btn" href="#/register">ПЕРЕЙТИ К РЕГИСТРАЦИИ</a>
        <a class="link" href="#/login">Уже зарегистрированы? Войти по коду</a>
      </div>
    </article>`, ['#/', '← На главную']);

  try {
    const game = await api('/api/game', { quiet: true });
    const box = $('#conditions');
    if (box) box.innerHTML = conditionsHtml(game);
  } catch (e) { /* правила видны и без условий */ }
}

// ---------- Экран 3: регистрация ----------

function animalButtons(animals, selected) {
  return animals.map((a) => `
    <button type="button" class="animal" data-emoji="${esc(a.emoji)}"
            aria-pressed="${a.emoji === selected ? 'true' : 'false'}"
            aria-label="${esc(a.name)}${a.taken ? ' — занято' : ''}"
            ${a.taken ? 'disabled' : ''}>
      <span class="emoji" aria-hidden="true">${esc(a.emoji)}</span>
      <span class="name">${esc(a.name)}</span>
    </button>`).join('');
}

async function renderRegister() {
  if (store.get(TOKEN_KEY)) { location.hash = '#/cabinet'; return; }

  app.innerHTML = page(`
    <article class="paper">
      <h2>Регистрация</h2>
      <div id="reg-body"><p class="loading">Загрузка…</p></div>
    </article>`, ['#/rules', '← К правилам']);
  const body = $('#reg-body');

  let game;
  let animals;
  try {
    [game, { animals }] = await Promise.all([api('/api/game'), api('/api/animals')]);
  } catch (e) {
    body.innerHTML = errorBlock(e.message);
    bindRetry(body);
    return;
  }

  let closedText = '';
  // После жеребьёвки регистрация открыта, только если организатор пустил опоздавшего
  if (!game.registration_open) {
    closedText = game.drawn ? 'Жеребьёвка уже проведена, регистрация закрыта' : 'Регистрация закрыта';
  } else if (game.participants_count >= game.max_participants) {
    closedText = 'Все места уже заняты';
  }

  if (closedText) {
    body.innerHTML = `
      <p>${esc(closedText)}</p>
      <div class="actions"><a class="btn" href="#/login">ВОЙТИ ПО КОДУ</a></div>`;
    return;
  }

  let selected = null;

  body.innerHTML = `
    <form id="reg-form" novalidate>
      <div class="field">
        <label for="f-name">Имя</label>
        <span class="hint" id="f-name-hint">Нужно только для жеребьёвки. Его не увидят другие участники и организатор.</span>
        <input id="f-name" type="text" maxlength="60" autocomplete="given-name" aria-describedby="f-name-hint">
      </div>

      <div class="field">
        <span class="label" id="animals-label">Ваш символ</span>
        <span class="hint">Каждый символ можно выбрать только один раз.</span>
        <div class="animals" id="animals" role="group" aria-labelledby="animals-label">
          ${animalButtons(animals, selected)}
        </div>
      </div>

      <div class="field">
        <label for="f-wishes">Пожелания к подарку</label>
        <textarea id="f-wishes" maxlength="2000"></textarea>
      </div>

      <div class="field">
        <label for="f-url">Ссылка на вишлист</label>
        <span class="hint" id="f-url-hint">Необязательно</span>
        <input id="f-url" type="url" inputmode="url" maxlength="500" placeholder="https://" aria-describedby="f-url-hint">
      </div>

      <div class="field">
        <label for="f-code">Личный код доступа</label>
        <span class="hint" id="f-code-hint">От 4 до 6 цифр</span>
        ${codeInput('f-code')}
        <p class="warning">${esc(CODE_WARNING)}</p>
      </div>

      <p class="form-error" id="reg-error" role="alert"></p>
      <button class="btn block" type="submit">ЗАРЕГИСТРИРОВАТЬСЯ</button>
    </form>
    <div class="actions"><a class="link" href="#/login">Уже зарегистрированы? Войти по коду</a></div>`;

  const grid = $('#animals');
  grid.addEventListener('click', (event) => {
    const btn = event.target.closest('.animal');
    if (!btn || btn.disabled) return;
    selected = btn.dataset.emoji;
    grid.querySelectorAll('.animal').forEach((b) => {
      b.setAttribute('aria-pressed', b.dataset.emoji === selected ? 'true' : 'false');
    });
  });

  const form = $('#reg-form');
  const errorEl = $('#reg-error');
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    errorEl.textContent = '';

    const data = {
      name: $('#f-name').value.trim(),
      animal_emoji: selected,
      wishes: $('#f-wishes').value.trim(),
      wishlist_url: normalizeUrl($('#f-url').value),
      access_code: $('#f-code').value.trim(),
    };

    let problem = '';
    if (!data.name) problem = 'Заполните поле «Имя»';
    else if (!data.animal_emoji) problem = 'Выберите символ';
    else if (!data.wishes) problem = 'Заполните поле «Пожелания»';
    else if (!/^\d{4,6}$/.test(data.access_code)) problem = 'Код доступа — от 4 до 6 цифр';
    if (problem) { errorEl.textContent = problem; return; }

    const submit = form.querySelector('[type="submit"]');
    submit.disabled = true;
    try {
      const result = await api('/api/register', { method: 'POST', body: data });
      store.set(TOKEN_KEY, result.token);
      state.me = null;
      toast('Вы зарегистрированы');
      location.hash = '#/cabinet';
    } catch (e) {
      errorEl.textContent = e.message;
      if (e.status === 409) {
        // Кто-то мог занять символ — обновляем список
        try {
          const fresh = await api('/api/animals', { quiet: true });
          if (fresh.animals.some((a) => a.emoji === selected && a.taken)) selected = null;
          grid.innerHTML = animalButtons(fresh.animals, selected);
        } catch (ignored) { /* оставляем как есть */ }
      }
    } finally {
      submit.disabled = false;
    }
  });
}

// ---------- Вход по коду ----------

function renderLogin() {
  if (store.get(TOKEN_KEY)) { location.hash = '#/cabinet'; return; }

  app.innerHTML = page(`
    <article class="paper">
      <h2>Вход в личный кабинет</h2>
      <form id="login-form" novalidate>
        <div class="field">
          <label for="f-login">Личный код доступа</label>
          <span class="hint" id="f-login-hint">От 4 до 6 цифр</span>
          ${codeInput('f-login')}
        </div>
        <p class="form-error" id="login-error" role="alert"></p>
        <button class="btn block" type="submit">ВОЙТИ</button>
      </form>
      <div class="actions"><a class="link" href="#/register">Ещё не участвуете? Регистрация</a></div>
    </article>`, ['#/rules', '← К правилам']);

  const form = $('#login-form');
  const errorEl = $('#login-error');
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    errorEl.textContent = '';
    const code = $('#f-login').value.trim();
    if (!/^\d{4,6}$/.test(code)) { errorEl.textContent = 'Код доступа — от 4 до 6 цифр'; return; }

    const submit = form.querySelector('[type="submit"]');
    submit.disabled = true;
    try {
      const result = await api('/api/login', { method: 'POST', body: { access_code: code } });
      store.set(TOKEN_KEY, result.token);
      state.me = null;
      location.hash = '#/cabinet';
    } catch (e) {
      errorEl.textContent = e.message;
    } finally {
      submit.disabled = false;
    }
  });
}

// ---------- Экран 4: личный кабинет ----------

async function loadMe(force = false) {
  if (!force && state.me && Date.now() - state.meLoadedAt < 20000) return state.me;
  state.me = await api('/api/me', { auth: 'participant' });
  state.meLoadedAt = Date.now();
  return state.me;
}

function goLogin(message) {
  if (message) toast(message, true);
  location.hash = '#/login';
}

async function renderCabinet(tab) {
  if (!store.get(TOKEN_KEY)) { goLogin(); return; }
  if (!CABINET_TABS.some(([key]) => key === tab)) tab = 'symbol';

  if (!$('#cabinet')) {
    app.innerHTML = `
      <main class="page">
        <div class="cabinet" id="cabinet">
          <header class="cab-header">
            <div class="cab-badge" id="cab-emoji" aria-hidden="true"></div>
            <h1>Личный кабинет</h1>
          </header>
          <nav class="tabs" aria-label="Разделы кабинета">
            ${CABINET_TABS.map(([key, label]) => `<a class="tab" href="#/cabinet/${key}" data-tab="${key}">${label}</a>`).join('')}
          </nav>
          <div id="cab-body"></div>
        </div>
      </main>`;
  }

  document.querySelectorAll('.tab').forEach((a) => {
    if (a.dataset.tab === tab) {
      a.setAttribute('aria-current', 'page');
      a.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    } else {
      a.removeAttribute('aria-current');
    }
  });

  const body = $('#cab-body');
  if (!state.me) body.innerHTML = '<section class="paper"><p class="loading">Загрузка…</p></section>';

  try {
    await loadMe(tab === 'recipient' || tab === 'chat');
  } catch (e) {
    if (e.status === 401) { goLogin(e.message); return; }
    body.innerHTML = `<section class="paper">${errorBlock(e.message)}</section>`;
    bindRetry(body);
    return;
  }

  $('#cab-emoji').textContent = state.me.animal_emoji;

  const renderers = {
    symbol: renderSymbolTab,
    wishes: renderWishesTab,
    recipient: renderRecipientTab,
    chat: renderChatTab,
    rules: renderCabinetRulesTab,
  };
  renderers[tab](body);
}

function renderSymbolTab(body) {
  const { me } = state;
  const game = me.game;
  body.innerHTML = `
    <section class="paper">
      <h2>Мой символ</h2>
      <div class="symbol-stack">
        <figure class="polaroid vinyl-card" aria-hidden="true"><div class="vinyl-photo"></div></figure>
        <figure class="polaroid symbol-card">
          <div class="big-emoji" aria-hidden="true">${esc(me.animal_emoji)}</div>
          <figcaption>${esc(me.animal_name)}</figcaption>
        </figure>
      </div>
      <ul class="status-list">
        <li><span>Участников</span><span>${game.participants_count} из ${game.max_participants}</span></li>
        <li><span>Жеребьёвка</span><span>${game.drawn ? 'проведена' : 'ещё не проведена'}</span></li>
        <li><span>Дата обмена</span><span>${esc(formatDate(game.exchange_date))}</span></li>
      </ul>
      <div class="actions"><button class="btn-quiet" type="button" id="logout">ВЫЙТИ</button></div>
    </section>`;

  $('#logout').addEventListener('click', async () => {
    const ok = await confirmAction('Выйти из личного кабинета? Чтобы вернуться, понадобится код доступа.', 'ВЫЙТИ');
    if (!ok) return;
    store.del(TOKEN_KEY);
    state.me = null;
    state.chat = null;
    location.hash = '#/';
  });
}

function renderWishesTab(body, editing = false) {
  const { me } = state;
  const drawn = me.game.drawn;

  if (!editing || drawn) {
    body.innerHTML = `
      <section class="paper">
        <h2>Мои пожелания</h2>
        <p class="wishes-text">${esc(me.wishes || '')}</p>
        ${me.wishlist_url
          ? `<p><span class="muted">Вишлист:</span> ${wishlistHtml(me.wishlist_url)}</p>`
          : '<p class="muted">Ссылка на вишлист не указана</p>'}
        ${drawn
          ? '<p class="muted">После жеребьёвки пожелания менять нельзя</p>'
          : '<div class="actions"><button class="btn" type="button" id="edit-wishes">РЕДАКТИРОВАТЬ</button></div>'}
      </section>`;
    const edit = $('#edit-wishes');
    if (edit) edit.addEventListener('click', () => renderWishesTab(body, true));
    return;
  }

  body.innerHTML = `
    <section class="paper">
      <h2>Мои пожелания</h2>
      <form id="wishes-form" novalidate>
        <div class="field">
          <label for="f-wishes">Пожелания к подарку</label>
          <textarea id="f-wishes" maxlength="2000">${esc(me.wishes || '')}</textarea>
        </div>
        <div class="field">
          <label for="f-url">Ссылка на вишлист</label>
          <span class="hint" id="f-url-hint">Необязательно</span>
          <input id="f-url" type="url" inputmode="url" maxlength="500" placeholder="https://"
                 value="${esc(me.wishlist_url || '')}" aria-describedby="f-url-hint">
        </div>
        <p class="form-error" id="wishes-error" role="alert"></p>
        <div class="actions">
          <button class="btn" type="submit">СОХРАНИТЬ</button>
          <button class="btn-quiet" type="button" id="cancel-edit">Отмена</button>
        </div>
      </form>
    </section>`;

  $('#cancel-edit').addEventListener('click', () => renderWishesTab(body));
  const form = $('#wishes-form');
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const errorEl = $('#wishes-error');
    errorEl.textContent = '';
    const data = {
      wishes: $('#f-wishes').value.trim(),
      wishlist_url: normalizeUrl($('#f-url').value),
    };
    if (!data.wishes) { errorEl.textContent = 'Заполните поле «Пожелания»'; return; }

    const submit = form.querySelector('[type="submit"]');
    submit.disabled = true;
    try {
      const saved = await api('/api/me', { method: 'PATCH', body: data, auth: 'participant' });
      state.me.wishes = saved.wishes;
      state.me.wishlist_url = saved.wishlist_url;
      toast('Сохранено');
      renderWishesTab(body);
    } catch (e) {
      if (e.status === 401) { goLogin(e.message); return; }
      errorEl.textContent = e.message;
      if (e.status === 409) {
        try { await loadMe(true); } catch (ignored) { /* покажем старые данные */ }
      }
    } finally {
      submit.disabled = false;
    }
  });
}

// ---------- Экран 5: получатель (винтажная открытка) ----------

function renderRecipientTab(body) {
  const { me } = state;

  if (!me.game.drawn) {
    body.innerHTML = `
      <section class="paper">
        <h2>Мой получатель</h2>
        <p>Получатель появится здесь после жеребьёвки.</p>
      </section>`;
    return;
  }

  const r = me.recipient;
  if (!r) {
    body.innerHTML = `
      <section class="paper">
        <h2>Мой получатель</h2>
        <p>Получатель не найден. Обратитесь к организатору.</p>
      </section>`;
    return;
  }

  const link = safeUrl(r.wishlist_url);
  body.innerHTML = `
    <article class="letter-scene" aria-label="Мой получатель: ${esc(r.animal_name)}">
      <div class="letter-photo letter-photo-left" aria-hidden="true"><span>${esc(r.animal_emoji)}</span></div>
      <div class="letter-photo letter-photo-right" aria-hidden="true"><span>${esc(r.animal_emoji)}</span></div>
      <div class="letter-patch" aria-hidden="true"></div>
      <div class="letter-text">
        <h2 class="letter-head">Дорогой Санта,</h2>
        <p class="letter-wishes" id="letter-wishes">${esc(r.wishes || '—')}</p>
        ${link ? `<p class="letter-link"><a href="${esc(link)}" target="_blank" rel="noopener noreferrer">Мой вишлист →</a></p>` : ''}
        <p class="letter-sign">xoxo,<br>${esc(r.animal_name)}</p>
      </div>
    </article>

    <section class="paper letter-full" id="letter-full" hidden>
      <h3>Пожелания полностью</h3>
      <p class="wishes-text">${esc(r.wishes || '')}</p>
      ${link ? `<p><span class="muted">Вишлист:</span> ${wishlistHtml(link)}</p>` : ''}
    </section>

    <div class="letter-actions"><a class="btn" href="#/cabinet/chat">НАПИСАТЬ ПОЛУЧАТЕЛЮ</a></div>`;

  checkLetterOverflow();
}

// Если пожелания не помещаются на открытке — показываем их целиком под ней
function checkLetterOverflow() {
  const wishes = document.getElementById('letter-wishes');
  const full = document.getElementById('letter-full');
  if (!wishes || !full) return;
  const clipped = wishes.scrollHeight > wishes.clientHeight + 1;
  wishes.classList.toggle('clipped', clipped);
  full.hidden = !clipped;
}
window.addEventListener('resize', checkLetterOverflow);

// ---------- Экран 6: анонимный чат ----------

function threadLabel(thread) {
  if (thread === 'recipient') {
    const emoji = state.chat ? state.chat.recipient.animal_emoji : '';
    return `Получатель ${emoji}`.trim();
  }
  return 'Мой Тайный Санта';
}

function notesHtml() {
  const list = state.chat.threads[state.chatThread] || [];
  if (!list.length) return '<p class="muted center">Сообщений пока нет</p>';

  const byId = new Map(list.map((m) => [m.id, m]));
  const other = state.chatThread === 'recipient'
    ? `${state.chat.recipient.animal_emoji} ${state.chat.recipient.animal_name}`
    : 'Тайный Санта';

  return list.map((m) => {
    const quoted = m.reply_to_id ? byId.get(m.reply_to_id) : null;
    return `
      <div class="note${m.mine ? ' mine' : ''}" id="note-${esc(m.id)}">
        <p class="who"><span>${m.mine ? 'Вы' : esc(other)}</span><span>${esc(formatTime(m.created_at))}</span></p>
        ${quoted ? `<p class="quote">${esc(quoted.text)}</p>` : ''}
        <p class="text">${esc(m.text)}</p>
        <button class="link reply-btn" type="button" data-reply="${esc(m.id)}">Ответить</button>
      </div>`;
  }).join('');
}

function paintNotes() {
  const notes = $('#notes');
  if (!notes || !state.chat) return;
  notes.innerHTML = notesHtml();
}

function paintReplyBar() {
  const bar = $('#reply-bar');
  if (!bar) return;
  const list = state.chat.threads[state.chatThread] || [];
  const target = state.replyTo ? list.find((m) => m.id === state.replyTo) : null;
  if (!target) {
    state.replyTo = null;
    bar.innerHTML = '';
    return;
  }
  bar.innerHTML = `
    <div class="reply-bar">
      <span>Ответ на: «${esc(target.text)}»</span>
      <button class="link" type="button" id="cancel-reply" aria-label="Отменить ответ">✕</button>
    </div>`;
  $('#cancel-reply').addEventListener('click', () => { state.replyTo = null; paintReplyBar(); });
}

function paintThreadSwitch() {
  document.querySelectorAll('.thread-btn').forEach((b) => {
    b.setAttribute('aria-pressed', b.dataset.thread === state.chatThread ? 'true' : 'false');
    b.textContent = threadLabel(b.dataset.thread);
  });
  const hint = $('#thread-hint');
  if (hint) {
    hint.textContent = state.chatThread === 'recipient'
      ? 'Получатель не узнает, что пишете вы.'
      : 'Здесь пишет ваш Тайный Санта. Его имя скрыто.';
  }
}

async function refreshChat({ silent = false } = {}) {
  const before = state.chat ? JSON.stringify(state.chat.threads) : '';
  state.chat = await api('/api/chat', { auth: 'participant', quiet: silent });
  if (JSON.stringify(state.chat.threads) !== before) {
    paintNotes();
    paintReplyBar();
  }
  paintThreadSwitch();
}

async function renderChatTab(body) {
  if (!state.me.game.drawn) {
    body.innerHTML = `
      <section class="paper">
        <h2>Анонимный чат</h2>
        <p>Чат откроется после жеребьёвки.</p>
      </section>`;
    return;
  }

  body.innerHTML = `
    <section class="paper">
      <h2>Анонимный чат</h2>
      <div class="threads" role="group" aria-label="Переписка">
        <button class="thread-btn" type="button" data-thread="recipient"></button>
        <button class="thread-btn" type="button" data-thread="santa"></button>
      </div>
      <p class="hint" id="thread-hint"></p>
      <div class="notes" id="notes" aria-live="polite"><p class="loading">Загрузка…</p></div>
      <form id="chat-form" novalidate>
        <div id="reply-bar"></div>
        <label class="visually-hidden" for="f-msg">Сообщение</label>
        <textarea id="f-msg" maxlength="1000" rows="3" placeholder="Сообщение"></textarea>
        <p class="form-error" id="chat-error" role="alert"></p>
        <button class="btn block" type="submit">ОТПРАВИТЬ</button>
      </form>
    </section>`;

  paintThreadSwitch();

  $('.threads').addEventListener('click', (event) => {
    const btn = event.target.closest('.thread-btn');
    if (!btn || btn.dataset.thread === state.chatThread) return;
    state.chatThread = btn.dataset.thread;
    state.replyTo = null;
    paintThreadSwitch();
    paintNotes();
    paintReplyBar();
  });

  $('#notes').addEventListener('click', (event) => {
    const btn = event.target.closest('[data-reply]');
    if (!btn) return;
    state.replyTo = btn.dataset.reply;
    paintReplyBar();
    $('#f-msg').focus();
  });

  const form = $('#chat-form');
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const errorEl = $('#chat-error');
    errorEl.textContent = '';
    const input = $('#f-msg');
    const text = input.value.trim();
    if (!text) { errorEl.textContent = 'Напишите сообщение'; return; }

    const submit = form.querySelector('[type="submit"]');
    submit.disabled = true;
    try {
      const { message } = await api('/api/chat', {
        method: 'POST',
        auth: 'participant',
        body: { thread: state.chatThread, text, reply_to_id: state.replyTo },
      });
      state.chat.threads[state.chatThread].push(message);
      input.value = '';
      state.replyTo = null;
      paintNotes();
      paintReplyBar();
      const el = document.getElementById(`note-${message.id}`);
      if (el) el.scrollIntoView({ block: 'nearest' });
    } catch (e) {
      if (e.status === 401) { goLogin(e.message); return; }
      errorEl.textContent = e.message;
    } finally {
      submit.disabled = false;
    }
  });

  try {
    state.chat = null;
    await refreshChat();
  } catch (e) {
    if (e.status === 401) { goLogin(e.message); return; }
    $('#notes').innerHTML = `<p class="form-error" role="alert">${esc(e.message)}</p>`;
    return;
  }

  pollTimer = setInterval(() => {
    if (document.hidden) return;
    refreshChat({ silent: true }).catch(() => { /* попробуем в следующий раз */ });
  }, CHAT_POLL_MS);
}

function renderCabinetRulesTab(body) {
  body.innerHTML = `
    <section class="paper">
      <figure class="polaroid rules-photo"><img src="./gingerbread-reference.png" alt=""></figure>
      ${RULES_HTML}
      ${conditionsHtml(state.me.game)}
    </section>`;
}

// ---------- Экран 7: панель организатора ----------

function renderAdminLogin() {
  app.innerHTML = page(`
    <article class="paper">
      <h2>Панель организатора</h2>
      <form id="admin-login" novalidate>
        <div class="field">
          <label for="f-admin">Пароль организатора</label>
          <input id="f-admin" type="password" autocomplete="current-password">
        </div>
        <p class="form-error" id="admin-error" role="alert"></p>
        <button class="btn block" type="submit">ВОЙТИ</button>
      </form>
    </article>`, ['#/', '← На главную']);

  const form = $('#admin-login');
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const errorEl = $('#admin-error');
    errorEl.textContent = '';
    const password = $('#f-admin').value;
    if (!password) { errorEl.textContent = 'Введите пароль'; return; }

    const submit = form.querySelector('[type="submit"]');
    submit.disabled = true;
    try {
      const result = await api('/api/admin/login', { method: 'POST', body: { password } });
      store.set(ADMIN_KEY, result.token);
      renderAdmin();
    } catch (e) {
      errorEl.textContent = e.message;
    } finally {
      submit.disabled = false;
    }
  });
}

async function renderAdmin() {
  if (!store.get(ADMIN_KEY)) { renderAdminLogin(); return; }

  app.innerHTML = page(`
    <article class="paper" id="admin-panel">
      <h2>Панель организатора</h2>
      <p class="loading">Загрузка…</p>
    </article>`, ['#/', '← На главную']);

  try {
    paintAdmin(await api('/api/admin/status', { auth: 'admin' }));
  } catch (e) {
    if (e.status === 401) { renderAdminLogin(); return; }
    const panel = $('#admin-panel');
    panel.innerHTML = `<h2>Панель организатора</h2>${errorBlock(e.message)}`;
    bindRetry(panel);
  }
}

function paintAdmin(status) {
  const panel = $('#admin-panel');
  if (!panel) return;
  const { game, participants } = status;
  const count = participants.length;

  panel.innerHTML = `
    <h2>Панель организатора</h2>

    <ul class="status-list">
      <li><span>Регистрация</span><span>${game.registration_open ? (game.drawn ? 'открыта для опоздавшего' : 'открыта') : 'закрыта'}</span></li>
      <li><span>Участников</span><span>${count} из ${game.max_participants}</span></li>
      <li><span>Жеребьёвка</span><span>${game.drawn ? 'проведена' : 'не проведена'}</span></li>
    </ul>
    ${game.drawn ? '' : `
      <div class="actions">
        <button class="btn" type="button" id="toggle-reg">
          ${game.registration_open ? 'ЗАКРЫТЬ РЕГИСТРАЦИЮ' : 'ОТКРЫТЬ РЕГИСТРАЦИЮ'}
        </button>
      </div>`}

    <section class="admin-section">
      <h3>Участники</h3>
      ${count
        ? `<ul class="emoji-list">${participants.map((p) => `<li title="${esc(p.animal_name)}"><span aria-hidden="true">${esc(p.animal_emoji)}</span><span class="visually-hidden">${esc(p.animal_name)}</span></li>`).join('')}</ul>`
        : '<p class="muted">Пока никого нет</p>'}
    </section>

    <section class="admin-section">
      <h3>Настройки игры</h3>
      <form id="settings-form" novalidate>
        <div class="field">
          <label for="s-budget">Бюджет подарка, ₽</label>
          <input id="s-budget" type="number" inputmode="numeric" min="1" step="1" value="${esc(game.gift_budget_rub)}">
        </div>
        <div class="field">
          <label for="s-date">Дата обмена</label>
          <input id="s-date" type="date" value="${esc(String(game.exchange_date || '').slice(0, 10))}">
        </div>
        <div class="field">
          <label for="s-details">Место, формат и дополнительные условия</label>
          <textarea id="s-details" maxlength="2000">${esc(game.exchange_details || '')}</textarea>
        </div>
        <div class="field">
          <label class="check"><input id="s-wrap" type="checkbox" ${game.gift_wrapping_required ? 'checked' : ''}> Упаковка в праздничную бумагу обязательна</label>
        </div>
        <div class="field">
          <label for="s-max">Максимум участников</label>
          <input id="s-max" type="number" inputmode="numeric" min="3" max="20" step="1" value="${esc(game.max_participants)}" ${game.drawn ? 'disabled' : ''}>
        </div>
        <p class="form-error" id="settings-error" role="alert"></p>
        <button class="btn" type="submit">СОХРАНИТЬ</button>
      </form>
    </section>

    <section class="admin-section">
      <h3>Жеребьёвка</h3>
      ${game.drawn
        ? '<p>Жеребьёвка проведена. Повторный запуск невозможен.</p>'
        : `<p class="muted">Проводится один раз. Нужно минимум 3 участника. После жеребьёвки регистрация закроется.</p>
           <button class="btn" type="button" id="run-draw" ${count < 3 ? 'disabled' : ''}>ПРОВЕСТИ ЖЕРЕБЬЁВКУ</button>`}
    </section>

    ${game.drawn ? `
    <section class="admin-section">
      <h3>Опоздавший участник</h3>
      ${game.registration_open
        ? `<p>Регистрация открыта для одного опоздавшего. Отправьте ему обычную ссылку на сайт. Как только он зарегистрируется, место закроется.</p>
           <button class="btn-quiet" type="button" id="late-close">ЗАКРЫТЬ МЕСТО</button>`
        : `<p class="muted">Опоздавший встанет в круг: у одного случайного участника сменится получатель, у остальных всё останется как есть.</p>
           <button class="btn" type="button" id="late-open" ${count >= game.max_participants ? 'disabled' : ''}>ПУСТИТЬ ОПОЗДАВШЕГО</button>`}
    </section>` : ''}

    <div class="actions"><button class="btn-quiet" type="button" id="admin-logout">ВЫЙТИ</button></div>`;

  const handleError = (e, errorEl) => {
    if (e.status === 401) { toast(e.message, true); renderAdminLogin(); return; }
    if (errorEl) errorEl.textContent = e.message; else toast(e.message, true);
  };

  const toggle = $('#toggle-reg');
  if (toggle) {
    toggle.addEventListener('click', async () => {
      toggle.disabled = true;
      try {
        const next = !game.registration_open;
        const fresh = await api('/api/admin/game', { method: 'PATCH', auth: 'admin', body: { registration_open: next } });
        toast(next ? 'Регистрация открыта' : 'Регистрация закрыта');
        paintAdmin(fresh);
      } catch (e) {
        toggle.disabled = false;
        handleError(e);
      }
    });
  }

  const form = $('#settings-form');
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const errorEl = $('#settings-error');
    errorEl.textContent = '';
    const budget = parseInt($('#s-budget').value, 10);
    const max = parseInt($('#s-max').value, 10);
    const dateValue = $('#s-date').value;
    if (!budget || budget < 1) { errorEl.textContent = 'Проверьте бюджет'; return; }
    if (!dateValue) { errorEl.textContent = 'Проверьте дату'; return; }

    const data = {
      gift_budget_rub: budget,
      exchange_date: dateValue,
      exchange_details: $('#s-details').value.trim(),
      gift_wrapping_required: $('#s-wrap').checked,
    };
    if (!game.drawn) {
      if (!max || max < 3 || max > 20) { errorEl.textContent = 'Лимит участников — от 3 до 20'; return; }
      data.max_participants = max;
    }

    const submit = form.querySelector('[type="submit"]');
    submit.disabled = true;
    try {
      const fresh = await api('/api/admin/game', { method: 'PATCH', auth: 'admin', body: data });
      toast('Сохранено');
      paintAdmin(fresh);
    } catch (e) {
      submit.disabled = false;
      handleError(e, errorEl);
    }
  });

  const draw = $('#run-draw');
  if (draw) {
    draw.addEventListener('click', async () => {
      const ok = await confirmAction('Провести жеребьёвку? Повторно запустить её будет нельзя.', 'ПРОВЕСТИ');
      if (!ok) return;
      draw.disabled = true;
      try {
        const fresh = await api('/api/admin/draw', { method: 'POST', auth: 'admin', body: { confirm: true } });
        toast('Жеребьёвка проведена');
        paintAdmin(fresh);
      } catch (e) {
        handleError(e);
        // Обновляем панель: вдруг жеребьёвка уже прошла
        try { paintAdmin(await api('/api/admin/status', { auth: 'admin' })); } catch (ignored) { /* оставляем */ }
      }
    });
  }

  const setLateJoin = async (button, open) => {
    button.disabled = true;
    try {
      const fresh = await api('/api/admin/late-join', { method: 'POST', auth: 'admin', body: { open } });
      toast(open ? 'Регистрация для опоздавшего открыта' : 'Место закрыто');
      paintAdmin(fresh);
    } catch (e) {
      button.disabled = false;
      handleError(e);
    }
  };

  const lateOpen = $('#late-open');
  if (lateOpen) {
    lateOpen.addEventListener('click', async () => {
      const ok = await confirmAction(
        'Открыть регистрацию для одного опоздавшего? У одного случайного участника сменится получатель.',
        'ОТКРЫТЬ',
      );
      if (ok) setLateJoin(lateOpen, true);
    });
  }
  const lateClose = $('#late-close');
  if (lateClose) lateClose.addEventListener('click', () => setLateJoin(lateClose, false));

  $('#admin-logout').addEventListener('click', () => {
    store.del(ADMIN_KEY);
    renderAdminLogin();
  });
}

// ---------- Переходы между экранами ----------

function route(force = false) {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }

  const [pageName = '', sub = ''] = location.hash.replace(/^#\/?/, '').split('/');
  if (pageName !== lastPage || force === true) window.scrollTo(0, 0);
  lastPage = pageName;

  switch (pageName) {
    case '': renderHome(); break;
    case 'rules': renderRules(); break;
    case 'register': renderRegister(); break;
    case 'login': renderLogin(); break;
    case 'cabinet': renderCabinet(sub || 'symbol'); break;
    case 'admin': renderAdmin(); break;
    default: location.hash = '#/';
  }
}

window.addEventListener('hashchange', () => route());
route();
