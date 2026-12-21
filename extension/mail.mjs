// Thunderbird 140+. The adapter neither renders mail HTML nor changes message flags.
const LIMIT = 100;
const DAY = 86_400_000;
const CHAT_CHARS = 2400;
// getFull has no byte-range overload. Do not fetch an unbounded MIME tree
// just because the user opened a thread containing an exceptionally large mail.
const CHAT_MIME_LIMIT = 32 * 1024 * 1024;

export async function listAccounts() {
  const accounts = await messenger.accounts.list(false);
  return accounts.filter(a => a.type !== 'rss' && a.type !== 'nntp')
    .sort((a, b) => Number(a.type === 'local') - Number(b.type === 'local'))
    .map(({ id, name, identities }) => ({ id, name, canCompose: !!identities?.[0]?.id }));
}

async function recent(folderId, accountId, sorted) {
  // Sorted list() arrived in 148, after getHeaders(). Earlier list() can
  // return the oldest mail first, so scan a date window, keeping a bounded top N.
  const api = messenger.messages;
  let page = sorted
    ? await api.list(folderId, { sortType: 'date', sortOrder: 'descending' })
    : await api.query({ folderId, includeSubFolders: false, messagesPerPage: 250,
                        fromDate: new Date(Date.now() - 90 * DAY) });
  const items = [];
  let limited = !sorted;
  for (;;) {
    for (const msg of page.messages) {
      if (!msg.external && !msg.junk && !msg.folder?.isVirtual && msg.folder?.accountId === accountId) items.push(msg);
    }
    items.sort((a, b) => b.date - a.date);
    if (items.length > LIMIT) {
      limited = true;
      items.length = LIMIT;
    }
    if (!page.id) break;
    if (sorted && items.length === LIMIT) {
      await api.abortList(page.id);
      limited = true;
      break;
    }
    page = await api.continueList(page.id);
  }
  return { items, limited };
}

function header(headers, name) {
  const key = Object.keys(headers || {}).find(k => k.toLowerCase() === name);
  return key ? [].concat(headers[key]).join(' ') : '';
}

function isFile(part) {
  // Thunderbird sets name (even the empty string) on attachment parts.
  return typeof part.name === 'string' || /^\s*attachment\b/i.test(header(part.headers, 'content-disposition'));
}

// Use only human-readable, non-attachment parts. Stop accumulating text as
// soon as the caller has enough; Thunderbird alone serializes HTML to text.
async function plain(part, root = true, limit = CHAT_CHARS + 1) {
  if (!part || isFile(part) || limit <= 0) return '';
  const type = (part.contentType || '').split(';')[0].toLowerCase();
  if (!root && type.startsWith('message/')) return ''; // attached message
  if (type === 'text/plain') return (part.body || '').slice(0, limit);
  if (type === 'text/html' && part.body) {
    // Thunderbird only prefixes cited blocks with '>' when type=cite is set.
    const body = part.body.replace(/<blockquote(?=[\s>])/gi, '<blockquote type="cite"');
    const text = await messenger.messengerUtilities.convertToPlainText(body, { flowed: false });
    return text.slice(0, limit);
  }
  const children = part.parts || [];
  if (type === 'multipart/alternative') {
    for (const p of [...children].sort((a, b) => Number(b.contentType === 'text/plain') - Number(a.contentType === 'text/plain'))) {
      const body = await plain(p, false, limit);
      if (body.trim()) return body;
    }
    return '';
  }
  let text = '';
  for (const p of children) {
    if (text.length >= limit) break;
    const body = await plain(p, false, limit - text.length);
    if (body) text += (text ? '\n' : '') + body;
    if (text && type === 'multipart/related') break;
  }
  return text.slice(0, limit);
}

