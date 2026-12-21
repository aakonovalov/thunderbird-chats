import { listAccounts, loadThreads, loadMessage, openOriginal, openAttachment, replyOriginal, composeNew } from './mail.mjs';

const $ = id => document.getElementById(id);
const feed = $('feed'), account = $('account'), query = $('query'), list = $('threads');
const narrow = matchMedia('(max-width: 760px)');
const clock = new Intl.DateTimeFormat('ru', { hour: '2-digit', minute: '2-digit' });

let threads = [], selected, limited = false, revision = 0;
let previews = new Map(), syncTimer, syncing = false, dirty = false;
let opened, readTimer;
let closed = false;
const viewing = new Map(), ephemeralSeen = new Set();
let locallySeen = new Set();
const drafts = new Map();
const editor = $('reply-text'), reply = $('reply'), clearReply = $('clear-reply'), status = $('reply-status');
const keepQuote = $('keep-reply-quote'), nativeReply = $('native-reply-only');
const quotePermission = { permissions: ['compose'] };
let quoteBusy = false, quoteGranted = false;
const handoffs = new Map();
let afterSend;
let draft, opening;
const allowInput = $('allowed'), toInput = $('new-to'), settingsStatus = $('correspondents-status');
const unreadButton = $('local-unread'), newChat = $('new-chat');
let allowed = [], defaultTo = '', manualUnread = [], canCompose = false, newOpening = false;
const el = (tag, text) => {
  const node = document.createElement(tag);
  node.textContent = text ?? '';
  return node;
};

function stamp(value, short = false) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  const today = new Date(), yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  if (short && date.toDateString() === today.toDateString()) return clock.format(date);
  if (short && date.toDateString() === yesterday.toDateString()) return 'Вчера';
  return date.toLocaleDateString('ru', {
    day: 'numeric', month: short ? 'short' : 'long',
    year: date.getFullYear() === today.getFullYear() ? undefined : 'numeric'
  });
}

function time(value, short = false) {
  const date = new Date(value);
  const node = el('time');
  if (Number.isFinite(date.getTime())) {
    node.textContent = short ? stamp(value, true) : clock.format(date);
    node.dateTime = date.toISOString();
    node.title = date.toLocaleString('ru');
  }
  return node;
}

function count(n) {
  const word = { one: 'письмо', few: 'письма', many: 'писем' }[new Intl.PluralRules('ru').select(n)];
  return n + ' ' + word;
}

const localKey = (kind, scope = account.value) => `thunderbird-chats-${kind}:${scope}`;

function localLoad(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; }
  catch { return fallback; }
}

function localSave(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); return true; }
  catch { return false; }
}

function isMarked(thread) {
  return thread?.linkIds?.some(id => manualUnread.some(ids => ids.includes(id)));
}

function unseen(msg) {
  return !msg.sent && !msg.read && (msg.key ? !locallySeen.has(msg.key) : !ephemeralSeen.has(`${account.value}:${msg.id}`));
}

function updateLocalRead(messages, scope, seen) {
  const key = localKey('seen', scope);
  const stored = new Set(localLoad(key, scope === account.value ? [...locallySeen] : []));
  let changed = false;
  for (const msg of messages) {
    if (msg.sent) continue;
    const bucket = msg.key ? stored : ephemeralSeen;
    const id = msg.key || `${scope}:${msg.id}`;
    if (seen && !msg.read && !bucket.has(id)) { bucket.add(id); changed = true; }
    if (!seen && msg.read && bucket.delete(id)) changed = true;
  }
  if (!changed) return false;
  const kept = [...stored].slice(-1000);
  localSave(key, kept);
  if (scope === account.value) locallySeen = new Set(kept);
  return true;
}

// Match by message ID rather than timestamp: a late old-dated delivery is new.
// Reading through a visible bubble affects this chat badge, not Gmail history.
function markSeenThrough(thread, id, scope = account.value) {
  const index = thread?.messages?.findIndex(msg => msg.id === id) ?? -1;
  if (index < 0 || !updateLocalRead(thread.messages.slice(0, index + 1), scope, true) || scope !== account.value) return;
  const live = threads.find(t => t.messages.some(msg => msg.id === id));
  const button = [...list.children].find(row => row.dataset.threadId === live?.id);
  if (live && button) paintUnread(live, button);
}

