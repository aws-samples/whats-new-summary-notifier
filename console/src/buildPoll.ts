// Polls one CodeBuild build for its status and CloudWatch Logs events.
// Kept free of React and SDK imports so the root Jest suite can test it.

export type LogsPage = { events?: { message?: string }[]; nextToken?: string | null };

export interface BuildPollApi {
  status(): Promise<{ status?: string }>;
  logs(nextToken: string | null): Promise<LogsPage>;
}

export interface BuildPollHandlers {
  // New log lines and the token to read from next. Called only while this poll is running.
  onLogs(lines: string[], nextToken: string | null): void;
  // Called once, after the build has ended and the last log lines have been read.
  onDone(status: string): void;
}

export interface BuildPollOptions {
  intervalMs?: number;
  // After the build ends, keep reading logs for at least this many polls, and stop after
  // this many at most: CloudWatch Logs can deliver the last lines a few seconds later.
  minDrainPolls?: number;
  maxDrainPolls?: number;
}

// Start polling. Each poll waits for the previous one to finish, so two polls never read
// the same log token. The returned function stops the poll; a response that arrives after
// that is dropped, so a poll for an earlier build cannot change the state of a later one.
export function pollBuild(api: BuildPollApi, nextToken: string | null, handlers: BuildPollHandlers, options: BuildPollOptions = {}): () => void {
  const { intervalMs = 3000, minDrainPolls = 2, maxDrainPolls = 10 } = options;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let token = nextToken;
  let finalStatus: string | null = null;
  let drainPolls = 0;

  const tick = async () => {
    if (stopped) return;
    try {
      // Read the status before the logs, so the logs read after an end status include
      // everything the build wrote up to that point.
      if (finalStatus === null) {
        const { status } = await api.status();
        if (stopped) return;
        if (status && status !== 'IN_PROGRESS') finalStatus = status;
      }
      const page = await api.logs(token);
      if (stopped) return;
      const lines = (page.events ?? []).map((e) => e.message ?? '');
      const next = page.nextToken ?? token;
      const caughtUp = lines.length === 0 && next === token;
      token = next;
      if (!caughtUp) handlers.onLogs(lines, token);
      if (finalStatus !== null) {
        drainPolls += 1;
        if ((caughtUp && drainPolls >= minDrainPolls) || drainPolls >= maxDrainPolls) {
          stopped = true;
          handlers.onDone(finalStatus);
          return;
        }
      }
    } catch {
      /* retry on the next poll */
    }
    if (!stopped) timer = setTimeout(tick, intervalMs);
  };

  timer = setTimeout(tick, intervalMs);
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
