import { crawlerFailure } from '../console/server/crawlerResult';

describe('Console crawlerFailure', () => {
  test('returns null when every invocation succeeded', () => {
    expect(crawlerFailure([{ notifierName: 'a', statusCode: 200, payload: 'null' }])).toBeNull();
    expect(crawlerFailure([])).toBeNull();
  });

  test('reports FunctionError with the error from the payload, even with StatusCode 200', () => {
    const payload = JSON.stringify({ errorType: 'RuntimeError', errorMessage: '1 feed(s) could not be read' });
    expect(crawlerFailure([
      { notifierName: 'ok', statusCode: 200, payload: 'null' },
      { notifierName: 'news', statusCode: 200, functionError: 'Unhandled', payload },
    ])).toBe('Crawler failed: news: RuntimeError: 1 feed(s) could not be read');
  });

  test('falls back to FunctionError or the status when the payload has no error', () => {
    expect(crawlerFailure([{ notifierName: 'a', statusCode: 200, functionError: 'Unhandled', payload: 'not json' }]))
      .toBe('Crawler failed: a: Unhandled');
    expect(crawlerFailure([{ notifierName: 'a', statusCode: 500, payload: '' }])).toBe('Crawler failed: a: status 500');
  });

  test('shortens a long error message', () => {
    const payload = JSON.stringify({ errorType: 'E', errorMessage: 'x'.repeat(1000) });
    const msg = crawlerFailure([{ notifierName: 'a', statusCode: 200, functionError: 'Unhandled', payload }])!;
    expect(msg.length).toBeLessThan(330);
    expect(msg.endsWith('...')).toBe(true);
  });
});