// Only fold a trailing citation. If the author responded inline, keep those
// answers visible instead of dropping everything after the first '>'.
function splitQuote(body) {
  const lines = body.replace(/\r\n?/g, '\n').trim().split('\n');
  // Thunderbird may append the sender's signature below the quoted history.
  // Only skip a signature delimiter immediately following a quote, not an inline reply.
  const signature = lines.findLastIndex(line => /^--\s*$/.test(line));
  const before = signature > 0 && lines.slice(0, signature).findLast(line => line.trim());
  const end = before && /^\s*>/.test(before) ? signature : lines.length;
  let cut = end;
  while (cut && (!lines[cut - 1].trim() || /^\s*>/.test(lines[cut - 1]))) cut--;
  const lead = /^(?:On\s.+\bwrote:|.+\s(?:написал(?:а|\(а\))?|пишет)\s*:|(?:пн|вт|ср|чт|пт|сб|вс),\s+\d{1,2}\s.+:)$/i;
  if (cut < end) {
    const start = cut;
    for (let i = start - 1; i >= Math.max(1, start - 3); i--) {
      const line = lines.slice(i, start).join(' ').trim();
      if (line.length < 512 && lead.test(line)) {
        cut = i;
        break;
      }
    }
  } else {
    // Outlook and HTML replies may have a divider without quote prefixes.
    const inline = lines.some(l => /^\s*>/.test(l));
    const divider = lines.findIndex((line, i) => i > 0 && i < lines.length - 1 && line.length < 512 &&
      (/^\s*-{2,}\s*(?:Original Message|Исходное сообщение)\s*-{2,}\s*$/i.test(line) ||
       (!inline && lead.test(line.trim()))));
    if (divider > 0) cut = divider;
  }
  if (!cut || cut === end) return { text: lines.join('\n'), quote: '' };
  const text = lines.slice(0, cut).join('\n').trim();
  const footer = lines.slice(end).join('\n');
  return { text: footer ? text + '\n\n' + footer : text, quote: lines.slice(cut, end).join('\n').trim() };
}

function filesIn(full) {
  const files = [];
  function visit(part) {
    if (isFile(part)) {
      const nativeOnly = part.contentType === 'text/x-moz-deleted' ||
        header(part.headers, 'x-mozilla-external-attachment-url') ||
        header(part.headers, 'x-mozilla-cloud-part');
      files.push({
        name: (part.name || '').replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '').trim() || 'Вложение',
        size: Number.isSafeInteger(part.size) && part.size >= 0 ? part.size : null,
        partName: !nativeOnly && part.partName ? part.partName : null
      });
      return;
    }
    // A forwarded .eml is one attachment, not part of this message's chat.
    if (part !== full && /^message\//i.test(part.contentType || '')) return;
    for (const child of part.parts || []) visit(child);
  }
  visit(full);
  return files;
}

export async function loadMessage(id) {
  const unavailable = reason => ({ text: '', quote: '', reason, attachments: [], attachmentsUnavailable: true });
  let full;
  try {
    const msg = await messenger.messages.get(id);
    if (msg.headersOnly) return unavailable('В Thunderbird пока загружены только заголовки.');
    if (msg.size > CHAT_MIME_LIMIT) return unavailable('Размер письма превышает 32 МБ.');
    // Decoded getFull omits attachment bodies; unlike listAttachments or
    // listInlineTextParts it also lets us explicitly decline decryption.
    full = await messenger.messages.getFull(id, { decrypt: false });
  } catch {
    return unavailable('Не удалось загрузить содержимое письма.');
  }
  if (full.decryptionStatus === 'skipped' || full.decryptionStatus === 'fail') {
    return unavailable('Зашифрованное письмо.');
  }
  const attachments = filesIn(full);
  try {
    const body = await plain(full);
    const truncated = body.length > CHAT_CHARS;
    const excerpt = truncated ? body.slice(0, CHAT_CHARS).replace(/[\uD800-\uDBFF]$/, '').trimEnd() : body;
    return { ...splitQuote(excerpt), truncated, attachments };
  } catch {
    return { text: '', quote: '', reason: 'Не удалось прочитать текст письма.', attachments };
  }
}

export async function openAttachment(id, partName) {
  if (!partName) throw new Error('Вложение доступно в полном письме.');
  const tab = await messenger.tabs.getCurrent();
  if (!Number.isInteger(tab?.id)) throw new Error('Вкладка чата не найдена.');
  return messenger.messages.openAttachment(id, partName, tab.id);
}

async function addresses(raw) {
  if (!raw) return [];
  try {
    return await messenger.messengerUtilities.parseMailboxString(raw);
  } catch {
    return [{ name: raw }];
  }
}

// Match only real Message-IDs, never a Re: prefix, subject, or participant.
function ids(raw = '') {
  const matches = [...raw.matchAll(/<([^<>\s@]+@[^<>\s@]+)>/g)].map(m => m[1]);
  if (!matches.length && /^[^<>\s@]+@[^<>\s@]+$/.test(raw.trim())) matches.push(raw.trim());
  return matches;
}

