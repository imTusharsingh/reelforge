export async function withStoredRenderDeadline<T>(
  work: () => Promise<T>,
  terminate: () => void,
): Promise<T> {
  const deadline = setTimeout(terminate, 30 * 60_000);
  try {
    return await work();
  } finally {
    clearTimeout(deadline);
  }
}
