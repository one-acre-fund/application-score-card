'use strict';

/** Reads quality measures for each component's SonarCloud project. */

const { getJson, isMarker, mapLimit } = require('../lib/http');

const METRICS = [
  'reliability_rating',
  'security_rating',
  'sqale_rating',
  'security_review_rating',
  'coverage',
  'duplicated_lines_density',
  'bugs',
  'vulnerabilities',
  'code_smells',
  'security_hotspots',
  'ncloc'
];

async function collect(components, { sonarUrl = 'https://sonarcloud.io', sonarToken }) {
  if (!sonarToken) return { status: 'skipped', message: 'SONAR_TOKEN not set', byName: {} };
  const headers = { authorization: `Bearer ${sonarToken}` };
  const byName = {};
  let failures = 0;

  await mapLimit(components, 4, async component => {
    const key = component.annotations['sonarqube.org/project-key'];
    if (!key) {
      byName[component.name] = { key: null };
      return;
    }
    try {
      const url = `${sonarUrl}/api/measures/component?component=${encodeURIComponent(key)}&metricKeys=${METRICS.join(',')}`;
      const res = await getJson(url, { headers, allow: [404, 403] });
      if (isMarker(res, 404) || isMarker(res, 403)) {
        byName[component.name] = { key, found: false };
        return;
      }
      const measures = {};
      for (const measure of res.component.measures || []) {
        measures[measure.metric] = Number(measure.value);
      }
      byName[component.name] = { key, found: true, measures };
    } catch (error) {
      failures++;
      byName[component.name] = { key, error: error.message };
    }
  });

  return {
    status: failures && failures === Object.values(byName).filter(s => s.key).length ? 'error' : 'ok',
    message: failures ? `${failures} project lookups failed` : null,
    byName
  };
}

module.exports = { collect, METRICS };
