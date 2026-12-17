const { score, codeOf } = require('../lib/rubric');

const component = (overrides = {}) => ({
  name: 'svc',
  lifecycle: 'production',
  annotations: {},
  links: [],
  ...overrides
});

describe('codeOf', () => {
  test('maps every template generation to the same code', () => {
    expect(codeOf(90101)).toBe(101);
    expect(codeOf(70101)).toBe(101);
    expect(codeOf(100101)).toBe(101);
    expect(codeOf(90001)).toBe(1);
  });
});

describe('score', () => {
  test('review-only checks are never automated', () => {
    expect(score(2, 4, component(), {})).toBeNull();
    expect(score(302, 4, component(), {})).toBeNull();
    expect(score(502, 4, component(), {})).toBeNull();
  });

  test('a source that did not run gives null, so the review value stays', () => {
    expect(score(201, 4, component({ annotations: { 'sonarqube.org/project-key': 'k' } }), {})).toBeNull();
    expect(score(104, 4, component(), {})).toBeNull();
    expect(score(1, 4, component(), {})).toBeNull();
  });

  test('SonarCloud ratings map A..E to points', () => {
    const s = { sonarcloud: { key: 'k', found: true, measures: { reliability_rating: 1, security_review_rating: 2, coverage: 65, duplicated_lines_density: 4 } } };
    expect(score(201, 4, component(), s).points).toBe(4);
    expect(score(206, 3, component(), s).points).toBe(2);
    expect(score(203, 4, component(), s).points).toBe(3);
    expect(score(204, 4, component(), s).points).toBe(3);
    expect(score(202, 4, component(), s)).toEqual({ points: 0, details: 'No security (vulnerabilities) rating in SonarCloud project k' });
  });

  test('no SonarCloud key scores 0 with a reason', () => {
    const result = score(205, 4, component(), { sonarcloud: { key: null } });
    expect(result.points).toBe(0);
    expect(result.details).toMatch(/project-key/);
  });

  test('probes: all containers with both probes is full marks', () => {
    const k8s = { annotated: true, selector: 'app=svc', podCount: 2, containers: 2, readiness: 2, liveness: 2, namespaces: ['services'] };
    expect(score(104, 4, component(), { kubernetes: k8s }).points).toBe(4);
    expect(score(104, 4, component(), { kubernetes: { ...k8s, liveness: 0 } }).points).toBe(3);
    expect(score(104, 4, component(), { kubernetes: { ...k8s, readiness: 1, liveness: 0 } }).points).toBe(2);
  });

  test('no pods: 0 in production, review value outside production', () => {
    const k8s = { annotated: true, selector: 'app=svc', podCount: 0, containers: 0, readiness: 0, liveness: 0, namespaces: [] };
    expect(score(505, 4, component(), { kubernetes: k8s }).points).toBe(2);
    expect(score(104, 4, component(), { kubernetes: k8s }).points).toBe(0);
    expect(score(104, 4, component({ lifecycle: 'experimental' }), { kubernetes: k8s })).toBeNull();
  });

  test('APM only outside production environments gets half marks for a production component', () => {
    const s = { elastic: { apm: { candidates: ['svc'], service: 'svc', environments: ['uat'] }, logs: null } };
    expect(score(106, 4, component(), s).points).toBe(2);
    expect(score(106, 4, component({ lifecycle: 'experimental' }), s).points).toBe(4);
    s.elastic.apm.environments = ['prod'];
    expect(score(106, 4, component(), s).points).toBe(4);
  });

  test('annotation-only checks need no collector', () => {
    const c = component({ annotations: { 'feedback/type': 'MAIL', 'oaf.org/apm-dashboard-prod-url': 'https://elastic.oneacrefund.org/app/apm/services/svc' } });
    expect(score(507, 3, c, {}).points).toBe(3);
    expect(score(109, 3, c, {}).points).toBe(3);
    expect(score(108, 3, c, {}).points).toBe(0);
    expect(score(506, 3, c, {}).points).toBe(0);
  });

  test('Argo CD: synced and healthy is full marks, unknown without the collector', () => {
    const c = component({ annotations: { 'argocd/app-selector': 'app=svc' } });
    expect(score(506, 3, c, {})).toBeNull();
    expect(score(506, 3, c, { argocd: { annotated: true, apps: [{ name: 'svc-prod', sync: 'Synced', health: 'Healthy' }] } }).points).toBe(3);
    expect(score(506, 3, c, { argocd: { annotated: true, apps: [{ name: 'svc-prod', sync: 'OutOfSync', health: 'Healthy' }] } }).points).toBe(1);
  });

  test('code scanning off falls back to the SonarCloud security rating', () => {
    const s = {
      github: { repo: 'o/r', found: true, codeScanning: { enabled: false }, dependabotAlerts: { enabled: true, open: { critical: 0, high: 1 } }, dependabotConfig: true },
      sonarcloud: { key: 'k', found: true, measures: { security_rating: 1 } }
    };
    expect(score(301, 4, component(), s).points).toBe(2);
    expect(score(305, 3, component(), s).points).toBe(3);
  });
});
