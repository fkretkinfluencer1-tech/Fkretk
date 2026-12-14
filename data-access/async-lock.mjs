export function createAsyncLock() {
  let queue = Promise.resolve();

  return async function acquireLock() {
    let release;
    const pending = new Promise((resolve) => { release = resolve; });
    const previous = queue;
    queue = pending;
    await previous;
    return release;
  };
}

export async function withAsyncLock(acquireLock, task) {
  const release = await acquireLock();
  try {
    return await task();
  } finally {
    release();
  }
}
