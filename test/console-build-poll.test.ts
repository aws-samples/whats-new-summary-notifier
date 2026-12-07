import { pollBuild, type BuildPollApi } from '../console/src/buildPoll';

const deferred = <T>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
};

const handlers = () => ({ onLogs: jest.fn(), onDone: jest.fn() });

describe('Console pollBuild', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  test('waits for a slow poll before the next one, so a log token is read once', async () => {
    const slowStatus = deferred<{ status?: string }>();
    const api: BuildPollApi = {
      status: jest.fn().mockReturnValueOnce(slowStatus.promise).mockResolvedValue({ status: 'IN_PROGRESS' }),
      logs: jest.fn()
        .mockResolvedValueOnce({ events: [{ message: 'a' }], nextToken: 't1' })
        .mockResolvedValue({ events: [], nextToken: 't1' }),
    };
    const h = handlers();
    const stop = pollBuild(api, null, h, { intervalMs: 1000 });

    await jest.advanceTimersByTimeAsync(10_000);
    expect(api.status).toHaveBeenCalledTimes(1);
    expect(api.logs).not.toHaveBeenCalled();

    slowStatus.resolve({ status: 'IN_PROGRESS' });
    await jest.advanceTimersByTimeAsync(3_000);
    expect((api.logs as jest.Mock).mock.calls.map((c) => c[0])).toEqual([null, 't1', 't1', 't1']);
    expect(h.onLogs).toHaveBeenCalledTimes(1);
    expect(h.onLogs).toHaveBeenCalledWith(['a'], 't1');
    stop();
  });

  test('drops a response that arrives after the poll is stopped', async () => {
    const slowLogs = deferred<{ events?: { message?: string }[]; nextToken?: string | null }>();
    const api: BuildPollApi = {
      status: jest.fn().mockResolvedValue({ status: 'SUCCEEDED' }),
      logs: jest.fn().mockReturnValue(slowLogs.promise),
    };
    const h = handlers();
    const stop = pollBuild(api, 't0', h, { intervalMs: 1000 });

    await jest.advanceTimersByTimeAsync(1000);
    stop();
    slowLogs.resolve({ events: [{ message: 'late' }], nextToken: 't9' });
    await jest.advanceTimersByTimeAsync(10_000);

    expect(h.onLogs).not.toHaveBeenCalled();
    expect(h.onDone).not.toHaveBeenCalled();
    expect(api.logs).toHaveBeenCalledTimes(1);
  });

  test('keeps reading logs after the build ends and reports the end once', async () => {
    const api: BuildPollApi = {
      status: jest.fn().mockResolvedValue({ status: 'SUCCEEDED' }),
      logs: jest.fn()
        .mockResolvedValueOnce({ events: [{ message: 'a' }], nextToken: 't1' })
        .mockResolvedValueOnce({ events: [{ message: 'last' }], nextToken: 't2' })
        .mockResolvedValue({ events: [], nextToken: 't2' }),
    };
    const h = handlers();
    pollBuild(api, null, h, { intervalMs: 1000, minDrainPolls: 2 });

    await jest.advanceTimersByTimeAsync(10_000);

    expect(api.status).toHaveBeenCalledTimes(1);
    expect(h.onLogs.mock.calls).toEqual([[['a'], 't1'], [['last'], 't2']]);
    expect(h.onDone).toHaveBeenCalledTimes(1);
    expect(h.onDone).toHaveBeenCalledWith('SUCCEEDED');
    expect(api.logs).toHaveBeenCalledTimes(3);
  });

  test('does not stop on the first empty page after the end', async () => {
    const api: BuildPollApi = {
      status: jest.fn().mockResolvedValue({ status: 'FAILED' }),
      logs: jest.fn()
        .mockResolvedValueOnce({ events: [], nextToken: null })
        .mockResolvedValueOnce({ events: [{ message: 'late line' }], nextToken: 't1' })
        .mockResolvedValue({ events: [], nextToken: 't1' }),
    };
    const h = handlers();
    pollBuild(api, null, h, { intervalMs: 1000, minDrainPolls: 2 });

    await jest.advanceTimersByTimeAsync(10_000);

    expect(h.onLogs).toHaveBeenCalledWith(['late line'], 't1');
    expect(h.onDone).toHaveBeenCalledWith('FAILED');
  });

  test('stops reading after maxDrainPolls when logs keep coming', async () => {
    let n = 0;
    const api: BuildPollApi = {
      status: jest.fn().mockResolvedValue({ status: 'SUCCEEDED' }),
      logs: jest.fn().mockImplementation(async () => { n += 1; return { events: [{ message: `l${n}` }], nextToken: `t${n}` }; }),
    };
    const h = handlers();
    pollBuild(api, null, h, { intervalMs: 1000, maxDrainPolls: 4 });

    await jest.advanceTimersByTimeAsync(20_000);

    expect(api.logs).toHaveBeenCalledTimes(4);
    expect(h.onDone).toHaveBeenCalledTimes(1);
  });

  test('retries after a failed request without losing the token', async () => {
    const api: BuildPollApi = {
      status: jest.fn().mockRejectedValueOnce(new Error('throttled')).mockResolvedValue({ status: 'IN_PROGRESS' }),
      logs: jest.fn().mockResolvedValue({ events: [], nextToken: 't0' }),
    };
    const h = handlers();
    const stop = pollBuild(api, 't0', h, { intervalMs: 1000 });

    await jest.advanceTimersByTimeAsync(2000);

    expect(api.status).toHaveBeenCalledTimes(2);
    expect(api.logs).toHaveBeenCalledWith('t0');
    expect(h.onDone).not.toHaveBeenCalled();
    stop();
  });
});
