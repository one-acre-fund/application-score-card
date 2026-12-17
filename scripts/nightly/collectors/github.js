'use strict';

/**
 * Repository facts from the GitHub API: README size, Dependabot config and
 * alerts, and code scanning alerts. Several components can share a repo, so
 * results are cached per repo.
 *
 * The token needs read access to repository contents, Dependabot alerts and
 * code scanning alerts across the org (a fine-grained token or GitHub App
 * with those three read permissions).
 */

const { getJson, isMarker, mapLimit, request } = require('../lib/http');

const API = 'https://api.github.com';

async function collect(components, { githubToken }) {
  if (!githubToken) return { status: 'skipped', message: 'GITHUB_TOKEN not set', byName: {} };
  const headers = {
    authorization: `Bearer ${githubToken}`,
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28'
  };

  const repos = [...new Set(components.map(c => c.repo).filter(Boolean))];
  const byRepo = {};
  let failures = 0;

  await mapLimit(repos, 4, async repo => {
    try {
      byRepo[repo] = await repoFacts(repo, headers);
    } catch (error) {
      failures++;
      byRepo[repo] = { repo, error: error.message };
    }
  });

  const byName = {};
  for (const component of components) {
    byName[component.name] = component.repo ? byRepo[component.repo] : { repo: null };
  }
  return {
    status: failures && failures === repos.length ? 'error' : 'ok',
    message: failures ? `${failures} of ${repos.length} repos failed` : `${repos.length} repos`,
    byName
  };
}

async function repoFacts(repo, headers) {
  const info = await getJson(`${API}/repos/${repo}`, { headers, allow: [404, 403] });
  if (isMarker(info, 404) || isMarker(info, 403)) return { repo, found: false };

  const [readme, dependabotConfig, dependabotAlerts, codeScanning] = await Promise.all([
    getJson(`${API}/repos/${repo}/readme`, { headers, allow: [404] }),
    dependabotConfigPresent(repo, headers),
    openAlerts(`${API}/repos/${repo}/dependabot/alerts?state=open&per_page=100`, headers, alert => alert.security_advisory && alert.security_advisory.severity),
    openAlerts(`${API}/repos/${repo}/code-scanning/alerts?state=open&per_page=100`, headers, alert => alert.rule && (alert.rule.security_severity_level || alert.rule.severity))
  ]);

  return {
    repo,
    found: true,
    archived: Boolean(info.archived),
    readmeBytes: isMarker(readme, 404) ? 0 : readme.size,
    dependabotConfig,
    dependabotAlerts,
    codeScanning
  };
}

async function dependabotConfigPresent(repo, headers) {
  for (const file of ['.github/dependabot.yml', '.github/dependabot.yaml']) {
    const res = await getJson(`${API}/repos/${repo}/contents/${file}`, { headers, allow: [404] });
    if (!isMarker(res, 404)) return true;
  }
  return false;
}

/**
 * Counts open alerts by severity. Returns { enabled: false } when the feature
 * is off for the repo (GitHub answers 403/404 with an explanation), and
 * { enabled: null } when the token is not allowed to look.
 */
async function openAlerts(firstUrl, headers, severityOf) {
  const counts = { critical: 0, high: 0, medium: 0, low: 0 };
  let url = firstUrl;
  let pages = 0;
  while (url && pages < 10) {
    const res = await request(url, { headers });
    if (res.status === 404 || res.status === 403) {
      const message = String(res.text);
      if (/disabled|not enabled|no analysis|must be enabled/i.test(message)) return { enabled: false };
      if (res.status === 403) return { enabled: null, error: 'token cannot read alerts' };
      return { enabled: false };
    }
    if (res.status < 200 || res.status >= 300) throw new Error(`HTTP ${res.status} from ${url}`);
    for (const alert of JSON.parse(res.text)) {
      const severity = String(severityOf(alert) || 'low').toLowerCase();
      const bucket = severity === 'error' ? 'high' : severity === 'warning' ? 'medium' : severity === 'note' ? 'low' : severity;
      if (bucket in counts) counts[bucket]++;
    }
    url = nextLink(res.headers.link);
    pages++;
  }
  return { enabled: true, open: counts };
}

function nextLink(header) {
  const match = /<([^>]+)>;\s*rel="next"/.exec(header || '');
  return match ? match[1] : null;
}

module.exports = { collect, nextLink };
