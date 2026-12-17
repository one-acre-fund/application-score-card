#!/usr/bin/env node
'use strict';

/**
 * Builds the published scores from three inputs:
 *   generated/catalog.json + generated/signals.json   (from collect.js)
 *   entity-scores/*.json                              (self-reviews, via PRs)
 *
 * For every check: an automated result wins over the self-review value,
 * unless the review entry sets "override": true (for evidence the job cannot
 * see, e.g. alerting configured in Kibana). Review-only checks (architecture,
 * runbooks, auth, SSO, ...) always come from the review. When a source did
 * not run, its checks keep the review value.
 *
 * Writes:
 *   all.json                          every component, in the format the
 *                                     Backstage score-card plugin reads
 *   generated/entities/<name>.json    per-check points, source and evidence
 *   generated/summary.json            KPI 4.2 numbers per scope, source
 *                                     status and data issues
 *   generated/history/<date>.json     with --history (nightly runs only)
 *
 * Usage: node scripts/nightly/build.js [--history] [--root .]
 */

const fs = require('fs');
const path = require('path');
const { score, codeOf, AUTOMATED } = require('./lib/rubric');

const PASS_MARK = 80;
const SUCCESS = [[80, 'success'], [70, 'almost-success'], [50, 'partial'], [30, 'almost-failure'], [0, 'failure']];
const LABEL = [[70, 'Green'], [30, 'Yellow'], [0, 'Red']];

const band = (table, percent) => table.find(([min]) => percent >= min)[1];
const round1 = n => Math.round(n * 10) / 10;

function loadTemplate(root) {
  const template = JSON.parse(fs.readFileSync(path.join(root, 'templates/entity-score-template.json'), 'utf8'));
  return template.areaScores.map(area => ({
    id: area.id,
    code: codeOf(area.id),
    title: area.title,
    weight: area.weight,
    entries: area.scoreEntries.map(entry => ({
      id: entry.id,
      code: codeOf(entry.id),
      title: entry.title,
      weight: entry.weight,
      scoreHints: entry.scoreHints || null,
      automated: AUTOMATED.has(codeOf(entry.id))
    }))
  }));
}

function loadReviews(root) {
  const dir = path.join(root, 'entity-scores');
  const reviews = new Map();
  for (const file of fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort()) {
    const data = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
    if (data.entityRef && data.entityRef.name) reviews.set(data.entityRef.name, { file: `entity-scores/${file}`, data });
  }
  return reviews;
}

function reviewEntries(review) {
  const byCode = new Map();
  for (const area of (review && review.data.areaScores) || []) {
    for (const entry of area.scoreEntries || []) byCode.set(codeOf(entry.id), entry);
  }
  return byCode;
}

function buildEntity({ component, review, signals, template, issues, generatedAt }) {
  const name = component.name;
  const fromReview = reviewEntries(review);
  const facts = (signals && signals.components[name]) || {};

  const areas = template.map(area => {
    const entries = area.entries.map(entry => {
      const reviewed = fromReview.get(entry.code);
      const reviewPoints = reviewed ? normalizeReviewPoints(reviewed, entry, name, issues) : null;
      const auto = entry.automated && component.annotations ? score(entry.code, entry.weight, component, facts) : null;

      let points = null;
      let source = 'none';
      let details = entry.automated ? 'Not measured: the source for this check did not run' : 'Not assessed yet';
      if (reviewed && reviewed.override === true && reviewPoints !== null) {
        points = reviewPoints;
        source = 'override';
        details = reviewed.details;
        if (auto) issues.push({ entity: name, kind: 'override', message: `${entry.title}: review overrides automated result (${auto.points}/${entry.weight}: ${auto.details})` });
      } else if (auto) {
        points = auto.points;
        source = 'nightly';
        details = auto.details;
      } else if (reviewPoints !== null) {
        points = reviewPoints;
        source = 'review';
        details = reviewed.details;
      }

      const percent = points === null ? null : Math.round((points / entry.weight) * 100);
      return {
        id: entry.id,
        title: entry.title,
        weight: entry.weight,
        points,
        scorePercent: percent,
        scoreSuccess: percent === null ? 'unknown' : band(SUCCESS, percent),
        scoreLabel: percent === null ? null : band(LABEL, percent),
        source,
        automated: entry.automated,
        scoreHints: entry.scoreHints,
        details: details || null,
        ...(source === 'nightly' && reviewed && reviewed.details && !/^TODO/.test(reviewed.details) && { reviewDetails: reviewed.details })
      };
    });
    const earned = entries.reduce((sum, e) => sum + (e.points || 0), 0);
    const percent = area.weight ? (earned / area.weight) * 100 : 0;
    return { id: area.id, title: area.title, weight: area.weight, points: earned, scorePercent: percent, entries };
  });

  const totalWeight = areas.reduce((sum, a) => sum + a.weight, 0);
  const overall = Math.round(areas.reduce((sum, a) => sum + a.scorePercent * a.weight, 0) / totalWeight);
  const automatedPoints = areas.flatMap(a => a.entries).filter(e => e.source === 'nightly').reduce((sum, e) => sum + e.points, 0);

  return {
    entityRef: {
      kind: 'component',
      name,
      ...(component.namespace && component.namespace !== 'default' && { namespace: component.namespace })
    },
    title: component.title || null,
    type: component.type || null,
    lifecycle: component.lifecycle || null,
    owner: component.owner || null,
    system: component.system || null,
    inCatalog: Boolean(component.annotations),
    reviewed: Boolean(review),
    reviewFile: review ? review.file : null,
    generatedDateTimeUtc: generatedAt,
    signalsCollectedAt: signals ? signals.collectedAt : null,
    scorePercent: overall,
    scoreLabel: band(LABEL, overall),
    scoreSuccess: band(SUCCESS, overall),
    passing: overall >= PASS_MARK,
    automatedPoints,
    scoringReviewer: review ? review.data.scoringReviewer || null : null,
    scoringReviewDate: review ? review.data.scoringReviewDate || null : null,
    areaScores: areas.map(a => ({
      id: a.id,
      title: a.title,
      weight: a.weight,
      points: a.points,
      scorePercent: Math.round(a.scorePercent),
      scoreLabel: band(LABEL, a.scorePercent),
      scoreSuccess: band(SUCCESS, a.scorePercent),
      scoreEntries: a.entries
    }))
  };
}

