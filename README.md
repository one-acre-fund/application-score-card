# Entity Self-Review Process

## Overview
This document outlines the process for developers and entity owners to perform self-assessments of their components through GitHub Pull Requests, followed by review meetings and score consolidation.

## Process Flow

### 1. Self-Assessment Submission (Developer)
1. Developer creates a new branch from `main`
2. Copies the template from `templates/entity-score-template.json`
3. Renames it to `entity-scores/{entity-name}.json` 
4. Fills in their self-assessment scores and comments
5. Creates a Pull Request with the title: `Self-Review: {entity-name}`
6. Assigns the PR to their team lead/reviewer

### 2. Review Meeting
1. Team lead schedules a review meeting with the developer
2. During the meeting, they discuss:
   - Developer's self-assessment rationale
   - Evidence for claimed scores
   - Areas for improvement
   - Action items for score improvements
3. Scores are agreed upon and documented in the PR

### 3. Score Consolidation (Automated)
1. After meeting agreement, team lead approves and merges the PR
2. GitHub Action automatically triggers the score calculation script
3. Script validates the entity score file format
4. Script updates the main `all.json` file with aggregated scores
5. Updated scores become visible in the Backstage score-card plugin

Only the review files changed in the PR get the merger as `scoringReviewer` and a new `scoringReviewDate`; other components keep theirs.

### 4. Nightly Automated Checks (Jenkins)
The Jenkins job `nfr-scorecard` (`jobs/reporting/nfrScorecard.jenkinsFile` in `one-acre-fund/jenkins-jobs`) runs every night inside eks-prod and scores 73 of the 100 points without a review, for every Component in the Backstage catalog, reviewed or not:

| Area | Automated checks | Source |
|------|------------------|--------|
| Documentation | README | GitHub |
| Monitoring | all 8 checks | Prometheus, Grafana and Prometheus alert rules, pod probes, Elasticsearch logs and APM, Sentry, catalog annotations |
| Quality | all 6 checks | SonarCloud (`sonarqube.org/project-key`) |
| Security | Security Scanning, Dependabot | GitHub (code scanning, Dependabot), SonarCloud security rating |
| Operations | Kubernetes Discoverability, ArgoCD Sync, Feedback | pods on eks-prod, Argo CD, catalog annotations |

Architecture, Project Overview, Runbooks, Error Log Reference, Authentication & Authorization, SSO and Support Documentation stay review-only, so a component needs a review to reach the 80-point pass mark.

How results combine, per check:
- An automated result replaces the self-review value. The review text is kept next to it.
- If a source did not run that night, its checks keep the self-review value.
- When the job can't see your evidence (for example alerting set up in Kibana), set `"override": true` on that entry with the evidence in `details`. The review value then wins, and the override is listed in `generated/summary.json` for the review meeting.

Scripts: `scripts/nightly/collect.js` writes `generated/catalog.json` and `generated/signals.json`; `scripts/nightly/build.js` merges them with `entity-scores/` and writes `all.json`, `default/component/<name>.json` (read by the entity Score tab), `generated/entities/<name>.json`, `generated/summary.json` and `generated/history/<date>.json`. A merged self-review PR reruns `build.js` on the last nightly snapshot, so automated results stay on the board between nightly runs.

```bash
npm run nightly:build            # rebuild from the committed snapshot
GITHUB_TOKEN=... BACKSTAGE_URL=... BACKSTAGE_TOKEN=... npm run nightly:collect
```

The scoring rules are in `scripts/nightly/lib/rubric.js`.

## File Structure
```
self-review-process/
├── entity-scores/           # Individual entity self-assessments
│   ├── elasticsearch.json   # Example entity score
│   └── kibana.json         # Another example
├── scripts/                # Automation scripts
│   ├── validate-scores.js   # Validation script
│   ├── calculate-scores.js  # Score calculation and aggregation
│   └── update-all-json.js   # Updates the main all.json file
├── templates/              # Templates for developers
│   └── entity-score-template.json
└── README.md              # This documentation
```

## Rules and Guidelines

### Scoring Guidelines
- Each entry's `scorePercent` is the points earned, from 0 up to that entry's `weight` (a weight-4 check scores 0-4). It is not a percentage; validation rejects values above the weight.
- Provide detailed comments for scores below 50
- Unknown/Not Applicable items should use `scoreSuccess: "unknown"`
- Optional items should be marked with `isOptional: true`

### PR Requirements
- PR title must follow format: `Self-Review: {entity-name}`
- PR description must include:
  - Summary of current score
  - Key areas of strength
  - Areas identified for improvement
  - Action items with timelines

### Validation Rules
- Entity name must match existing Backstage catalog entity
- All required score areas must be completed
- Score percentages must align with scoreSuccess enum values
- Reviewer information must be provided after meeting

## Score Success Mapping
- `success`: 80-100%
- `almost-success`: 70-79%
- `partial`: 50-69%  
- `almost-failure`: 30-49%
- `failure`: 0-29%
- `unknown`: Not assessed/Not applicable

## Meeting Outcomes
After the review meeting, the entity score file should include:
- `scoringReviewer`: Name/ID of the reviewer
- `scoringReviewDate`: ISO date of the review meeting
- `meetingNotes`: Summary of discussion and agreements
- `actionItems`: List of improvement tasks with owners and deadlines# Test
