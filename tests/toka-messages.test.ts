// Message notifications through Toka: whom it is told about, and what it gets.
import { expect, test } from 'bun:test';
import { sendMessageToToka, tokaTakesMessages, withTokaPhone } from '@/lib/services/tokaMessages';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';
const message = { kind: 'message' as const, to: [B], from: { id: A, name: 'Mio', avatar: null }, channelId: C, group: null, text: 'hi' };

test('not the author, and nobody twice', () => {
  expect(withTokaPhone([A, B, B.toUpperCase(), C], A)).toEqual([B, C]);
});

test('without our own key nothing is sent', () => {
  expect(tokaTakesMessages({})).toBe(false);
  expect(tokaTakesMessages({ AUTH_INTERNAL_KEY: 'x' })).toBe(true);
});

test('whoever has no phone with Toka is left alone for five minutes', async () => {
  let sent: { url: string; init: RequestInit } | null = null;
  const answer = (async (url: string, init: RequestInit) => {
    sent = { url, init };
    return Response.json({ without: [B] });
  }) as unknown as typeof fetch;
  await sendMessageToToka(message, answer, 1_000);
  expect(sent!.url.endsWith('/api/internal/messages')).toBe(true);
  expect(sent!.init.redirect).toBe('error');
  expect(JSON.parse(String(sent!.init.body))).toEqual(message);
  expect(withTokaPhone([B, C], A, 2_000)).toEqual([C]);
  expect(withTokaPhone([B, C], A, 1_000 + 5 * 60_000 + 1)).toEqual([B, C]);
});

test('a Toka that is down breaks nothing', async () => {
  await sendMessageToToka(message, (async () => { throw new Error('down'); }) as unknown as typeof fetch);
  await sendMessageToToka(message, (async () => new Response('no', { status: 500 })) as unknown as typeof fetch);
});
