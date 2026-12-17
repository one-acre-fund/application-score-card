'use strict';

/**
 * Whether each sentry.io/project-slug exists, has ever received an event, and
 * has alert rules. Optional: skipped without a token.
 */

const { getJson, isMarker, mapLimit } = require('../lib/http');

async function collect(components, { sentryUrl = 'https://sentry.io', sentryOrg = 'one-acre-fund', sentryToken }) {
  if (!sentryToken) return { status: 'skipped', message: 'SENTRY_TOKEN not set', byName: {} };
  const headers = { authorization: `Bearer ${sentryToken}` };
  const base = `${sentryUrl.replace(/\/$/, '')}/api/0/projects/${sentryOrg}`;
  const byName = {};

  await mapLimit(components, 4, async component => {
    const slug = component.annotations['sentry.io/project-slug'];
    if (!slug) {
      byName[component.name] = { slug: null };
      return;
    }
    try {
      const project = await getJson(`${base}/${encodeURIComponent(slug)}/`, { headers, allow: [404, 403] });
      if (isMarker(project, 404) || isMarker(project, 403)) {
        byName[component.name] = { slug, found: false };
        return;
      }
      const rules = await getJson(`${base}/${encodeURIComponent(slug)}/rules/`, { headers, allow: [403, 404] });
      byName[component.name] = {
        slug,
        found: true,
        firstEvent: project.firstEvent || null,
        alertRules: Array.isArray(rules) ? rules.length : null
      };
    } catch (error) {
      byName[component.name] = { slug, error: error.message };
    }
  });

  return { status: 'ok', message: null, byName };
}

module.exports = { collect };
