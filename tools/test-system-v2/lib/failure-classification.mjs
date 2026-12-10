export function classifyFailure({
  exitCode = 1,
  signal = null,
  timedOut = false,
  output = '',
  spawnError = null,
} = {}) {
  if (timedOut) return 'timeout';
  // Windows reports native exceptions as exit statuses rather than POSIX signals.
  if (
    signal ||
    [0xc0000005, 0xc000001d, 0xc000013a, 0xc0000409, 0x40000015].includes(exitCode >>> 0)
  )
    return 'process-crash';
  if (spawnError) return 'infrastructure';
  // Test names and fixtures are descriptive text, not evidence of process failure.
  if (exitCode === 0) return 'success';
  const text = String(output);
  if (/SIG(?:SEGV|ABRT|BUS)|segmentation fault|native crash/i.test(text)) return 'process-crash';
  if (
    /startup|spawn|ENOENT|ECONNREFUSED|failed to connect|docker daemon|cannot find module/i.test(
      text,
    )
  )
    return 'infrastructure';
  if (/flaky|unstable|flake/i.test(text)) return 'flaky';
  return 'assertion';
}