function paintUnread(thread, button) {
  const manual = isMarked(thread);
  if (button) {
    const unread = thread.messages.some(unseen);
    button.classList.toggle('unread', !!(unread || manual));
    button.toggleAttribute('data-local-unread', manual);
    button.setAttribute('aria-label', [manual ? 'Непрочитано в Чатах' : unread ? 'Есть непрочитанные письма' : '', button.dataset.summary].filter(Boolean).join('. '));
  }
  if (thread === selected) {
    unreadButton.disabled = !thread.linkIds?.length || !!manual;
    unreadButton.textContent = manual ? 'Непрочитано в Чатах' : 'Пометить непрочитанным';
  }
}

function markThread(thread, marked) {
  const ids = thread.linkIds || [];
  if (!ids.length) return;
  const key = localKey('unread');
  const previous = localLoad(key, manualUnread);
  const next = previous.filter(mark => !mark.some(id => ids.includes(id)));
  if (marked) next.push(ids);
  if (!localSave(key, next)) {
    $('error').textContent = 'Не удалось сохранить локальную отметку.';
    return;
  }
  manualUnread = next;
}

function threadRow(thread) {
  const button = el('button');
  button.className = 'thread';
  const subject = thread.subject || 'Без темы';
  const last = thread.messages.at(-1);
  const who = last.sent ? 'Вы' : last.sender;
  const preview = [who, thread.preview].filter(Boolean).join(': ');
  button.title = subject;
  button.dataset.threadId = thread.id;
  button.dataset.summary = [subject, preview].filter(Boolean).join('. ');
  paintUnread(thread, button);
  button.append(el('strong', subject), time(thread.latestAt, true), el('span', preview));
  button.onclick = () => {
    closed = false;
    document.body.classList.add('in-chat');
    if (isMarked(thread)) markThread(thread, false);
    paintUnread(thread, button);
    opened = thread.id;
    viewing.clear();
    showThread(thread, button);
    if (narrow.matches) $('subject').focus();
  };
  return button;
}

function loadLocalSettings() {
  ({ allowed, defaultTo } = localLoad(localKey('correspondents'), { allowed: [], defaultTo: '' }));
  manualUnread = localLoad(localKey('unread'), []);
  locallySeen = new Set(localLoad(localKey('seen'), []));
  allowInput.value = allowed.join('\n');
  toInput.value = defaultTo;
  settingsStatus.textContent = '';
}

function paintNew() {
  newChat.disabled = !canCompose || newOpening;
  newChat.title = canCompose ? 'Открыть новое письмо в Thunderbird' : 'У этой учётной записи нет адреса отправителя';
}

$('save-correspondents').onclick = () => {
  if (account.disabled || !account.value) return;
  const emails = [...new Set(allowInput.value.trim().toLowerCase().split(/[\s,;]+/).filter(Boolean))];
  const to = toInput.value.trim().toLowerCase();
  const completeAddress = /^[^@\s,;<>]+@[^@\s,;<>]+$/u;
  if (emails.some(email => !completeAddress.test(email)) || (to && !completeAddress.test(to))) {
    settingsStatus.textContent = 'Укажи полные адреса, например name@example.com.';
    return;
  }
  if (!localSave(localKey('correspondents'), { allowed: emails, defaultTo: to })) {
    settingsStatus.textContent = 'Не удалось сохранить настройки.';
    return;
  }
  loadLocalSettings();
  settingsStatus.textContent = 'Сохранено в Чатах.';
  filter(true);
};

unreadButton.onclick = () => {
  if (!selected || unreadButton.disabled) return;
  markThread(selected, true);
  paintUnread(selected, list.querySelector('[aria-current]'));
};

newChat.onclick = async () => {
  if (newChat.disabled) return;
  const started = account.value;
  newOpening = true;
  $('new-chat-status').textContent = '';
  paintNew();
  try {
    await composeNew(started, defaultTo || (allowed.length === 1 ? allowed[0] : ''));
  } catch {
    if (account.value === started) $('new-chat-status').textContent = 'Не удалось открыть новое письмо в Thunderbird.';
  } finally {
    setTimeout(() => { newOpening = false; paintNew(); }, 500);
  }
};

