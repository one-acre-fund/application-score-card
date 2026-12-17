const fs = require('fs');
const os = require('os');
const path = require('path');
const { build } = require('../build');
const { parseSelector, matches } = require('../collectors/kubernetes');
const { mentions } = require('../collectors/metrics');

const repoRoot = path.resolve(__dirname, '../../..');

function fixture({ components, signals, reviews = {} }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nfr-build-'));
  fs.cpSync(path.join(repoRoot, 'templates'), path.join(root, 'templates'), { recursive: true });
  fs.mkdirSync(path.join(root, 'entity-scores'));
  fs.mkdirSync(path.join(root, 'generated'));
  fs.writeFileSync(path.join(root, 'generated/catalog.json'), JSON.stringify({ fetchedAt: 'x', components }));
  fs.writeFileSync(path.join(root, 'generated/signals.json'), JSON.stringify({ collectedAt: 'y', sources: {}, components: signals }));
  for (const [name, data] of Object.entries(reviews)) {
    fs.writeFileSync(path.join(root, 'entity-scores', `${name}.json`), JSON.stringify(data));
  }
  return root;
}

function review(name, entries) {
  const template = JSON.parse(fs.readFileSync(path.join(repoRoot, 'templates/entity-score-template.json'), 'utf8'));
  template.entityRef.name = name;
  template.scoringReviewer = 'alice';
  template.scoringReviewDate = '2026-12-01T00:00:00Z';
  for (const area of template.areaScores) {
    for (const entry of area.scoreEntries) {
      if (entries[entry.id] !== undefined) Object.assign(entry, entries[entry.id]);
    }
  }
  return template;
}

const comp = (name, extra = {}) => ({ name, namespace: 'default', lifecycle: 'production', owner: 'devops', annotations: {}, links: [], ...extra });

describe('build', () => {
  test('automated results beat the review, review-only checks come from the review', () => {
    const root = fixture({
      components: [comp('svc', { annotations: { 'feedback/type': 'MAIL' } })],
      signals: { svc: {} },
      reviews: { svc: review('svc', { 90507: { scorePercent: 0, details: 'none' }, 90002: { scorePercent: 4, details: 'docs/architecture.md' } }) }
    });
    const { entities } = build({ root });
    const entries = entities[0].areaScores.flatMap(a => a.scoreEntries);
    expect(entries.find(e => e.id === 90507)).toMatchObject({ points: 3, source: 'nightly' });
    expect(entries.find(e => e.id === 90002)).toMatchObject({ points: 4, source: 'review', details: 'docs/architecture.md' });
    expect(entities[0].scoringReviewer).toBe('alice');
  });

  test('override keeps the review value and is reported', () => {
    const root = fixture({
      components: [comp('svc')],
      signals: { svc: {} },
      reviews: { svc: review('svc', { 90507: { scorePercent: 3, override: true, details: 'Feedback via #svc-support Slack channel' } }) }
    });
    const { entities, summary } = build({ root });
    const entry = entities[0].areaScores.flatMap(a => a.scoreEntries).find(e => e.id === 90507);
    expect(entry).toMatchObject({ points: 3, source: 'override' });
    expect(summary.issues.some(i => i.kind === 'override')).toBe(true);
  });

  test('percentages entered as points are converted and reported', () => {
    const root = fixture({
      components: [comp('svc')],
      signals: { svc: {} },
      reviews: { svc: review('svc', { 90002: { scorePercent: 70, details: 'x' } }) }
    });
    const { entities, summary } = build({ root });
    expect(entities[0].areaScores[0].scoreEntries.find(e => e.id === 90002).points).toBe(3);
    expect(summary.issues.find(i => i.kind === 'points-over-weight')).toBeTruthy();
  });

  test('summary counts unreviewed production components as failing', () => {
    const root = fixture({ components: [comp('a'), comp('b', { lifecycle: 'experimental' })], signals: { a: {}, b: {} } });
    const { summary } = build({ root, history: true });
    expect(summary.scopes.production).toMatchObject({ components: 1, passing: 0, complianceRate: 0 });
    expect(summary.scopes.all.components).toBe(2);
    expect(summary.automatedPointsAvailable).toBe(73);
    expect(fs.readdirSync(path.join(root, 'generated/history'))).toHaveLength(1);
  });

  test('a review with no catalog component stays on the board but out of the KPI', () => {
    const root = fixture({ components: [comp('a')], signals: { a: {} }, reviews: { ghost: review('ghost', {}) } });
    const { entities, summary } = build({ root });
    expect(entities.map(e => e.entityRef.name)).toEqual(['a', 'ghost']);
    expect(summary.scopes.all.components).toBe(1);
    expect(summary.issues.find(i => i.kind === 'review-not-in-catalog').entity).toBe('ghost');
  });

  test('all.json entries carry percentages for the score-card plugin', () => {
    const root = fixture({ components: [comp('svc', { annotations: { 'feedback/type': 'MAIL' } })], signals: { svc: {} } });
    build({ root });
    const all = JSON.parse(fs.readFileSync(path.join(root, 'all.json'), 'utf8'));
    const feedback = all[0].areaScores.flatMap(a => a.scoreEntries).find(e => e.id === 90507);
    expect(feedback.scorePercent).toBe(100);
    expect(feedback.details).toMatch(/^\[automated\]/);
  });
});

describe('selectors', () => {
  test('equality, set and existence terms', () => {
    const { terms } = parseSelector('app=lens, tier in (api,web), !legacy');
    expect(matches({ app: 'lens', tier: 'api' }, terms)).toBe(true);
    expect(matches({ app: 'lens', tier: 'db' }, terms)).toBe(false);
    expect(matches({ app: 'lens', tier: 'api', legacy: 'y' }, terms)).toBe(false);
  });

  test('malformed selector is reported, not thrown', () => {
    expect(parseSelector('app=bytebase=bytebase').ok).toBe(false);
  });

  test('alert rules match whole names only', () => {
    expect(mentions('rate(http_requests_total{app="lens"}[5m])', 'lens')).toBe(true);
    expect(mentions('KubePodCrashLooping lens-api', 'lens')).toBe(true);
    expect(mentions('clensing', 'lens')).toBe(false);
  });
});

describe('per-entity files for the Score tab', () => {
  test('written lower-cased under <namespace>/component/', () => {
    const root = fixture({ components: [comp('Lens')], signals: { Lens: {} } });
    build({ root });
    const file = path.join(root, 'default/component/lens.json');
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).entityRef.name).toBe('Lens');
  });
});
