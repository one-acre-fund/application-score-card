'use strict';

/**
 * Prometheus scrape targets and alert rules from Prometheus and Grafana.
 *
 * A pod counts as monitored when Prometheus has an `up == 1` series for it.
 * An alert rule counts for a component when its title, expression or labels
 * mention the component name or its label-selector value as a whole word.
 */

const { getJson } = require('../lib/http');

async function collect(components, ctx, kubernetes) {
  const { prometheusUrl, grafanaUrl, grafanaToken } = ctx;
  const sources = {};
  let scraped = null;
  const rules = [];

  if (prometheusUrl) {
    try {
      const base = prometheusUrl.replace(/\/$/, '');
      const up = await getJson(`${base}/api/v1/query?query=${encodeURIComponent('group by (namespace, pod) (up == 1)')}`);
      scraped = new Set(up.data.result.filter(r => r.metric.pod).map(r => `${r.metric.namespace}/${r.metric.pod}`));
      const promRules = await getJson(`${base}/api/v1/rules?type=alert`);
      for (const group of promRules.data.groups || []) {
        for (const rule of group.rules || []) {
          rules.push({ source: 'prometheus', title: rule.name, text: `${rule.name} ${rule.query} ${JSON.stringify(rule.labels || {})}` });
        }
      }
      sources.prometheus = 'ok';
    } catch (error) {
      sources.prometheus = `error: ${error.message}`;
    }
  } else {
    sources.prometheus = 'skipped';
  }

  if (grafanaUrl && grafanaToken) {
    try {
      const list = await getJson(`${grafanaUrl.replace(/\/$/, '')}/api/v1/provisioning/alert-rules`, {
        headers: { authorization: `Bearer ${grafanaToken}` }
      });
      for (const rule of list || []) {
        const exprs = (rule.data || []).map(d => (d.model && (d.model.expr || d.model.query)) || '').join(' ');
        rules.push({ source: 'grafana', title: rule.title, text: `${rule.title} ${exprs} ${JSON.stringify(rule.labels || {})}` });
      }
      sources.grafana = 'ok';
    } catch (error) {
      sources.grafana = `error: ${error.message}`;
    }
  } else {
    sources.grafana = 'skipped';
  }

  const alertsKnown = sources.prometheus === 'ok' || sources.grafana === 'ok';
  const byName = {};
  for (const component of components) {
    const k8s = (kubernetes.byName || {})[component.name] || {};
    const pods = k8s.pods || [];
    const terms = matchTerms(component, k8s);
    const matched = alertsKnown ? rules.filter(rule => terms.some(term => mentions(rule.text, term))) : null;
    byName[component.name] = {
      scrape: scraped && pods.length ? { pods: pods.length, scraped: pods.filter(p => scraped.has(p)).length } : null,
      alerts: matched ? { count: matched.length, titles: matched.slice(0, 5).map(r => `${r.source}: ${r.title}`) } : null
    };
  }

  const ok = Object.values(sources).some(s => s === 'ok');
  return {
    status: ok ? 'ok' : (Object.values(sources).every(s => s === 'skipped') ? 'skipped' : 'error'),
    message: Object.entries(sources).map(([k, v]) => `${k} ${v}`).join(', '),
    sources,
    byName
  };
}

function matchTerms(component, k8s = {}) {
  const terms = [component.name];
  const selectorValue = /=([\w.-]+)$/.exec(k8s.selector || '');
  if (selectorValue) terms.push(selectorValue[1]);
  return [...new Set(terms)].filter(term => term.length >= 4);
}

function mentions(text, term) {
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^a-z0-9])${escaped}($|[^a-z0-9])`, 'i').test(text);
}

module.exports = { collect, mentions, matchTerms };
