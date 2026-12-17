'use strict';

/**
 * Turns collected signals into points for each automated check.
 *
 * Checks are keyed by `code` = entry id % 10000 (101 = Application
 * Monitoring), because entity files created from older copies of the template
 * use other id prefixes (70101, 80101, ...) for the same check.
 *
 * Each rule returns { points, details } or null. null means "this run could
 * not decide" (collector skipped or failed, or nothing to look at outside
 * production), and the self-review value is used instead. A determinate
 * "missing" (no annotation, no SonarCloud project) scores 0 with the reason
 * in `details`.
 */

const AUTOMATED = new Set([1, 101, 103, 104, 105, 106, 107, 108, 109, 201, 202, 203, 204, 205, 206, 301, 305, 505, 506, 507]);

const PROD_ENV = /(^|[^a-z])(prod|production|prd)([^a-z]|$)/i;

function codeOf(id) {
  return Number(id) % 10000;
}

/**
 * @param {number} code      check code (id % 10000)
 * @param {number} weight    max points for the check
 * @param {object} component normalized catalog component
 * @param {object} s         signals for this component, one key per collector;
 *                           a collector that did not run cleanly is absent
 */
function score(code, weight, component, s) {
  if (!AUTOMATED.has(code)) return null;
  const rule = RULES[code];
  const result = rule(component, s, weight);
  if (!result) return null;
  return { points: Math.max(0, Math.min(weight, result[0])), details: result[1] };
}

const isProd = c => c.lifecycle === 'production';
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function k8sState(component, k8s) {
  if (!k8s) return { unknown: true };
  if (!k8s.annotated) return { zero: 'No backstage.io/kubernetes-label-selector or kubernetes-id annotation, so no workload can be found' };
  if (k8s.selectorError) return { zero: `Kubernetes selector "${k8s.selector}" could not be parsed (${k8s.selectorError})` };
  if (!k8s.podCount) {
    return isProd(component)
      ? { zero: `Selector "${k8s.selector}" matches no running pod on eks-prod` }
      : { unknown: true };
  }
  return { ok: true };
}

const RATING = { 4: [4, 3, 2, 1, 0], 3: [3, 2, 1, 0, 0] };
const LETTER = ['A', 'B', 'C', 'D', 'E'];

function sonarRating(metric, label) {
  return (c, s, weight) => {
    const sq = sonarState(s);
    if (sq.result !== undefined) return sq.result;
    const value = sq.measures[metric];
    if (value === undefined || Number.isNaN(value)) return [0, `No ${label} rating in SonarCloud project ${sq.key}`];
    const index = Math.min(4, Math.max(0, Math.round(value) - 1));
    return [(RATING[weight] || RATING[4])[index], `SonarCloud ${label} rating ${LETTER[index]} (${sq.key})`];
  };
}

function sonarState(s) {
  const sq = s.sonarcloud;
  if (!sq) return { result: null };
  if (!sq.key) return { result: [0, 'No sonarqube.org/project-key annotation'] };
  if (sq.error) return { result: null };
  if (!sq.found) return { result: [0, `SonarCloud project ${sq.key} not found`] };
  return { key: sq.key, measures: sq.measures || {} };
}

function tiers(value, steps) {
  for (const [threshold, points] of steps) if (value >= threshold) return points;
  return 0;
}

