'use strict';

/**
 * Two Elasticsearch questions for the last 24 hours:
 *  - which pods shipped logs (terms on kubernetes.pod.name)
 *  - which APM services reported transactions, and in which environments
 * Both are single aggregations, so the cost does not grow with the catalog.
 */

const { getJson } = require('../lib/http');

async function collect(components, ctx, kubernetes) {
  const { esUrl, esApiKey, esInsecure, esLogsIndex = 'logs-*', esApmIndex = 'traces-apm*' } = ctx;
  if (!esUrl || !esApiKey) return { status: 'skipped', message: 'ES_URL or ES_API_KEY not set', byName: {} };
  const opts = { headers: { authorization: `ApiKey ${esApiKey}` }, insecure: esInsecure, timeoutMs: 180000 };
  const base = esUrl.replace(/\/$/, '');

  const [podsWithLogs, apmServices] = await Promise.all([
    termsLast24h(`${base}/${esLogsIndex}/_search`, 'kubernetes.pod.name', 50000, opts).then(b => new Set(b.map(x => x.key))),
    apmEnvironments(`${base}/${esApmIndex}/_search`, opts)
  ]);

  const byName = {};
  for (const component of components) {
    const k8s = (kubernetes.byName || {})[component.name] || {};
    const podNames = (k8s.pods || []).map(p => p.split('/')[1]);
    const candidates = apmServiceCandidates(component, k8s);
    const service = candidates.find(name => apmServices.has(name)) || null;
    byName[component.name] = {
      logs: podNames.length ? { pods: podNames.length, withLogs: podNames.filter(n => podsWithLogs.has(n)).length } : null,
      apm: { candidates, service, environments: service ? apmServices.get(service) : [] }
    };
  }
  return { status: 'ok', message: `${podsWithLogs.size} pods with logs, ${apmServices.size} APM services`, byName };
}

async function termsLast24h(url, field, size, opts) {
  const body = {
    size: 0,
    track_total_hits: false,
    query: { range: { '@timestamp': { gte: 'now-24h' } } },
    aggs: { t: { terms: { field, size } } }
  };
  const res = await getJson(url, { ...opts, method: 'POST', body });
  return (res.aggregations && res.aggregations.t.buckets) || [];
}

async function apmEnvironments(url, opts) {
  const body = {
    size: 0,
    track_total_hits: false,
    query: { range: { '@timestamp': { gte: 'now-24h' } } },
    aggs: { s: { terms: { field: 'service.name', size: 2000 }, aggs: { e: { terms: { field: 'service.environment', size: 20, missing: 'unset' } } } } }
  };
  const res = await getJson(url, { ...opts, method: 'POST', body });
  const map = new Map();
  for (const bucket of (res.aggregations && res.aggregations.s.buckets) || []) {
    map.set(bucket.key, bucket.e.buckets.map(e => e.key));
  }
  return map;
}

/** Names an APM service for this component could be reporting under. */
function apmServiceCandidates(component, k8s = {}) {
  const a = component.annotations || {};
  const names = [];
  if (a['elastic.co/service-name']) names.push(a['elastic.co/service-name']);
  for (const [key, value] of Object.entries(a)) {
    if (!/apm/.test(key)) continue;
    const match = /\/app\/apm\/services\/([^/?#]+)/.exec(String(value));
    if (match) names.push(decodeURIComponent(match[1]));
  }
  names.push(component.name);
  const selectorValue = /=([\w.-]+)$/.exec(k8s.selector || '');
  if (selectorValue) names.push(selectorValue[1]);
  return [...new Set(names)];
}

module.exports = { collect, apmServiceCandidates };