/**
 * Review entries hold points out of the entry weight. Some files hold a
 * percentage instead (e.g. 70 for a weight-4 check); convert those and report
 * them so the file gets fixed.
 */
function normalizeReviewPoints(reviewed, entry, name, issues) {
  const value = reviewed.scorePercent;
  if (value === null || value === undefined || typeof value !== 'number') return null;
  if (value > entry.weight) {
    const points = Math.round((Math.min(value, 100) / 100) * entry.weight);
    issues.push({ entity: name, kind: 'points-over-weight', message: `${entry.title}: ${value} entered for a ${entry.weight}-point check; read as ${value}% = ${points} points` });
    return points;
  }
  return value;
}

/** The format the @oriflame/backstage-plugin-score-card plugin reads. */
function toScoreCard(entity) {
  return {
    entityRef: entity.entityRef,
    generatedDateTimeUtc: entity.generatedDateTimeUtc,
    scorePercent: entity.scorePercent,
    scoreLabel: entity.scoreLabel,
    scoreSuccess: entity.scoreSuccess,
    scoringReviewer: entity.scoringReviewer || (entity.reviewed ? null : 'Automated checks only'),
    scoringReviewDate: entity.scoringReviewDate,
    areaScores: entity.areaScores.map(area => ({
      id: area.id,
      title: area.title,
      scorePercent: area.scorePercent,
      scoreLabel: area.scoreLabel,
      scoreSuccess: area.scoreSuccess,
      scoreEntries: area.scoreEntries.map(entry => ({
        id: entry.id,
        title: entry.title,
        isOptional: false,
        scorePercent: entry.scorePercent === null ? 0 : entry.scorePercent,
        scoreLabel: entry.scoreLabel || 'Red',
        scoreSuccess: entry.scoreSuccess,
        scoreHints: entry.scoreHints,
        details: `[${entry.source === 'nightly' ? 'automated' : entry.source}] ${entry.details || ''}`.trim()
      }))
    }))
  };
}

function scopeStats(entities, template) {
  const n = entities.length;
  const passing = entities.filter(e => e.passing).length;
  const distribution = {};
  for (const e of entities) distribution[e.scoreSuccess] = (distribution[e.scoreSuccess] || 0) + 1;
  const areaAverages = {};
  for (const area of template) {
    const values = entities.map(e => e.areaScores.find(a => a.id === area.id).scorePercent);
    areaAverages[area.id] = n ? round1(values.reduce((s, v) => s + v, 0) / n) : null;
  }
  return {
    components: n,
    reviewed: entities.filter(e => e.reviewed).length,
    passing,
    complianceRate: n ? round1((passing / n) * 100) : null,
    averageScore: n ? round1(entities.reduce((s, e) => s + e.scorePercent, 0) / n) : null,
    distribution,
    areaAverages
  };
}

function dataIssues(catalog, reviews, signals) {
  const issues = [];
  const names = new Set(catalog.components.map(c => c.name));
  for (const [name, review] of reviews) {
    if (!names.has(name)) issues.push({ entity: name, kind: 'review-not-in-catalog', message: `${review.file} has no matching component in the Backstage catalog` });
  }
  const seen = new Map();
  for (const component of catalog.components) {
    const lower = component.name.toLowerCase();
    if (seen.has(lower)) issues.push({ entity: component.name, kind: 'duplicate-name', message: `differs from ${seen.get(lower)} only by case; they share one Score tab file` });
    seen.set(lower, component.name);
  }
  for (const component of catalog.components) {
    const k8s = signals && signals.components[component.name] && signals.components[component.name].kubernetes;
    if (k8s && k8s.selectorError) issues.push({ entity: component.name, kind: 'bad-selector', message: `kubernetes selector "${k8s.selector}": ${k8s.selectorError}` });
    if (!component.owner) issues.push({ entity: component.name, kind: 'no-owner', message: 'spec.owner is empty' });
    if (!component.lifecycle) issues.push({ entity: component.name, kind: 'no-lifecycle', message: 'spec.lifecycle is empty' });
  }
  return issues;
}

