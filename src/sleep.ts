export function abortableSleep(
  ms: number,
  signal: AbortSignal,
): { readonly promise: Promise<void>; readonly wake: () => void } {
  let wake = () => {};
  const promise = signal.aborted
    ? Promise.resolve()
    : new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", finish);
          resolve();
        };
        const timer = setTimeout(finish, ms);
        signal.addEventListener("abort", finish, { once: true });
        wake = finish;
      });
  return { promise, wake };
}
