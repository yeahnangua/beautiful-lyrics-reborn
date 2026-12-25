import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Maid } from '../../Universal/Modules/Maid.ts';

test('Maid disconnects intersection observers on replacement, cleanup and destruction', () => {
  const previous = globalThis.IntersectionObserver;
  class Observer { calls = 0; disconnect() { this.calls++; } }
  globalThis.IntersectionObserver = Observer;
  try {
    const maid = new Maid(), first = new Observer(), next = new Observer();
    maid.Give(first, 'visibility'); maid.Give(next, 'visibility');
    assert.equal(first.calls, 1); assert.equal(next.calls, 0);
    maid.CleanUp(); maid.CleanUp(); maid.Destroy();
    assert.equal(next.calls, 1);
    const late = new Observer(); maid.Give(late);
    assert.equal(late.calls, 1);
  } finally {
    if (previous === undefined) delete globalThis.IntersectionObserver;
    else globalThis.IntersectionObserver = previous;
  }
});