function build({ root = '.', history = false, now = new Date() } = {}) {
  const generatedDir = path.join(root, 'generated');
  const catalog = JSON.parse(fs.readFileSync(path.join(generatedDir, 'catalog.json'), 'utf8'));
  const signals = JSON.parse(fs.readFileSync(path.join(generatedDir, 'signals.json'), 'utf8'));
  const template = loadTemplate(root);
  const reviews = loadReviews(root);
  const generatedAt = now.toISOString();

  const issues = dataIssues(catalog, reviews, signals);
  const entities = catalog.components.map(component =>
    buildEntity({ component, review: reviews.get(component.name), signals, template, issues, generatedAt }));

  // Self-reviews for names the catalog doesn't know keep their review-only
  // score on the board, but stay out of the KPI scopes.
  const known = new Set(catalog.components.map(c => c.name));
  for (const [name, review] of reviews) {
    if (known.has(name)) continue;
    entities.push(buildEntity({ component: { name, namespace: review.data.entityRef.namespace }, review, signals: null, template, issues, generatedAt }));
  }
  entities.sort((a, b) => a.entityRef.name.localeCompare(b.entityRef.name));

  const inCatalog = entities.filter(e => e.inCatalog);
  const summary = {
    generatedAt,
    catalogFetchedAt: catalog.fetchedAt,
    signalsCollectedAt: signals.collectedAt,
    passMark: PASS_MARK,
    automatedPointsAvailable: template.flatMap(a => a.entries).filter(e => e.automated).reduce((s, e) => s + e.weight, 0),
    sources: signals.sources,
    areas: template.map(({ id, title, weight }) => ({ id, title, weight })),
    scopes: {
      production: scopeStats(inCatalog.filter(e => e.lifecycle === 'production'), template),
      all: scopeStats(inCatalog, template)
    },
    issues
  };

  fs.writeFileSync(path.join(root, 'all.json'), JSON.stringify(entities.map(toScoreCard), null, 2));

  // The plugin's entity "Score" tab fetches <jsonDataUrl><namespace>/<kind>/<name>.json
  // (lower-cased), not all.json.
  const perEntityDir = path.join(root, 'default', 'component');
  fs.rmSync(perEntityDir, { recursive: true, force: true });
  for (const entity of entities) {
    const dir = path.join(root, (entity.entityRef.namespace || 'default').toLowerCase(), 'component');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${entity.entityRef.name.toLowerCase()}.json`), JSON.stringify(toScoreCard(entity), null, 2) + '\n');
  }

  const entitiesDir = path.join(generatedDir, 'entities');
  fs.rmSync(entitiesDir, { recursive: true, force: true });
  fs.mkdirSync(entitiesDir, { recursive: true });
  for (const entity of entities) {
    fs.writeFileSync(path.join(entitiesDir, `${entity.entityRef.name}.json`), JSON.stringify(entity, null, 2) + '\n');
  }
  fs.writeFileSync(path.join(generatedDir, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');

  if (history) {
    const historyDir = path.join(generatedDir, 'history');
    fs.mkdirSync(historyDir, { recursive: true });
    const day = generatedAt.slice(0, 10);
    const snapshot = {
      date: day,
      generatedAt,
      scopes: { production: summary.scopes.production, all: summary.scopes.all },
      entities: inCatalog.map(e => ({ name: e.entityRef.name, lifecycle: e.lifecycle, owner: e.owner, score: e.scorePercent, reviewed: e.reviewed, areas: e.areaScores.map(a => a.scorePercent) }))
    };
    fs.writeFileSync(path.join(historyDir, `${day}.json`), JSON.stringify(snapshot) + '\n');
  }

  return { entities, summary };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const rootIndex = args.indexOf('--root');
  try {
    const { summary } = build({ root: rootIndex >= 0 ? args[rootIndex + 1] : '.', history: args.includes('--history') });
    const p = summary.scopes.production;
    const a = summary.scopes.all;
    console.log(`📊 Production: ${p.passing}/${p.components} at or above ${PASS_MARK} (${p.complianceRate}%), average ${p.averageScore}`);
    console.log(`📊 All lifecycles: ${a.passing}/${a.components} (${a.complianceRate}%), average ${a.averageScore}`);
    console.log(`⚠️  ${summary.issues.length} data issues`);
  } catch (error) {
    console.error(`❌ Build failed: ${error.message}`);
    process.exit(1);
  }
}

module.exports = { build, buildEntity, toScoreCard, normalizeReviewPoints, loadTemplate, scopeStats };
