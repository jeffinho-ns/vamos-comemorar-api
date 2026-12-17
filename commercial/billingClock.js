'use strict';

let current = () => new Date();

function now() {
  return current();
}

function setClock(fn) {
  current = typeof fn === 'function' ? fn : () => new Date(fn);
}

function resetClock() {
  current = () => new Date();
}

module.exports = { now, setClock, resetClock };
