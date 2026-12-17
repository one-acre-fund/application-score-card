#!/usr/bin/env node
'use strict';

/**
 * Nightly signal collection for the NFR scorecard.
 *
 * Reads the Backstage catalog, asks each source about every component, and
 * writes two snapshots that build.js turns into scores:
 *   generated/catalog.json   components and the annotations scoring uses
 *   generated/signals.json   per-source status + per-component facts
 *
 * Runs from the Jenkins job `nfr-scorecard` (jenkins-jobs repo) inside
 * eks-prod, which is what lets it reach Kubernetes, Elasticsearch, Prometheus
 * and Grafana. Every setting comes from the environment; a source whose
 * settings are missing is recorded as "skipped" and its checks fall back to
 * the self-review values.
 *
 *   BACKSTAGE_URL, BACKSTAGE_TOKEN          catalog (required)
 *   PODS_FILE                               kubectl pod dump (see kubernetes.js)
 *   SONAR_TOKEN [SONAR_URL]                 SonarCloud
 *   GITHUB_TOKEN                            GitHub
 *   ES_URL, ES_API_KEY [ES_INSECURE=true]   Elasticsearch logs + APM
 *   PROMETHEUS_URL                          scrape targets + alert rules
 *   GRAFANA_URL, GRAFANA_TOKEN              Grafana alert rules
 *   ARGOCD_URL, ARGOCD_TOKEN                Argo CD sync/health
 *   SENTRY_TOKEN [SENTRY_ORG]               Sentry projects
 *
 * Usage: node scripts/nightly/collect.js [--out-dir generated] [--catalog-file file]
 */

const fs = require('fs');
const path = require('path');
const { fetchCatalog, normalizeEntity } = require('./lib/catalog');

const COLLECTORS = {
  sonarcloud: require('./collectors/sonarcloud'),
  github: require('./collectors/github'),
  argocd: require('./collectors/argocd'),
  sentry: require('./collectors/sentry'),
  elastic: require('./collectors/elastic'),
  metrics: require('./collectors/metrics')
};
const kubernetes = require('./collectors/kubernetes');

function settings(env = process.env) {
  return {
    backstageUrl: env.BACKSTAGE_URL,
    backstageToken: env.BACKSTAGE_TOKEN,
    podsFile: env.PODS_FILE,
    sonarUrl: env.SONAR_URL || 'https://sonarcloud.io',
    sonarToken: env.SONAR_TOKEN,
    githubToken: env.GITHUB_TOKEN,
    esUrl: env.ES_URL,
    esApiKey: env.ES_API_KEY,
    esInsecure: env.ES_INSECURE === 'true',
    esLogsIndex: env.ES_LOGS_INDEX || 'logs-*',
    esApmIndex: env.ES_APM_INDEX || 'traces-apm*',
    prometheusUrl: env.PROMETHEUS_URL,
    grafanaUrl: env.GRAFANA_URL,
    grafanaToken: env.GRAFANA_TOKEN,
    argocdUrl: env.ARGOCD_URL,
    argocdToken: env.ARGOCD_TOKEN,
    argocdInsecure: env.ARGOCD_INSECURE === 'true',
    sentryOrg: env.SENTRY_ORG || 'one-acre-fund',
    sentryToken: env.SENTRY_TOKEN
  };
}

async function run(ctx, { catalogFile } = {}) {
  const startedAt = new Date().toISOString();
  const components = catalogFile
    ? JSON.parse(fs.readFileSync(catalogFile, 'utf8')).map(e => (e.metadata ? normalizeEntity(e) : e))
    : await fetchCatalog({ baseUrl: ctx.backstageUrl, token: ctx.backstageToken });
  console.log(`📚 ${components.length} components in the catalog`);

  const results = {};
  results.kubernetes = guard('kubernetes', () => kubernetes.collect(components, ctx));
  const k8s = results.kubernetes;

  await Promise.all(Object.entries(COLLECTORS).map(async ([name, collector]) => {
    results[name] = await guardAsync(name, () => collector.collect(components, ctx, k8s));
  }));

  const sources = {};
  for (const [name, result] of Object.entries(results)) {
    sources[name] = { status: result.status, message: result.message || null };
    console.log(`${result.status === 'ok' ? '✅' : result.status === 'skipped' ? '⏭️ ' : '❌'} ${name}: ${result.status}${result.message ? ` (${result.message})` : ''}`);
  }

  const perComponent = {};
  for (const component of components) {
    const facts = {};
    for (const [name, result] of Object.entries(results)) {
      if (result.status !== 'ok') continue;
      const value = result.byName[component.name];
      if (value !== undefined) facts[name] = name === 'kubernetes' ? compactK8s(value) : value;
    }
    perComponent[component.name] = facts;
  }

  return {
    catalog: { fetchedAt: startedAt, components },
    signals: { collectedAt: new Date().toISOString(), startedAt, sources, components: perComponent }
  };
}

/** Pod names are only needed while collecting; keep counts in the snapshot. */
function compactK8s(value) {
  if (!value || !value.pods) return value;
  const { pods, ...rest } = value;
  return { ...rest, podCount: pods.length };
}

function guard(name, fn) {
  try {
    return fn();
  } catch (error) {
    return { status: 'error', message: error.message, byName: {} };
  }
}

async function guardAsync(name, fn) {
  try {
    return await fn();
  } catch (error) {
    return { status: 'error', message: error.message, byName: {} };
  }
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const option = flag => {
    const index = args.indexOf(flag);
    return index >= 0 ? args[index + 1] : undefined;
  };
  const outDir = option('--out-dir') || 'generated';

  run(settings(), { catalogFile: option('--catalog-file') })
    .then(({ catalog, signals }) => {
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(path.join(outDir, 'catalog.json'), JSON.stringify(catalog, null, 2) + '\n');
      fs.writeFileSync(path.join(outDir, 'signals.json'), JSON.stringify(signals, null, 2) + '\n');
      console.log(`📝 Wrote ${outDir}/catalog.json and ${outDir}/signals.json`);
    })
    .catch(error => {
      console.error(`❌ Collection failed: ${error.message}`);
      process.exit(1);
    });
}

module.exports = { run, settings, compactK8s };
