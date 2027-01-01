/**
 * Output contract of the installer. An AI reads these lines, so every stop has
 * a stable code that llms-install.md explains, and nothing secret is printed.
 */
export const EXIT = {
  done: 0,
  error: 1,
  needsAnswer: 2,
  needsAction: 3,
  rolledBack: 5,
} as const;

export class SetupStop extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly next: string,
    readonly exitCode: number = EXIT.error,
  ) {
    super(message);
  }
}

export class Reporter {
  constructor(readonly dryRun: boolean) {}

  title(text: string): void {
    console.log(`\n${text}`);
  }

  ok(text: string): void {
    console.log(`[ok] ${text}`);
  }

  note(text: string): void {
    console.log(`[note] ${text}`);
  }

  /** Runs one change, or only announces it with --dry-run. */
  async change<T>(text: string, run: () => T | Promise<T>): Promise<T | undefined> {
    if (this.dryRun) {
      console.log(`[would] ${text}`);
      return undefined;
    }
    const result = await run();
    console.log(`[done] ${text}`);
    return result;
  }

  result(code: string, next?: string): void {
    console.log(`\nRESULT: ${code}`);
    if (next) console.log(`NEXT: ${next}`);
  }
}
