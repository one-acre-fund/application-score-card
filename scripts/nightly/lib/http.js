'use strict';

/**
 * Small JSON-over-HTTP client with no dependencies.
 *
 * Uses node's http/https modules directly so a single call can skip TLS
 * verification (in-cluster Elasticsearch uses a self-signed CA) without
 * turning verification off for the whole process.
 */

const http = require('http');
const https = require('https');

class HttpError extends Error {
  constructor(status, url, body) {
    super(`HTTP ${status} from ${redact(url)}${body ? `: ${String(body).slice(0, 200)}` : ''}`);
    this.status = status;
    this.body = body;
  }
}

function redact(url) {
  return String(url).replace(/(token|key|apikey)=[^&]+/gi, '$1=***');
}

function request(url, { method = 'GET', headers = {}, body, insecure = false, timeoutMs = 30000 } = {}) {
  const target = new URL(url);
  const client = target.protocol === 'http:' ? http : https;
  const payload = body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body));

  const options = {
    method,
    headers: {
      accept: 'application/json',
      'user-agent': 'oaf-nfr-scorecard',
      ...(payload !== undefined && { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }),
      ...headers
    },
    timeout: timeoutMs,
    ...(target.protocol === 'https:' && insecure && { rejectUnauthorized: false })
  };

  return new Promise((resolve, reject) => {
    const req = client.request(target, options, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, headers: res.headers, text });
      });
    });
    req.on('timeout', () => req.destroy(new Error(`timeout after ${timeoutMs}ms: ${redact(url)}`)));
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

/**
 * Fetch JSON. Resolves to the parsed body for 2xx, to `null` for statuses
 * listed in `allow` (e.g. 404 meaning "not there"), and throws otherwise.
 * Retries network errors and 5xx/429 a couple of times.
 */
async function getJson(url, opts = {}) {
  const { allow = [], retries = 2, ...rest } = opts;
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await request(url, rest);
      if (res.status >= 200 && res.status < 300) {
        return res.text ? JSON.parse(res.text) : null;
      }
      if (allow.includes(res.status)) {
        return { __status: res.status, __body: safeParse(res.text) };
      }
      const err = new HttpError(res.status, url, res.text);
      if (res.status < 500 && res.status !== 429) throw err;
      lastError = err;
    } catch (error) {
      if (error instanceof HttpError && error.status < 500 && error.status !== 429) throw error;
      lastError = error;
    }
    await sleep(1000 * (attempt + 1));
  }
  throw lastError;
}

function safeParse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function isMarker(value, status) {
  return value && typeof value === 'object' && value.__status === status;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** Run `fn` over `items` with at most `limit` calls in flight. */
async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

module.exports = { request, getJson, isMarker, mapLimit, HttpError, redact };