const RULES = {
  // README & Setup Documentation
  1: (c, s) => {
    const gh = s.github;
    if (!gh) return null;
    if (!gh.repo) return [0, 'No GitHub repository linked (github.com/project-slug)'];
    if (gh.error) return null;
    if (!gh.found) return [0, `GitHub repository ${gh.repo} not found or not readable`];
    const size = gh.readmeBytes || 0;
    const points = size >= 1500 ? 4 : size >= 500 ? 2 : size > 0 ? 1 : 0;
    return [points, size ? `README in ${gh.repo} is ${size} bytes` : `No README in ${gh.repo}`];
  },

  // Application Monitoring
  101: (c, s) => {
    const scrape = s.metrics && s.metrics.scrape;
    if (scrape && scrape.scraped > 0) return [4, `Prometheus scrapes ${scrape.scraped} of ${plural(scrape.pods, 'pod')}`];
    const apm = s.elastic && s.elastic.apm;
    if (apm && apm.service) {
      const prod = apm.environments.some(e => PROD_ENV.test(e));
      if (prod || !isProd(c)) return [4, `APM service ${apm.service} reporting (${apm.environments.join(', ')})`];
      return [2, `APM service ${apm.service} reports only from ${apm.environments.join(', ')}`];
    }
    if (s.sentry && s.sentry.firstEvent) return [2, `Only Sentry error tracking (${s.sentry.slug})`];
    if (!s.metrics || !s.elastic) return null;
    if (!isProd(c) && !(s.kubernetes && s.kubernetes.podCount)) return null;
    return [0, 'No Prometheus target, APM service or Sentry events found'];
  },

  // Alerting & Notifications
  103: (c, s) => {
    const alerts = s.metrics && s.metrics.alerts;
    if (alerts && alerts.count > 0) return [4, `${plural(alerts.count, 'alert rule')}: ${alerts.titles.join('; ')}`];
    if (s.sentry && s.sentry.alertRules > 0) return [4, `${plural(s.sentry.alertRules, 'Sentry alert rule')} on ${s.sentry.slug}`];
    if (!alerts) return null;
    return [0, 'No Prometheus, Grafana or Sentry alert rule mentions this component'];
  },

  // Health Checks & Dashboards
  104: (c, s) => {
    const k8s = s.kubernetes;
    const state = k8sState(c, k8s);
    if (state.unknown) return null;
    if (state.zero) return [0, state.zero];
    const { containers, readiness, liveness } = k8s;
    const detail = `${readiness}/${containers} containers with readiness, ${liveness}/${containers} with liveness probes`;
    if (readiness === containers && liveness === containers) return [4, detail];
    if (readiness === containers) return [3, detail];
    if (readiness + liveness > 0) return [2, detail];
    return [0, detail];
  },

  // Error Tracking (Sentry)
  105: (c, s) => {
    const slug = c.annotations['sentry.io/project-slug'];
    const apm = s.elastic && s.elastic.apm;
    if (!slug) {
      if (apm && apm.service) return [2, `No Sentry project; errors are captured by Elastic APM (${apm.service})`];
      return [0, 'No sentry.io/project-slug annotation'];
    }
    const sentry = s.sentry;
    if (!sentry || sentry.error) return null;
    if (!sentry.found) return [0, `Sentry project ${slug} not found`];
    if (!sentry.firstEvent) return [1, `Sentry project ${slug} has never received an event`];
    return [4, `Sentry project ${slug} receiving events`];
  },

  // Elastic APM Integration
  106: (c, s) => {
    const apm = s.elastic && s.elastic.apm;
    if (!apm) return null;
    if (!apm.service) return [0, `No APM service named ${apm.candidates.join(' / ')} in the last 24h`];
    const prod = apm.environments.some(e => PROD_ENV.test(e));
    if (prod || !isProd(c)) return [4, `APM service ${apm.service} (${apm.environments.join(', ')})`];
    return [2, `APM service ${apm.service} reports only from ${apm.environments.join(', ')}`];
  },

  // Log Collection
  107: (c, s) => {
    if (!s.elastic) return null;
    const state = k8sState(c, s.kubernetes);
    if (state.unknown) return null;
    if (state.zero) return [0, state.zero];
    const logs = s.elastic.logs;
    if (!logs) return null;
    const detail = `${logs.withLogs} of ${plural(logs.pods, 'pod')} shipped logs to Elasticsearch in the last 24h`;
    if (logs.withLogs === logs.pods) return [3, detail];
    if (logs.withLogs > 0) return [2, detail];
    return [0, detail];
  },

  // Monitoring Dashboard Links
  108: c => {
    const found = dashboardLinks(c).filter(l => !/apm/i.test(l));
    return found.length ? [3, `Dashboard links: ${found.slice(0, 3).join(', ')}`] : [0, 'No Grafana or Kibana dashboard annotation or link'];
  },

  // APM Dashboard Links
  109: c => {
    const found = dashboardLinks(c).filter(l => /apm/i.test(l));
    return found.length ? [3, `APM dashboard links: ${found.slice(0, 3).join(', ')}`] : [0, 'No oaf.org/apm-dashboard-* annotation or APM link'];
  },

  201: sonarRating('reliability_rating', 'reliability (bugs)'),
  202: sonarRating('security_rating', 'security (vulnerabilities)'),

  // Coverage
  203: (c, s) => {
    const sq = sonarState(s);
    if (sq.result !== undefined) return sq.result;
    const value = sq.measures.coverage;
    if (value === undefined || Number.isNaN(value)) return [0, `No coverage reported to SonarCloud (${sq.key})`];
    return [tiers(value, [[80, 4], [60, 3], [40, 2], [20, 1]]), `Coverage ${value}% (${sq.key})`];
  },

  // Duplications
  204: (c, s) => {
    const sq = sonarState(s);
    if (sq.result !== undefined) return sq.result;
    const value = sq.measures.duplicated_lines_density;
    if (value === undefined || Number.isNaN(value)) return [0, `No duplication data in SonarCloud (${sq.key})`];
    const points = value <= 3 ? 4 : value <= 5 ? 3 : value <= 10 ? 2 : value <= 20 ? 1 : 0;
    return [points, `Duplicated lines ${value}% (${sq.key})`];
  },

  205: sonarRating('sqale_rating', 'maintainability (code smells)'),
  206: sonarRating('security_review_rating', 'security review (hotspots)'),

  // Security Scanning
  301: (c, s) => {
    const gh = s.github;
    if (!gh) return null;
    if (!gh.repo) return [0, 'No GitHub repository linked'];
    if (gh.error) return null;
    if (!gh.found) return [0, `GitHub repository ${gh.repo} not found or not readable`];
    const cs = gh.codeScanning || {};
    if (cs.enabled === null || cs.enabled === undefined) return null;
    if (cs.enabled) {
      const o = cs.open;
      const detail = `Code scanning on; open alerts: ${o.critical} critical, ${o.high} high, ${o.medium} medium`;
      if (o.critical > 0) return [1, detail];
      if (o.high > 0) return [2, detail];
      if (o.medium > 0) return [3, detail];
      return [4, detail];
    }
    const sq = s.sonarcloud;
    const rating = sq && sq.measures && sq.measures.security_rating;
    if (rating !== undefined && rating <= 2) return [2, `GitHub code scanning off; SonarCloud security rating ${LETTER[Math.round(rating) - 1]}`];
    return [0, 'GitHub code scanning is not enabled'];
  },

  // Dependabot
  305: (c, s) => {
    const gh = s.github;
    if (!gh) return null;
    if (!gh.repo) return [0, 'No GitHub repository linked'];
    if (gh.error) return null;
    if (!gh.found) return [0, `GitHub repository ${gh.repo} not found or not readable`];
    const alerts = gh.dependabotAlerts || {};
    if (alerts.enabled === null || alerts.enabled === undefined) return null;
    const config = gh.dependabotConfig;
    if (alerts.enabled && config) {
      const critical = alerts.open.critical;
      return critical > 0
        ? [2, `Dependabot updates configured; ${plural(critical, 'open critical alert')}`]
        : [3, `Dependabot updates configured; no open critical alerts (${alerts.open.high} high)`];
    }
    if (config) return [2, 'Dependabot version updates configured, but Dependabot alerts are off'];
    if (alerts.enabled) return [1, 'Dependabot alerts on, but no .github/dependabot.yml for version updates'];
    return [0, 'No Dependabot configuration or alerts'];
  },

  // Kubernetes Discoverability (Backstage)
  505: (c, s) => {
    const k8s = s.kubernetes;
    if (!k8s) return null;
    if (!k8s.annotated) return [0, 'No backstage.io/kubernetes-label-selector or kubernetes-id annotation'];
    if (k8s.selectorError) return [0, `Selector "${k8s.selector}" could not be parsed (${k8s.selectorError})`];
    if (k8s.podCount) return [4, `Selector "${k8s.selector}" matches ${plural(k8s.podCount, 'running pod')} in ${k8s.namespaces.join(', ')}`];
    if (isProd(c)) return [2, `Annotation set, but "${k8s.selector}" matches no running pod on eks-prod`];
    return null;
  },

  // ArgoCD Sync Status
  506: (c, s) => {
    const a = c.annotations;
    const annotated = Boolean(a['argocd/app-name'] || a['argocd/app-selector']);
    if (!annotated) return [0, 'No argocd/app-name or argocd/app-selector annotation'];
    const argo = s.argocd;
    if (!argo) return null;
    if (!argo.apps.length) return [0, `Argo CD annotation matches no application (${a['argocd/app-name'] || a['argocd/app-selector']})`];
    const detail = argo.apps.map(app => `${app.name}: ${app.sync}/${app.health}`).join(', ');
    if (argo.apps.every(app => app.sync === 'Synced' && app.health === 'Healthy')) return [3, detail];
    if (argo.apps.every(app => app.sync === 'Synced')) return [2, detail];
    return [1, detail];
  },

  // Feedback Channels
  507: c => {
    const keys = Object.keys(c.annotations).filter(key => key.startsWith('feedback/'));
    return keys.length ? [3, `Feedback annotations: ${keys.join(', ')}`] : [0, 'No feedback/* annotation'];
  }
};

function dashboardLinks(component) {
  const found = [];
  for (const [key, value] of Object.entries(component.annotations || {})) {
    if (/^(grafana\/|oaf\.org\/.*(dashboard|apm|logs|uptime|stability))/.test(key)) found.push(`${key}${/apm/i.test(value) && !/apm/i.test(key) ? ' (apm)' : ''}`);
  }
  for (const link of component.links || []) {
    if (/grafana|kibana|elastic\.(dev\.)?oneacrefund\.org/.test(link.url || '')) {
      found.push(`${link.title || link.url}${/\/app\/apm/.test(link.url) ? ' (apm)' : ''}`);
    }
  }
  return found;
}

module.exports = { score, codeOf, AUTOMATED, RULES, dashboardLinks };