window.addEventListener('storage', event => {
  if (!account.value || account.disabled) return;
  if (event.key === localKey('seen')) {
    locallySeen = new Set(localLoad(event.key, []));
    filter(true);
  } else if (event.key === localKey('unread')) {
    manualUnread = localLoad(localKey('unread'), []);
    filter(true);
  } else if (event.key === localKey('correspondents')) {
    loadLocalSettings();
    filter(true);
  }
});

const fileNumber = new Intl.NumberFormat('ru', { maximumFractionDigits: 1 });
function fileSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return fileNumber.format(bytes) + ' Б';
  if (bytes < 1048576) return fileNumber.format(bytes / 1024) + ' КБ';
  return fileNumber.format(bytes / 1048576) + ' МБ';
}

function messageBubble(msg, body) {
  const card = el('article');
  card.dataset.messageId = msg.id;
  if (!msg.sent && body?.text?.trim()) card.dataset.incoming = 'true';
  if (msg.sent) {
    card.className = 'sent';
    card.setAttribute('aria-label', 'Вы');
  } else {
    card.append(el('strong', msg.sender));
  }
  const line = el('div');
  const content = el('div');
  if (body?.text || body?.reason || !body?.attachments?.length) {
    content.append(el('p', body?.text || body?.reason || (body ? 'Нет текста для показа.' : 'Не удалось прочитать письмо.')));
  }
  if (body?.quote) {
    const details = el('details');
    const summary = el('summary', 'Показать цитату');
    details.ontoggle = () => { summary.textContent = details.open ? 'Скрыть цитату' : 'Показать цитату'; scheduleRead(); };
    details.append(summary, el('blockquote', body.quote));
    content.append(details);
  }
  if (body?.attachments?.length) {
    const files = el('ul');
    files.className = 'message-files';
    files.setAttribute('aria-label', 'Вложения');
    for (const { name, size, partName } of body.attachments) {
      const row = el('li');
      const file = el('button');
      file.type = 'button';
      file.className = 'message-file';
      const label = el('span', name);
      label.dir = 'auto';
      file.append(label);
      const sizeText = fileSize(size);
      if (sizeText) file.append(el('small', sizeText));
      if (!partName) file.title = 'Посмотреть в полном письме';
      file.onclick = partName
        ? () => native(file, () => openAttachment(msg.id, partName), msg.id, 'вложение')
        : () => native(file, openOriginal, msg.id);
      row.append(file);
      files.append(row);
    }
    content.append(files);
  }
  if (body?.attachmentsUnavailable) {
    const note = el('small', 'Список вложений доступен в полном письме.');
    note.className = 'message-note';
    content.append(note);
  }

  const originalButton = label => {
    const button = el('button', label);
    button.type = 'button';
    button.onclick = () => native(button, openOriginal, msg.id);
    return button;
  };
  if (body?.truncated || !body || body.reason || body.attachmentsUnavailable) {
    const full = originalButton(body?.truncated && body?.text ? 'Развернуть в Thunderbird' : 'Открыть полное письмо');
    full.className = 'message-full';
    content.append(full);
  }

  const tools = el('div');
  tools.className = 'message-tools';
  const actions = el('details');
  actions.className = 'message-menu';
  actions.name = 'message-actions';
  const summary = el('summary', '⋯');
  summary.setAttribute('aria-label', 'Действия с письмом');
  summary.title = 'Действия с письмом';
  const original = originalButton('Открыть полное письмо');
  original.onclick = async () => {
    await native(original, openOriginal, msg.id);
    actions.open = false;
  };
  actions.append(summary, original);
  card.oncontextmenu = event => {
    if (event.defaultPrevented || window.getSelection()?.toString() || event.target.closest('button, summary')) return;
    event.preventDefault();
    actions.open = true;
    original.focus();
  };
  actions.onkeydown = event => {
    if (event.key !== 'Escape' || !actions.open) return;
    event.preventDefault();
    actions.open = false;
    summary.focus();
  };
  tools.append(actions, time(msg.date));
  line.append(content, tools);
  card.append(line);
  return card;
}

