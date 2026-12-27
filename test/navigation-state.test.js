'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { NavigationState } = require('../src/main/ai/navigation-state');
const { AI_PROVIDERS } = require('../src/main/ai/providers');

const home = 'https://gemini.google.com/app';
const thread = home + '/abc123';

test('late and cancelled loads cannot settle a new navigation', async () => {
  const context = { paperId: 'A', epoch: 1 };
  const nav = new NavigationState(
    AI_PROVIDERS,
    () => context,
    () => null
  );
  const old = nav.begin('gemini', thread, { kind: 'bound' });
  const ready = nav.get('gemini').readyPromise;
  context.paperId = 'B';
  context.epoch++;
  const current = nav.begin('gemini', home, { kind: 'blank' });
  await ready;
  nav.complete('gemini', old, thread);
  assert.equal(nav.get('gemini').activeLoad, current);
  assert.equal(nav.get('gemini').isTransitioning, true);
  nav.cancel('gemini');
  nav.complete('gemini', current, home);
  assert.equal(nav.get('gemini').confirmedPaperId, null);
});

test('a bound redirect stays invalid until its exact thread loads', () => {
  const nav = new NavigationState(
    AI_PROVIDERS,
    () => ({ paperId: 'P', epoch: 4 }),
    () => thread
  );
  const state = nav.get('gemini');
  nav.complete('gemini', nav.begin('gemini', thread, { kind: 'bound' }), home);
  assert.equal(state.boundSessionReason, 'redirected-home');
  assert.equal(state.confirmedPaperId, null);
  nav.complete('gemini', null, thread + '?hl=zh');
  assert.equal(state.boundSessionInvalid, false);
  assert.equal(state.confirmedPaperId, 'P');
  assert.equal(state.confirmedContextEpoch, 4);
});

test('a trailing stop event after cancel cannot confirm a stale page until a new load starts', () => {
  const context = { paperId: 'A', epoch: 1 };
  const nav = new NavigationState(
    AI_PROVIDERS,
    () => context,
    () => null
  );
  nav.begin('gemini', thread, { kind: 'manual' });
  context.paperId = 'B';
  context.epoch = 2;
  nav.cancel('gemini');
  nav.complete('gemini', null, home);
  assert.equal(nav.get('gemini').confirmedPaperId, null);

  nav.noteExternalLoadStart('gemini');
  nav.complete('gemini', null, home);
  assert.equal(nav.get('gemini').confirmedPaperId, 'B');
  assert.equal(nav.get('gemini').confirmedContextEpoch, 2);
});
