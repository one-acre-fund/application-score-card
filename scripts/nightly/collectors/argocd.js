'use strict';

/**
 * Sync and health of the Argo CD applications a component points at with
 * argocd/app-name or argocd/app-selector. Optional: skipped without a token.
 */

const { getJson } = require('../lib/http');
const { parseSelector, matches } = require('./kubernetes');

async function collect(components, { argocdUrl, argocdToken, argocdInsecure }) {
  if (!argocdUrl || !argocdToken) return { status: 'skipped', message: 'ARGOCD_URL or ARGOCD_TOKEN not set', byName: {} };
  const res = await getJson(`${argocdUrl.replace(/\/$/, '')}/api/v1/applications`, {
    headers: { authorization: `Bearer ${argocdToken}` },
    insecure: argocdInsecure,
    timeoutMs: 120000
  });
  const apps = (res.items || []).map(app => ({
    name: app.metadata.name,
    labels: app.metadata.labels || {},
    sync: app.status && app.status.sync ? app.status.sync.status : 'Unknown',
    health: app.status && app.status.health ? app.status.health.status : 'Unknown'
  }));

  const byName = {};
  for (const component of components) {
    const a = component.annotations;
    let selected = null;
    if (a['argocd/app-name']) {
      const names = a['argocd/app-name'].split(',').map(n => n.trim());
      selected = apps.filter(app => names.includes(app.name));
    } else if (a['argocd/app-selector']) {
      const parsed = parseSelector(a['argocd/app-selector']);
      selected = parsed.ok ? apps.filter(app => matches(app.labels, parsed.terms)) : [];
    }
    byName[component.name] = selected === null
      ? { annotated: false }
      : { annotated: true, apps: selected.map(({ name, sync, health }) => ({ name, sync, health })) };
  }
  return { status: 'ok', message: `${apps.length} applications`, byName };
}

module.exports = { collect };