async function native(button, fn, id, noun = 'письмо') {
  const rev = revision;
  $('error').textContent = '';
  button.disabled = true;
  try {
    await fn(id);
  } catch {
    if (rev === revision) {
      $('error').textContent = 'Thunderbird не смог открыть ' + noun + '. Обновите список и попробуйте ещё раз.';
    }
  } finally {
    button.disabled = false;
  }
}

function showReply(thread) {
  const incoming = thread?.messages.findLast(msg => !msg.sent);
  draft = drafts.get(thread?.id);
  if (!draft && thread) {
    // The thread ID can change when its oldest message leaves the recent list.
    const same = [...drafts].find(([, candidate]) => candidate.accountId === account.value &&
      thread.messages.some(msg => !msg.sent && msg.id === candidate.target.id));
    if (same) {
      drafts.delete(same[0]);
      draft = same[1];
      draft.threadId = thread.id;
      drafts.set(thread.id, draft);
    }
  }
  if (!draft && incoming) draft = { threadId: thread.id, accountId: account.value, target: incoming, text: '' };
  $('actions').hidden = !draft;
  renderReply();
}

function renderReply() {
  if (!draft) {
    editor.value = '';
    status.textContent = '';
    return;
  }
  if (editor.value !== draft.text) editor.value = draft.text;
  const date = stamp(draft.target.date);
  const label = `Ответ на письмо от: ${draft.target.sender}` + (date ? ` · ${date} ${time(draft.target.date).textContent}` : '');
  $('reply-target').textContent = $('reply-target').title = label;
  const typed = Boolean(draft.text.trim());
  const missing = !selected?.messages?.some(msg => !msg.sent && msg.id === draft.target.id);
  editor.disabled = opening === draft;
  clearReply.hidden = !draft.text;
  clearReply.disabled = opening === draft;
  reply.disabled = Boolean(opening) || missing || quoteBusy;
  nativeReply.hidden = !typed;
  nativeReply.disabled = reply.disabled;
  reply.textContent = typed ? (quoteGranted ? 'Открыть ответ с цитатой' : 'Открыть ответ без цитаты') : 'Ответить в Thunderbird';
  reply.title = typed && !quoteGranted ? 'Перенести текст без цитаты и автоматической подписи' : '';
  $('reply-hint').textContent = typed && quoteGranted && afterSend
    ? 'Черновик очистится после подтверждённой отправки в Thunderbird'
    : 'Проверка адресата и отправка в Thunderbird';
  status.textContent = missing ? 'Исходного письма нет в списке. Текст сохранён в этой вкладке.' : draft.status || '';
  status.toggleAttribute('data-error', missing || draft.failed);
}

editor.oninput = () => {
  if (!draft || editor.disabled) return;
  draft.text = editor.value;
  draft.edits = (draft.edits ?? 0) + 1;
  draft.status = '';
  draft.failed = false;
  if (draft.text) {
    drafts.set(draft.threadId, draft);
    renderReply();
  } else {
    drafts.delete(draft.threadId);
    showReply(selected);
  }
};
clearReply.onclick = () => {
  if (!draft || clearReply.disabled) return;
  drafts.delete(draft.threadId);
  showReply(selected);
  editor.focus();
};
async function openReply(manual = false) {
  if (!draft || opening || reply.disabled) return;
  const request = draft;
  const thread = selected;
  const { text, edits } = request;
  const preserve = !manual && !!text.trim() && quoteGranted;
  opening = request;
  request.status = '';
  request.failed = false;
  renderReply();
  try {
    const result = await replyOriginal(request.target.id, manual ? '' : text, request.accountId, preserve);
    if (manual) request.status = 'Открыт обычный ответ. Вставь текст из черновика вручную.';
    else if (preserve && !result?.inserted) {
      request.status = 'Открыт обычный ответ. Не удалось перенести текст, вставь его из черновика вручную.';
      request.failed = true;
    } else if (text.trim()) {
      const tracked = preserve && quoteGranted && afterSend && Number.isInteger(result?.tabId);
      if (tracked) {
        handoffs.set(result.tabId, { request, text, edits, thread });
        // Closed native windows may deliver a send event afterwards. Keep a
        // small bounded set instead of forgetting these on tabs.onRemoved.
        if (handoffs.size > 64) handoffs.delete(handoffs.keys().next().value);
      }
      request.status = tracked ? 'Текст открыт в Thunderbird. Письмо ещё не отправлено.'
        : 'Текст открыт в Thunderbird. После отправки черновик можно очистить здесь.';
    }
  } catch {
    request.status = 'Не удалось открыть ответ в Thunderbird. Можно попробовать ещё раз.';
    request.failed = true;
  } finally {
    // Guard rapid repeat clicks even if opening the native window returns immediately.
    setTimeout(() => { opening = undefined; renderReply(); }, 500);
    renderReply();
  }
}
reply.onclick = () => openReply();
nativeReply.onclick = () => openReply(true);

