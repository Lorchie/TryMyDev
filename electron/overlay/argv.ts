/**
 * TryMyDev's own arguments on a tested application's command line: `-r <inject.js>` and `--user-data-dir`.
 * Electron's default app has read them before the preload runs; an application parsing its arguments
 * strictly would refuse them (wav2bar: "Unknown arguments: user-data-dir, …inject.js").
 */
export function splitOwnArguments(argv: string[], inject: string): { argv: string[]; own: string[] } {
  const own: string[] = []
  const rest: string[] = []
  const same = (path: string | undefined): boolean =>
    path !== undefined && (process.platform === 'win32' ? path.toLowerCase() === inject.toLowerCase() : path === inject)
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if ((arg === '-r' || arg === '--require') && same(argv[i + 1])) {
      own.push(arg, argv[++i])
    } else if (arg.startsWith('--user-data-dir=') && own.every((a) => !a.startsWith('--user-data-dir='))) {
      own.push(arg)
    } else {
      rest.push(arg)
    }
  }
  return { argv: rest, own }
}
