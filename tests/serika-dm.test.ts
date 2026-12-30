// DMs from Serika that another service asks for: what counts as one, and never twice.
import { expect, test } from 'bun:test';
import { readSerikaDm, serikaDmId } from '@/lib/services/serikaDm';

const ACCOUNT = '507f1f77bcf86cd799439011';
const TO = '507f1f77-bcf8-6cd7-9943-901100000000';

test('a person, a key and a text', () => {
  expect(readSerikaDm({ accountsUserId: ACCOUNT, key: 'toka-welcome', text: '  Hey  ' })).toEqual({ to: TO, key: 'toka-welcome', text: 'Hey' });
});

test('anything else is refused', () => {
  const good = { accountsUserId: ACCOUNT, key: 'toka-welcome', text: 'Hey' };
  for (const bad of [null, 'x', { ...good, accountsUserId: 'me' }, { ...good, accountsUserId: TO }, { ...good, key: 'A b' }, { ...good, key: undefined }, { ...good, text: '   ' }, { ...good, text: 'x'.repeat(2001) }]) {
    expect(readSerikaDm(bad)).toBeNull();
  }
});

test('one id per person and key, whatever the capitals', () => {
  const id = serikaDmId('toka-welcome', TO);
  expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  expect(serikaDmId('toka-welcome', TO.toUpperCase())).toBe(id);
  expect(serikaDmId('toka-other', TO)).not.toBe(id);
  expect(serikaDmId('toka-welcome', TO.replace('5', '6'))).not.toBe(id);
});