function nativeSent(tab, info) {
  if (!quoteGranted || !info || info.error) return;
  const expected = handoffs.get(tab?.id);
  if (!expected) return;
  if (info.mode === 'sendLater') {
    handoffs.delete(tab.id); // Queued is not actually sent.
    return;
  }
  if (info.mode !== 'sendNow' || typeof info.headerMessageId !== 'string' || !info.headerMessageId.trim()) return;
  handoffs.delete(tab.id);
  const { request, text, edits, thread } = expected;
  markSeenThrough(thread, request.target.id, request.accountId);
  if (drafts.get(request.threadId) !== request || request.text !== text || request.edits !== edits) return;
  drafts.delete(request.threadId);
  if (draft === request) {
    showReply(selected);
    if (draft) draft.status = 'Письмо отправлено. Черновик очищен.';
    renderReply();
  }
}

function watchNativeSend() {
  if (quoteGranted && !afterSend) {
    try {
      const event = messenger.compose.onAfterSend;
      event?.addListener(nativeSent);
      afterSend = event;
    } catch { /* Keep the draft if this notification is unavailable. */ }
  } else if (!quoteGranted) {
    try { afterSend?.removeListener(nativeSent); } catch { /* Permission can already be revoked. */ }
    afterSend = undefined;
    handoffs.clear();
  }
}

async function checkQuotePermission() {
  if (!globalThis.messenger?.permissions || quoteBusy) return;
  try {
    const granted = await messenger.permissions.contains(quotePermission);
    if (quoteBusy) return;
    keepQuote.checked = quoteGranted = granted;
    keepQuote.disabled = false;
  } catch {
    keepQuote.checked = quoteGranted = false;
    keepQuote.disabled = true;
  }
  watchNativeSend();
  renderReply();
}
keepQuote.onchange = async () => {
  const notice = $('quote-permission-status');
  quoteBusy = true;
  keepQuote.disabled = true;
  notice.textContent = '';
  renderReply();
  try {
    if (keepQuote.checked) {
      if (!await messenger.permissions.request(quotePermission)) notice.textContent = 'Разрешение не выдано. Можно открыть обычный ответ.';
    } else await messenger.permissions.remove(quotePermission);
  } catch {
    notice.textContent = 'Не удалось изменить настройку переноса ответа.';
  }
  quoteBusy = false;
  await checkQuotePermission();
};
globalThis.messenger?.permissions?.onAdded?.addListener(checkQuotePermission);
globalThis.messenger?.permissions?.onRemoved?.addListener(checkQuotePermission);
checkQuotePermission();

