import test from 'node:test';
import assert from 'node:assert/strict';
import { loadMessage, openAttachment } from '../extension/mail.mjs';

// Only the documented return shapes are supplied; there is no real account,
// network request, attachment reader, HTML renderer or system file handler.
function fixture(full, header = {}, extra = {}) {
  const calls = [];
  globalThis.messenger = {
    messages: {
      get: async id => { calls.push(['get', id]); return { size: 1000, ...header }; },
      getFull: async (id, opts) => { calls.push(['getFull', id, opts]); return full; },
      openAttachment: async (...args) => { calls.push(['openAttachment', ...args]); }
    },
    tabs: { getCurrent: async () => ({ id: 37 }) },
    ...extra
  };
  return calls;
}
const text = body => ({ contentType: 'text/plain', body });
const envelope = (...parts) => ({ contentType: 'message/rfc822', partName: '', decryptionStatus: 'none',
  parts: [{ contentType: 'multipart/mixed', partName: '1', parts }] });

test('large mixed mail: show its actual short text and files, do not read attachment bodies', async () => {
  const calls = fixture(envelope(text('Вот обещанная иллюстрация.'),
    { contentType: 'image/png', name: 'Эскиз.png', partName: '1.2', size: 2_500_000 },
    { contentType: 'text/plain', name: 'Итоги.txt', partName: '1.3', size: 17,
      get body() { throw Error('Attachment content was accessed'); } }
  ), { size: 4_000_000 });
  const view = await loadMessage(40);
  assert.equal(view.text, 'Вот обещанная иллюстрация.');
  assert.equal(view.truncated, false);
  assert.deepEqual(view.attachments, [
    { name: 'Эскиз.png', size: 2_500_000, partName: '1.2' },
    { name: 'Итоги.txt', size: 17, partName: '1.3' }
  ]);
  assert.deepEqual(calls, [['get', 40], ['getFull', 40, { decrypt: false }]]);
});

test('single native action uses the exact message, part and parent tab; never guesses tab', async () => {
  const calls = fixture(envelope());
  await openAttachment(73, '1.5');
  assert.deepEqual(calls, [['openAttachment', 73, '1.5', 37]]);
  globalThis.messenger.tabs.getCurrent = async () => undefined;
  await assert.rejects(() => openAttachment(73, '1.5'));
  await assert.rejects(() => openAttachment(73, null));
  assert.equal(calls.length, 1);
});

test('long text shows its beginning, never a dangling surrogate or late hidden body', async () => {
  fixture(envelope(text('а'.repeat(2399) + '🎭' + 'x'.repeat(50_000) + 'LAST')));
  const result = await loadMessage(7);
  assert.equal(result.text, 'а'.repeat(2399));
  assert.equal(result.truncated, true);
  assert.equal(result.quote, '');
});

test('short messages retain trailing quote folding; plain alternative wins', async () => {
  fixture(envelope({ contentType: 'multipart/alternative', parts: [
    { contentType: 'text/html', body: 'not rendered' }, text('Готово.\n\n> Старое письмо')
  ] }));
  const result = await loadMessage(8);
  assert.deepEqual([result.text, result.quote, result.truncated, result.attachments], ['Готово.', '> Старое письмо', false, []]);
});

test('HTML is converted by Thunderbird, not inserted as markup; long result gets a snippet', async () => {
  let converted = 0;
  fixture(envelope({ contentType: 'text/html', body: '<p>...</p>' }), {}, {
    messengerUtilities: { convertToPlainText: async () => { converted++; return 'Начало. ' + 'ы'.repeat(50_000); } }
  });
  const result = await loadMessage(9);
  assert.equal(converted, 1);
  assert.equal(result.text.length, 2400);
  assert.ok(result.text.startsWith('Начало. '));
  assert.equal(result.truncated, true);
});

test('unnamed and forwarded files stay single, detached/deleted files open only in the original', async () => {
  fixture(envelope(
    { contentType: 'image/png', name: '', partName: '1.1', size: 0 },
    { contentType: 'message/rfc822', name: 'Письмо.eml', partName: '1.2', size: 50,
      parts: [{ name: 'inner.txt', partName: '1.2.1', contentType: 'text/plain', body: 'private' }] },
    { contentType: 'text/x-moz-deleted', name: 'old.txt', partName: '1.3' },
    { contentType: 'application/pdf', name: 'report\u202e.pdf', partName: '1.4', headers: { 'x-mozilla-external-attachment-url': ['unused'] } }
  ));
  const result = await loadMessage(10);
  assert.equal(result.text, '');
  assert.deepEqual(result.attachments.map(({ name, partName }) => [name, partName]), [
    ['Вложение', '1.1'], ['Письмо.eml', '1.2'], ['old.txt', null], ['report.pdf', null]
  ]);
});

test('encrypted, headers-only, unavailable and over-limit mail are not mistaken for having no files', async () => {
  for (const [full, header, expected] of [
    [{ decryptionStatus: 'skipped' }, {}, 2],
    [undefined, { headersOnly: true }, 1],
    [undefined, { size: 33 * 1024 * 1024 }, 1]
  ]) {
    const calls = fixture(full, header);
    const result = await loadMessage(11);
    assert.ok(result.reason);
    assert.ok(result.attachmentsUnavailable);
    assert.equal(result.text, '');
    assert.equal(calls.length, expected);
  }
  fixture(undefined);
  messenger.messages.getFull = async () => { throw Error('offline'); };
  assert.equal((await loadMessage(11)).attachmentsUnavailable, true);
});
