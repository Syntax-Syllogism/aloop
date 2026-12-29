import test from 'node:test';
import assert from 'node:assert/strict';
import { signalTarget } from '../src/run-control.mjs';

function forcePlatform(platform) {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...descriptor, value: platform });
  return () => Object.defineProperty(process, 'platform', descriptor);
}

test('signalTarget returns false without signaling when the target process is not alive', (t) => {
  const restorePlatform = forcePlatform('linux');
  const kill = t.mock.method(process, 'kill', () => {
    throw Object.assign(new Error('ESRCH: no such process'), { code: 'ESRCH' });
  });
  try {
    assert.equal(signalTarget({ pid: 0 }, 'SIGTERM'), false);
    assert.equal(kill.mock.callCount(), 0);
  } finally {
    restorePlatform();
  }
});

test('signalTarget signals a live target process and reports success', (t) => {
  const restorePlatform = forcePlatform('linux');
  const pid = 987654;
  const kill = t.mock.method(process, 'kill', () => true);
  try {
    assert.equal(signalTarget({ pid, processGroupId: undefined }, 'SIGTERM'), true);
    assert.deepEqual(
      kill.mock.calls.map(({ arguments: args }) => args),
      [
        [pid, 0],
        [pid, 'SIGTERM'],
      ],
    );
  } finally {
    restorePlatform();
  }
});

test('signalTarget treats an already-exited process as not signaled', (t) => {
  const restorePlatform = forcePlatform('linux');
  const pid = 987654;
  const kill = t.mock.method(process, 'kill', (_pid, signal) => {
    if (signal === 0) return true;
    throw Object.assign(new Error('ESRCH: no such process'), { code: 'ESRCH' });
  });
  try {
    assert.equal(signalTarget({ pid }, 'SIGKILL'), false);
    assert.deepEqual(
      kill.mock.calls.map(({ arguments: args }) => args),
      [
        [pid, 0],
        [pid, 'SIGKILL'],
      ],
    );
  } finally {
    restorePlatform();
  }
});

test('signalTarget rethrows unexpected signal errors', (t) => {
  const restorePlatform = forcePlatform('linux');
  const pid = 987654;
  const error = Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
  const kill = t.mock.method(process, 'kill', (_pid, signal) => {
    if (signal === 0) return true;
    throw error;
  });
  try {
    assert.throws(
      () => signalTarget({ pid }, 'SIGTERM'),
      (caught) => {
        assert.equal(caught, error);
        assert.equal(caught.code, 'EPERM');
        assert.equal(caught.message, 'EPERM: operation not permitted');
        return true;
      },
    );
    assert.deepEqual(
      kill.mock.calls.map(({ arguments: args }) => args),
      [
        [pid, 0],
        [pid, 'SIGTERM'],
      ],
    );
  } finally {
    restorePlatform();
  }
});