// Keep the request small for long threads. Never paint a late result in another chat.
async function showThread(thread, button, size = 20, updating = false) {
  const rev = ++revision;
  if (thread?.id !== opened) opened = undefined;
  clearTimeout(readTimer);
  selected = thread;
  list.querySelector('[aria-current]')?.removeAttribute('aria-current');
  button?.setAttribute('aria-current', 'true');
  $('head').hidden = !thread;
  if (thread) paintUnread(thread, button);
  $('error').textContent = '';
  if (!updating) feed.replaceChildren();
  showReply(thread);
  if (!thread) return;

  const messages = thread.messages;
  $('subject').textContent = $('subject').title = thread.subject || 'Без темы';
  $('meta').textContent = $('meta').title = [thread.participants && thread.participants + ' и вы', count(messages.length)].filter(Boolean).join(' · ');
  $('original').disabled = false;
  $('original').onclick = () => native($('original'), openOriginal, messages.at(-1).id);

  const cards = new Map([...feed.querySelectorAll('article')].map(card => [card.dataset.messageId, card]));
  if (!cards.size) {
    const pending = el('div', 'Загрузка писем…');
    pending.setAttribute('role', 'status');
    feed.replaceChildren(pending);
  }
  // Keep the first visible message in the page even as new replies arrive.
  const first = messages.findIndex(msg => cards.has(String(msg.id)));
  if (first >= 0) size = Math.max(size, messages.length - first);
  const page = messages.slice(-size);
  const results = [];
  // Bound simultaneous MIME parsing, especially for messages with large files.
  for (let i = 0; i < page.length; i += 3) {
    results.push(...await Promise.allSettled(page.slice(i, i + 3)
      .map(msg => cards.has(String(msg.id)) ? null : loadMessage(msg.id))));
    if (rev !== revision) return;
  }
  const top = feed.scrollTop;
  const follow = feed.scrollHeight - feed.clientHeight - top < 32;
  feed.replaceChildren();
  if (messages.length > size) {
    const older = el('button', 'Показать предыдущие письма');
    older.id = 'older';
    older.onclick = () => showThread(selected, list.querySelector('[aria-current]'), size + 20);
    feed.append(older);
  }
  let previous;
  page.forEach((msg, i) => {
    const day = stamp(msg.date);
    if (day && day !== previous) {
      const separator = el('div', day);
      separator.className = 'day';
      feed.append(separator);
    }
    previous = day;
    feed.append(cards.get(String(msg.id)) || messageBubble(msg, results[i].value));
  });
  if (updating) feed.scrollTop = follow ? feed.scrollHeight : top;
  else if (size === 20) feed.scrollTop = feed.scrollHeight;
  else {
    feed.focus();
    feed.scrollTop = 0;
  }
  scheduleRead();
}

function filter(updating = false) {
  const needle = query.value.trim().toLocaleLowerCase('ru');
  const allowedThreads = allowed.length ? threads.filter(t => t.correspondents?.some(email => allowed.includes(email))) : threads;
  const visible = allowedThreads.filter(t => [t.subject, t.participants, ...t.messages.map(m => m.sender)]
    .some(field => field?.toLocaleLowerCase('ru').includes(needle)));
  // The oldest message (and hence thread id) can leave the recent window.
  const previous = updating && selected?.messages && new Set(selected.messages.map(msg => msg.id));
  const match = visible.find(t => t.id === selected?.id) ||
    (previous && visible.find(t => t.messages.some(msg => previous.has(msg.id))));
  const current = closed ? undefined : match || visible[0];
  if (updating && match && selected?.id === opened) opened = match.id;
  const buttons = visible.map(threadRow);
  list.replaceChildren(...buttons);
  const active = buttons[visible.indexOf(current)];
  if (current && (current === selected || (match && JSON.stringify(current) === JSON.stringify(selected)))) {
    selected = current;
    active.setAttribute('aria-current', 'true');
    paintUnread(current, active);
  } else showThread(current, active, 20, Boolean(updating && match));
  $('notice').textContent = !visible.length
    ? (needle ? 'В загруженных цепочках совпадений нет.' : allowed.length ? 'С этими адресами пока нет загруженных цепочек.' : 'Во «Входящих» и «Отправленных» нет писем.')
    : limited ? 'Показаны только последние письма.' : '';
  if (!current) document.body.classList.remove('in-chat');
}

