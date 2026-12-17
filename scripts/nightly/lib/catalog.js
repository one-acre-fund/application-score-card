'use strict';

/**
 * Reads Component entities from the Backstage catalog and reduces each one to
 * the fields the scorecard needs.
 */

const { getJson } = require('./http');

const GITHUB_URL = /github\.com\/([\w.-]+)\/([\w.-]+)/;

async function fetchCatalog({ baseUrl, token }) {
  if (!baseUrl) throw new Error('BACKSTAGE_URL is not set');
  const headers = token ? { authorization: `Bearer ${token}` } : {};
  const url = `${baseUrl.replace(/\/$/, '')}/api/catalog/entities?filter=kind=component`;
  const entities = await getJson(url, { headers, timeoutMs: 60000 });
  if (!Array.isArray(entities)) throw new Error('Backstage catalog did not return a list');
  return entities.map(normalizeEntity).sort((a, b) => a.name.localeCompare(b.name));
}

function normalizeEntity(entity) {
  const metadata = entity.metadata || {};
  const spec = entity.spec || {};
  const annotations = metadata.annotations || {};
  return {
    name: metadata.name,
    namespace: metadata.namespace || 'default',
    title: metadata.title || null,
    type: spec.type || null,
    lifecycle: spec.lifecycle || null,
    owner: normalizeRef(spec.owner),
    system: spec.system || null,
    repo: repoSlug(annotations),
    annotations,
    links: (metadata.links || []).map(link => ({ url: link.url, title: link.title || null }))
  };
}

function normalizeRef(ref) {
  if (!ref) return null;
  return String(ref).replace(/^group:(default\/)?/, '').replace(/^user:(default\/)?/, 'user:');
}

function repoSlug(annotations) {
  const slug = annotations['github.com/project-slug'];
  if (slug && /^[\w.-]+\/[\w.-]+$/.test(slug.trim())) return slug.trim();
  for (const key of ['backstage.io/source-location', 'backstage.io/managed-by-location', 'backstage.io/managed-by-origin-location']) {
    const match = GITHUB_URL.exec(annotations[key] || '');
    if (match) return `${match[1]}/${match[2].replace(/\.git$/, '')}`;
  }
  return null;
}

module.exports = { fetchCatalog, normalizeEntity, repoSlug };
