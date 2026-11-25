import { expect, it } from 'vitest';
import { Drafts } from '../src/renderer/src/drafts.js';

it('keeps what was typed for each conversation (I5)', () => {
  const d = new Drafts();
  d.set('s1', { text: 'for main' });
  d.set('s1/a', { text: 'for the agent' });
  expect([d.get('s1').text, d.get('s1/a').text, d.get('s2').text]).toEqual(['for main', 'for the agent', '']);
});

it('gives back a message that could not be sent, with the reason, wherever you are by then (I2)', () => {
  const d = new Drafts();
  let notified = 0;
  d.subscribe(() => notified++);
  d.set('s1/a', { text: '' });
  d.giveBack('s1/a', 'use jitter', 'Claude Code is showing a dialog.');
  expect(d.get('s1/a')).toEqual({ text: 'use jitter', error: 'Claude Code is showing a dialog.' });
  expect(notified).toBe(2);
});

it('keeps what was typed since, after the message that comes back', () => {
  const d = new Drafts();
  d.set('s1/a', { text: 'next thing' });
  d.giveBack('s1/a', 'use jitter', 'x');
  expect(d.get('s1/a').text).toBe('use jitter\n\nnext thing');
});

it('forgets the reason once the text is edited', () => {
  const d = new Drafts();
  d.giveBack('k', 'a', 'x');
  d.set('k', { text: 'ab' });
  expect(d.get('k')).toEqual({ text: 'ab', error: null });
});

it('starts a conversation with a suggested draft only once', () => {
  const d = new Drafts();
  d.suggest('s1', 'Continue with the tests');
  expect(d.get('s1').text).toBe('Continue with the tests');
  d.set('s1', { text: '' });
  d.suggest('s1', 'Continue with the tests');
  expect(d.get('s1').text).toBe('');
});