async function describe({ msg, sent }, own) {
  let headers = {}, preview = '', partial = false;
  try {
    if (msg.size > 512 * 1024 || msg.headersOnly) {
      if (messenger.messages.getHeaders) headers = await messenger.messages.getHeaders(msg.id);
      else partial = true;
    } else {
      const full = await messenger.messages.getFull(msg.id, { decrypt: false });
      headers = full.headers;
      const body = await plain(full);
      preview = splitQuote(body).text.slice(0, 180).replace(/\s+/g, ' ');
    }
  } catch {
    // Offline, encrypted or moved message: still show its subject and author.
    partial = true;
  }
  const [author] = await addresses(msg.author);
  const sender = author?.name || author?.email || msg.author || 'Неизвестный отправитель';
  const people = sent ? await addresses([...(msg.recipients || []), ...(msg.ccList || [])].join(', ')) : [author];
  const contacts = people.filter(p => p && !own.has(p.email?.toLowerCase()));
  const date = Number.isFinite(+msg.date) ? new Date(msg.date).toISOString() : '';
  const key = ids(msg.headerMessageId)[0] || ids(header(headers, 'message-id'))[0];
  return {
    key,
    refs: [...ids(header(headers, 'references')), ...ids(header(headers, 'in-reply-to'))],
    subject: msg.subject, contacts, preview, partial,
    message: { id: msg.id, key, sender, sent, date, read: !!msg.read }
  };
}

function group(rows, accountId) {
  // The same mail can be listed in multiple IMAP folders. Prefer a sent copy.
  const unique = new Map();
  for (const row of rows) {
    const key = row.key || row.message.id;
    if (!unique.has(key) || row.message.sent) unique.set(key, row);
  }
  // An explicit common ancestor is sufficient, even if it is archived or
  // outside our window. Component membership is scoped to this one account.
  const parent = new Map();
  function root(key) {
    while (parent.has(key)) key = parent.get(key);
    return key;
  }
  for (const [key, row] of unique) {
    const self = root(key);
    for (const ref of row.refs) {
      const other = root(ref);
      if (self !== other) parent.set(other, self);
    }
  }
  const groups = new Map();
  for (const [key, row] of unique) {
    const id = root(key);
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(row);
  }
  const threads = [];
  for (const group of groups.values()) {
    group.sort((a, b) => a.message.date.localeCompare(b.message.date) || a.message.id - b.message.id);
    const first = group[0], last = group.at(-1);
    const people = new Map();
    for (const row of group) {
      for (const p of row.contacts) {
        const key = p.email?.toLowerCase() || p.name;
        if (key && (!people.has(key) || p.name)) people.set(key, p.name || p.email);
      }
    }
    const messages = group.map(row => row.message);
    threads.push({
      id: accountId + ':' + first.message.id,
      subject: (first.subject || last.subject || '').replace(/^(?:\s*re(?:\[\d+\])?:\s*)+/i, '').trim(),
      participants: [...people.values()].join(', '),
      correspondents: [...new Set(group.flatMap(row => row.contacts.map(p => p.email?.trim().toLowerCase()).filter(Boolean)))],
      linkIds: [...new Set(group.flatMap(row => [row.key, ...row.refs]).filter(Boolean))],
      latestAt: last.message.date, preview: last.preview,
      unread: messages.some(m => !m.sent && !m.read), messages
    });
  }
  return threads.sort((a, b) => b.latestAt.localeCompare(a.latestAt));
}