async function refresh() {
  const keepId = selected?.id;
  const keepOpened = keepId && keepId === opened;
  const keepAccount = account.value || localLoad('thunderbird-chats-account', '');
  previews = new Map();
  query.disabled = account.disabled = $('refresh').disabled = true;
  canCompose = false;
  paintNew();
  list.replaceChildren();
  threads = [];
  showThread();
  $('notice').textContent = 'Загрузка цепочек…';
  try {
    const accounts = await listAccounts();
    account.replaceChildren(...accounts.map(a => new Option(a.name, a.id)));
    $('account-picker').hidden = $('correspondents-settings').hidden = !accounts.length;
    if (!accounts.length) {
      $('notice').textContent = 'Добавьте почтовую учётную запись в Thunderbird и обновите список.';
      document.body.classList.remove('in-chat');
      return;
    }
    if (accounts.some(a => a.id === keepAccount)) account.value = keepAccount;
    localSave('thunderbird-chats-account', account.value);
    loadLocalSettings();
    canCompose = !!accounts.find(a => a.id === account.value)?.canCompose;
    const result = await loadThreads(account.value, previews);
    limited = result.limited;
    threads = result.threads.filter(t => t.messages.length);
    updateLocalRead(threads.flatMap(t => t.messages), account.value, false);
    // Use the stable ID after an explicit refresh, even though objects have changed.
    if (keepId && account.value === keepAccount) {
      selected = { id: keepId };
      if (keepOpened) opened = keepId;
    }
    filter();
    list.querySelector('[aria-current]')?.scrollIntoView({block: 'nearest'});
  } catch {
    document.body.classList.remove('in-chat');
    $('notice').textContent = 'Не удалось загрузить почту. Проверьте подключение и обновите список.';
  } finally {
    query.disabled = !threads.length;
    account.disabled = $('refresh').disabled = false;
    paintNew();
    if (dirty) scheduleSync();
  }
}

// New mail can be followed by a folder count change. Sent copies may only
// trigger the latter. Coalesce both and reconcile missed events on focus.
function scheduleSync() {
  dirty = true;
  if (document.hidden || syncTimer || syncing || account.disabled) return;
  syncTimer = setTimeout(sync, 350);
}

async function sync() {
  syncTimer = null;
  if (document.hidden || account.disabled || !account.value) return;
  const cache = previews;
  syncing = true;
  dirty = false;
  try {
    const result = await loadThreads(account.value, cache);
    if (cache !== previews) return; // manual refresh or account switch
    const next = result.threads.filter(t => t.messages.length);
    updateLocalRead(next.flatMap(t => t.messages), account.value, false);
    if (limited === result.limited && JSON.stringify(next) === JSON.stringify(threads)
        && !$('notice').hasAttribute('data-stale')) return;
    threads = next;
    limited = result.limited;
    query.disabled = !threads.length;
    $('notice').removeAttribute('data-stale');
    filter(true);
  } catch {
    if (cache === previews) {
      $('notice').setAttribute('data-stale', '');
      $('notice').textContent = 'Не удалось обновить почту. Показаны предыдущие письма.';
    }
  } finally {
    syncing = false;
    if (dirty) scheduleSync();
  }
}

function folderChange(folder) {
  if (folder?.accountId === account.value && folder.specialUse?.some(use => use === 'inbox' || use === 'sent')) scheduleSync();
}
globalThis.messenger?.messages?.onNewMailReceived?.addListener(folderChange, true);
globalThis.messenger?.folders?.onFolderInfoChanged?.addListener(folderChange);
globalThis.messenger?.messages?.onUpdated?.addListener((msg, change) => {
  if (typeof change?.read !== 'boolean') return;
  // When Thunderbird reports a deliberate server read-state change, let it
  // supersede the old local view record even if two changes coalesce before sync.
  if (msg.folder?.accountId === account.value && msg.folder.specialUse?.includes('inbox')) {
    const known = threads.flatMap(t => t.messages).find(m => m.id === msg.id);
    if (known) updateLocalRead([{ ...known, read: true }], account.value, false);
  }
  folderChange(msg.folder);
});
window.addEventListener('focus', scheduleSync);
document.addEventListener('visibilitychange', scheduleSync);
// IMAP can already have a new header even if we missed its notification.
// Reuse the cached, non-destructive refresh only while Chats is visible.
setInterval(() => {
  if (!document.hidden && !syncing && !account.disabled && account.value) scheduleSync();
}, 60_000);
query.oninput = () => filter();
account.onchange = () => { query.value = ''; $('new-chat-status').textContent = ''; selected = undefined; refresh(); };
$('refresh').onclick = refresh;
function closeChat() {
  const row = list.querySelector('[aria-current]');
  closed = true;
  opened = undefined;
  viewing.clear();
  document.body.classList.remove('in-chat');
  showThread();
  row?.focus();
}
$('back').onclick = closeChat;
$('close-chat').onclick = closeChat;
list.onkeydown = event => {
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    const next = event.key === 'ArrowDown' ? event.target.nextElementSibling : event.target.previousElementSibling;
    next?.focus();
  }
};

