'use strict';
const assert = require('assert');
require('../js/util.js');

const listeners = new Set();
let nextTimer = 1;
const timers = new Set();
global.document = {
  visibilityState: 'hidden',
  addEventListener(type, fn) { if (type === 'visibilitychange') listeners.add(fn); },
  removeEventListener(type, fn) { if (type === 'visibilitychange') listeners.delete(fn); }
};
global.setTimeout = () => { const id = nextTimer++; timers.add(id); return id; };
global.clearTimeout = id => { timers.delete(id); };
global.window = {};
require('../js/reminders.js');
const Reminders = globalThis.Reminders;

function deps() {
  return {
    occs: () => [],
    fired: () => new Set(),
    markFired: () => {},
    toast: () => {}
  };
}

Reminders.init(deps());
assert.strictEqual(listeners.size, 1, 'first init installs one visibility listener');
assert.strictEqual(timers.size, 1, 'first init owns one timer');

Reminders.init(deps());
assert.strictEqual(listeners.size, 1, 'reinit replaces rather than accumulates visibility listeners');
assert.strictEqual(timers.size, 1, 'reinit replaces rather than accumulates timers');

Reminders.stop();
assert.strictEqual(listeners.size, 0, 'stop removes the visibility listener');
assert.strictEqual(timers.size, 0, 'stop clears the active timer');

console.log('reminder lifecycle regression passed');