export async function loadThreads(accountId, cache = new Map()) {
  if (!accountId) throw new Error('Не выбрана учётная запись');
  const account = await messenger.accounts.get(accountId, false);
  const own = new Set(account.identities.map(i => i.email?.toLowerCase()).filter(Boolean));
  const folders = await messenger.folders.query({ accountId });
  const sorted = Number.parseInt((await messenger.runtime.getBrowserInfo()).version, 10) >= 148;
  const pending = [], rows = [];
  let limited = false;
  for (const folder of folders) {
    if (folder.accountId !== accountId || folder.isVirtual || folder.isUnified || folder.isTag) continue;
    const uses = folder.specialUse || [];
    if (!uses.some(use => use === 'inbox' || use === 'sent') ||
        uses.some(use => ['junk', 'trash', 'drafts', 'outbox', 'templates'].includes(use))) continue;
    const result = await recent(folder.id, accountId, sorted);
    limited ||= result.limited;
    for (const msg of result.items) {
      pending.push({ msg, sent: uses.includes('sent') });
    }
  }
  // Keep only the current account's recent previews for this tab. A folder
  // notification shouldn't fetch hundreds of unchanged IMAP bodies again.
  const active = new Set(pending.map(({ msg }) => msg.id));
  for (const id of cache.keys()) if (!active.has(id)) cache.delete(id);
  async function row(item) {
    const { msg, sent } = item;
    const existing = cache.get(msg.id);
    if (existing && existing.message.sent === sent && existing.message.read === !!msg.read) return existing;
    const result = await describe(item, own);
    if (!result.partial && !msg.headersOnly) cache.set(msg.id, result);
    else cache.delete(msg.id);
    return result;
  }
  // Limit concurrent requests to Thunderbird, especially for IMAP profiles.
  for (let i = 0; i < pending.length; i += 5) {
    rows.push(...await Promise.all(pending.slice(i, i + 5).map(row)));
  }
  return { threads: group(rows, accountId), limited: limited || rows.some(r => r.partial) };
}

export function openOriginal(id) {
  return messenger.messageDisplay.open({ messageId: id, location: 'tab' });
}

export async function composeNew(accountId, to) {
  const { identities } = await messenger.accounts.get(accountId, false);
  const identity = identities[0];
  if (!identity?.id) throw new Error('В этой учётной записи нет адреса отправителя');
  return messenger.compose.beginNew({ identityId: identity.id, ...(to ? { to: [to] } : {}) });
}

function htmlReply(body, text) {
  // Only splice into Thunderbird's generated HTML document. Do not parse or
  // reconstruct the quoted mail, and never let typing become HTML markup.
  const prompt = body.match(/^\s*(?:<!doctype html[^>]*>\s*)?<html[\s>][\s\S]*?<body\b(?:[^"'<>]|"[^"]*"|'[^']*')*>/i)?.[0];
  if (!prompt) throw new Error('Не распознано тело ответа');
  const safe = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br>');
  return prompt + '<div dir="auto" style="white-space:pre-wrap">' + safe + '</div><br>' + body.slice(prompt.length);
}

export async function replyOriginal(id, text = '', accountId, keepNative = false) {
  const msg = await messenger.messages.get(id);
  const typed = Boolean(text.trim());
  if (accountId && msg.folder?.accountId !== accountId) throw new Error('Письмо перемещено');
  if (!msg.folder?.accountId) {
    if (typed) throw new Error('Не найдена учётная запись');
    return openOriginal(id);
  }
  const { identities } = await messenger.accounts.get(msg.folder.accountId, false);
  const addressees = await addresses([...(msg.recipients || []), ...(msg.ccList || [])].join(', '));
  const emails = new Set(addressees.map(p => p.email?.toLowerCase()).filter(Boolean));
  const matches = identities.filter(i => emails.has(i.email?.toLowerCase()));
  // The account's first identity is its default, not the global default.
  const identity = matches.length === 1 ? matches[0] : identities[0];
  if (!identity?.id) {
    if (typed) throw new Error('Не найден адрес отправителя');
    return openOriginal(id);
  }
  const transfer = typed && keepNative;
  const tab = await messenger.compose.beginReply(id, 'replyToSender', {
    identityId: identity.id,
    ...(typed && !transfer ? { plainTextBody: text } : {})
  });
  if (!transfer) return tab;
  try {
    const details = await messenger.compose.getComposeDetails(tab.id);
    // Never touch any other compose tab, or overwrite a reply already edited.
    if (details.type !== 'reply' || details.relatedMessageId !== id || details.isModified ||
        typeof details.isPlainText !== 'boolean' || (details.isPlainText && typeof details.plainTextBody !== 'string')) return { inserted: false };
    const normalized = text.replace(/\r\n?/g, '\n');
    const body = details.isPlainText
      ? { plainTextBody: normalized + '\n\n' + details.plainTextBody }
      : { body: htmlReply(details.body, normalized) };
    await messenger.compose.setComposeDetails(tab.id, body);
    return { inserted: true, tabId: tab.id };
  } catch {
    // The regular native reply is already open. Keep the chat draft available
    // for manual paste; never replace the native quote on a failure.
    return { inserted: false };
  }
}
