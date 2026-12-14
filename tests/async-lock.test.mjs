import assert from 'node:assert/strict';
import test from 'node:test';
import { createAsyncLock, withAsyncLock } from '../data-access/async-lock.mjs';

test('scheduled backups wait for API transactions and always release the shared lock', async () => {
  const acquireLock = createAsyncLock();
  const releaseTransaction = await acquireLock();
  let backupStarted = false;
  const backup = withAsyncLock(acquireLock, async () => {
    backupStarted = true;
  });

  await Promise.resolve();
  assert.equal(backupStarted, false);
  releaseTransaction();
  await backup;
  assert.equal(backupStarted, true);

  await assert.rejects(withAsyncLock(acquireLock, async () => {
    throw new Error('synthetic backup failure');
  }), /synthetic backup failure/);
  const releaseNextTransaction = await acquireLock();
  releaseNextTransaction();
});
