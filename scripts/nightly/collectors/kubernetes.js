'use strict';

/**
 * Matches catalog components to running pods.
 *
 * The pod list is produced by the Jenkins job with kubectl (see the
 * Jenkinsfile in one-acre-fund/jenkins-jobs) and passed in as a file, so this
 * collector needs no Kubernetes client. Expected shape, one element per
 * running pod:
 *   { "ns": "services", "name": "lens-6d9c...", "labels": {...},
 *     "c": [{ "n": "lensd", "r": true, "l": true, "s": false }] }
 */

const fs = require('fs');

function parseSelector(selector) {
  if (!selector || typeof selector !== 'string') return { ok: false, error: 'empty selector' };
  const terms = [];
  // split on commas that are not inside "in (a,b)" sets
  for (const raw of selector.split(/,(?![^(]*\))/).map(part => part.trim()).filter(Boolean)) {
    let match;
    if ((match = /^([\w./-]+)\s*(==|=|!=)\s*([\w.-]*)$/.exec(raw))) {
      terms.push({ key: match[1], op: match[2] === '!=' ? 'neq' : 'eq', value: match[3] });
    } else if ((match = /^([\w./-]+)\s+(in|notin)\s+\(([^)]*)\)$/.exec(raw))) {
      terms.push({ key: match[1], op: match[2], values: match[3].split(',').map(v => v.trim()) });
    } else if ((match = /^(!?)([\w./-]+)$/.exec(raw))) {
      terms.push({ key: match[2], op: match[1] ? 'absent' : 'present' });
    } else {
      return { ok: false, error: `cannot parse "${raw}"` };
    }
  }
  return terms.length ? { ok: true, terms } : { ok: false, error: 'empty selector' };
}

function matches(labels, terms) {
  return terms.every(term => {
    const value = labels[term.key];
    switch (term.op) {
      case 'eq': return value === term.value;
      case 'neq': return value !== term.value;
      case 'in': return term.values.includes(value);
      case 'notin': return !term.values.includes(value);
      case 'present': return value !== undefined;
      case 'absent': return value === undefined;
      default: return false;
    }
  });
}

function selectorFor(component) {
  const a = component.annotations;
  if (a['backstage.io/kubernetes-label-selector']) return a['backstage.io/kubernetes-label-selector'];
  if (a['backstage.io/kubernetes-id']) return `backstage.io/kubernetes-id=${a['backstage.io/kubernetes-id']}`;
  return null;
}

function collect(components, { podsFile }) {
  if (!podsFile) return { status: 'skipped', message: 'no pod list given (--pods-file)', byName: {} };
  const pods = JSON.parse(fs.readFileSync(podsFile, 'utf8'));
  const byName = {};

  for (const component of components) {
    const selector = selectorFor(component);
    if (!selector) {
      byName[component.name] = { annotated: false };
      continue;
    }
    const parsed = parseSelector(selector);
    if (!parsed.ok) {
      byName[component.name] = { annotated: true, selector, selectorError: parsed.error };
      continue;
    }
    const namespace = component.annotations['backstage.io/kubernetes-namespace'];
    const matched = pods.filter(pod => (!namespace || pod.ns === namespace) && matches(pod.labels || {}, parsed.terms));
    const containers = matched.flatMap(pod => pod.c || []);
    byName[component.name] = {
      annotated: true,
      selector,
      namespace: namespace || null,
      namespaces: [...new Set(matched.map(pod => pod.ns))],
      pods: matched.map(pod => `${pod.ns}/${pod.name}`),
      containers: containers.length,
      readiness: containers.filter(c => c.r).length,
      liveness: containers.filter(c => c.l).length
    };
  }

  return { status: 'ok', message: `${pods.length} running pods`, byName };
}

module.exports = { collect, parseSelector, matches, selectorFor };