// Grant only on an explicit click. Revoking the optional permission also
// disables this setting in other open chat tabs and after a restart.
const markRead = $('mark-read');
const readPermission = { permissions: ['messagesUpdate'] };
async function checkReadPermission() {
  if (!globalThis.messenger?.permissions) return;
  try {
    markRead.checked = await messenger.permissions.contains(readPermission);
    markRead.disabled = false;
    scheduleRead();
  } catch {
    markRead.checked = false;
    markRead.disabled = true;
  }
}
markRead.onchange = async () => {
  markRead.disabled = true;
  clearTimeout(readTimer);
  try {
    if (markRead.checked) await messenger.permissions.request(readPermission);
    else await messenger.permissions.remove(readPermission);
  } catch {
    $('error').textContent = 'Не удалось изменить настройку прочтения.';
  }
  await checkReadPermission();
};
globalThis.messenger?.permissions?.onRemoved?.addListener(checkReadPermission);
checkReadPermission();

function activelyReading() {
  return opened && selected?.id === opened && !document.hidden && document.hasFocus();
}

function visible(card) {
  if (!activelyReading() || !card.isConnected) return false;
  const { top, bottom } = feed.getBoundingClientRect();
  const bounds = card.getBoundingClientRect();
  const height = Math.min(bottom, bounds.bottom) - Math.max(top, bounds.top);
  return height > 0 && height >= .75 * Math.min(bounds.height, bottom - top);
}

async function syncReadFlag(card, dwell) {
  if (dwell.gmailAttempted || !markRead.checked || markRead.disabled) return;
  const id = Number(card.dataset.messageId), scope = account.value;
  if (!selected?.messages.some(m => m.id === id && !m.sent && !m.read)) return;
  dwell.gmailAttempted = true;
  try {
    const msg = await messenger.messages.get(id);
    if (msg.read || msg.external || msg.junk || msg.folder?.accountId !== scope ||
        account.value !== scope || !msg.folder.specialUse?.includes('inbox') ||
        !markRead.checked || markRead.disabled || !visible(card) || viewing.get(card) !== dwell) return;
    await messenger.messages.update(id, { read: true });
    scheduleSync();
  } catch {
    if (visible(card)) $('error').textContent = 'Не удалось отметить письмо прочитанным.';
  }
}

function scheduleRead() {
  clearTimeout(readTimer);
  if (!activelyReading()) { viewing.clear(); return; }
  const cards = new Set([...feed.querySelectorAll('article[data-incoming]')].filter(visible));
  for (const card of viewing.keys()) if (!cards.has(card)) viewing.delete(card);
  const now = performance.now(), ready = new Set();
  let delay = Infinity;
  for (const card of cards) {
    if (!viewing.has(card)) viewing.set(card, { since: now });
    const dwell = viewing.get(card);
    const remaining = 1000 - (now - dwell.since);
    if (remaining > 0) { delay = Math.min(delay, remaining); continue; }
    if (!dwell.countedLocally) {
      dwell.countedLocally = true;
      ready.add(Number(card.dataset.messageId));
    }
    syncReadFlag(card, dwell);
  }
  const last = selected.messages.findLast(msg => ready.has(msg.id));
  if (last) markSeenThrough(selected, last.id);
  if (Number.isFinite(delay)) readTimer = setTimeout(scheduleRead, Math.max(1, delay));
}

function startReading(event) {
  if (!event.isTrusted || !selected || opened === selected.id) return;
  // A real click/scroll in a preselected chat counts as opening it; merely
  // displaying the first thread after launch never counts.
  opened = selected.id;
  scheduleRead();
}
feed.addEventListener('pointerdown', startReading);
feed.addEventListener('wheel', startReading, { passive: true });
editor.addEventListener('input', startReading);
feed.addEventListener('scroll', scheduleRead, { passive: true });
window.addEventListener('focus', scheduleRead);
window.addEventListener('blur', () => { clearTimeout(readTimer); viewing.clear(); });
document.addEventListener('visibilitychange', scheduleRead);
new ResizeObserver(scheduleRead).observe(feed);
refresh();
