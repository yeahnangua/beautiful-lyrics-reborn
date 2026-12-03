import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import test from 'node:test';
import { Abortable, CreateAbortScope, Delay } from '../../Universal/Modules/Async.ts';
import { LyricsSessionError } from '../Spices/Spicetify/Services/LyricsSession.ts';

const source = await readFile(new URL('../Spices/Spicetify/Services/Player/LyricsFetch.ts', import.meta.url), 'utf8');
const compiled = stripTypeScriptTypes(source.replace(/^import .*$/gm, '').replace(/^export /gm, ''), { mode: 'transform' });
const { RequestLyrics, LyricsFailureReason } = new Function(
  'Abortable', 'CreateAbortScope', 'Delay', 'LyricsSessionError',
  compiled + ';return {RequestLyrics, LyricsFailureReason};',
)(Abortable, CreateAbortScope, Delay, LyricsSessionError);

function request(fetcher, retry = true, signal = new AbortController().signal) {
  return RequestLyrics(fetcher, new URL('https://lyrics.test/lyrics/track'), {}, signal, retry);
}

test('confirmed and inconclusive empty responses never repeat the same request', async () => {
  for (const [header, confirmed] of [['none', true], ['unconfirmed', false], [null, false]]) {
    let calls = 0;
    const result = await request(async () => {
      calls++;
      return new Response('', { headers: header ? { 'X-Lyrics-Result': header } : {} });
    });
    assert.deepEqual(result, { Value: false, ConfirmedMiss: confirmed });
    assert.equal(calls, 1);
  }
});

test('foreground retries one transient response and classifies exhausted and permanent failures', async () => {
  let calls = 0;
  const lyric = { Type: 'Static', Lines: [{ Text: 'fixture' }] };
  assert.deepEqual(await request(async () => {
    calls++;
    return calls === 1 ? new Response(null, { status: 503, headers: { 'Retry-After': '0' } }) : Response.json(lyric);
  }), { Value: lyric });
  assert.equal(calls, 2);
  for (const [status, reason, expectedCalls] of [[429, 'rate_limited', 1], [401, 'auth', 1], [502, 'server', 2]]) {
    calls = 0;
    await assert.rejects(request(async () => {
      calls++;
      return new Response(null, { status, headers: { 'Retry-After': '0' } });
    }), error => LyricsFailureReason(error) === reason);
    assert.equal(calls, expectedCalls);
  }
});

test('a server delay larger than the request budget is never shortened', async () => {
  let calls = 0;
  await assert.rejects(request(async () => {
    calls++;
    return new Response(null, { status: 503, headers: { 'Retry-After': '120' } });
  }), error => LyricsFailureReason(error) === 'server');
  assert.equal(calls, 1);
});
