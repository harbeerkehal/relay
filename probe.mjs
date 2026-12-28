import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { BlockList } from 'node:net';

const excluded = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) excluded.addSubnet(network, prefix, 'ipv4');

export function endpoint(value) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash ||
      url.port || !url.hostname.includes('.') || url.hostname.endsWith('.localhost')) {
    throw new Error('Enter a public HTTP or HTTPS URL with its default port and no credentials or fragment.');
  }
  return url;
}

const responseLimit = 16 * 1024;

async function captureResponse(response) {
  const status = response.statusCode;
  const contentType = response.headers['content-type'] ?? null;
  const encoding = response.headers['content-encoding'];
  const chunks = [];
  let size = 0;
  let note = null;

  if (encoding && encoding.toLowerCase() !== 'identity') {
    response.destroy();
    return { status, contentType, body: null, note: 'Encoded response body was not captured.' };
  }
  const mediaType = contentType?.split(';')[0].trim().toLowerCase();
  if (mediaType && !/^(text\/|application\/(json|xml|x-www-form-urlencoded)$)|[+]((json)|(xml))$/.test(mediaType)) {
    response.destroy();
    return { status, contentType, body: null, note: 'Only text response bodies are captured.' };
  }
  try {
    for await (const chunk of response) {
      const remaining = responseLimit - size;
      chunks.push(chunk.subarray(0, remaining));
      size += Math.min(chunk.length, remaining);
      if (chunk.length > remaining) {
        note = 'Showing the first 16 KiB of the response.';
        break;
      }
    }
  } catch {
    note = 'The response ended before Relay could finish reading the body.';
  }
  return { status, contentType, body: Buffer.concat(chunks, size).toString('utf8'), note };
}

export async function requestPublic(url, { method = 'GET', body, headers, capture = false } = {}) {
  const signal = AbortSignal.timeout(6000);
  try {
    const records = await Promise.race([
      lookup(url.hostname, { family: 4, all: true }),
      new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })),
    ]);
    signal.throwIfAborted();
    if (!records.length || records.some(({ address }) => excluded.check(address, 'ipv4'))) {
      throw new Error('Target must resolve to a public IPv4 address.');
    }

    const client = url.protocol === 'https:' ? https : http;
    return await new Promise((resolve, reject) => {
      let responseStarted = false;
      const request = client.request(url, {
        method,
        headers,
        agent: false,
        family: 4,
        signal,
        lookup: (_hostname, options, done) => {
          const { address, family } = records[0];
          if (options.all) done(null, [{ address, family }]);
          else done(null, address, family);
        },
      }, (response) => {
        responseStarted = true;
        if (capture) captureResponse(response).then(resolve, reject);
        else {
          resolve(response.statusCode);
          response.destroy();
        }
      });
      request.on('error', (error) => {
        if (!responseStarted) reject(error);
      });
      request.end(body);
    });
  } catch (error) {
    if (signal.aborted) throw new Error('Request timed out');
    throw error;
  }
}

export async function probe(monitor) {
  const started = performance.now();
  try {
    const code = await requestPublic(endpoint(monitor.url));
    const ok = code === monitor.expected;
    return { ok, code, ms: Math.round(performance.now() - started), error: ok ? null : `Expected HTTP ${monitor.expected}, got ${code}` };
  } catch (error) {
    return {
      ok: false, code: null, ms: Math.round(performance.now() - started),
      error: error.message,
    };
  }
}
