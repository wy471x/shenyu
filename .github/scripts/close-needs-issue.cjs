// Licensed to the Apache Software Foundation (ASF) under one or more
// contributor license agreements.  See the NOTICE file distributed with
// this work for additional information regarding copyright ownership.
// The ASF licenses this file to You under the Apache License, Version 2.0
// (the "License"); you may not use this file except in compliance with
// the License.  You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

const {CONFIRM_LABEL, EXEMPT_LABEL, NEEDS_ISSUE_LABEL} = require('./issue-spec-policy.cjs');

const BASE_BRANCH = 'master';
const HOLD_LABEL = 'hold';
const DEFAULT_STALE_DAYS = 14;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const MAX_PAGES = 10;

async function listAll(method, args, maxPages = MAX_PAGES) {
    const items = [];
    for (let page = 1; page <= maxPages; page++) {
        const {data} = await method({...args, per_page: 100, page});
        if (!Array.isArray(data)) throw new Error('Unexpected paginated API response.');
        items.push(...data);
        if (data.length < 100) return items;
    }
    throw new Error('API result exceeds pagination bound.');
}

async function latestNeedsIssueLabeledAt(github, repo, pullNumber) {
    const events = await listAll(github.rest.issues.listEvents, {...repo, issue_number: pullNumber});
    for (let i = events.length - 1; i >= 0; i--) {
        const event = events[i];
        if (event.event === 'labeled' && event.label?.name === NEEDS_ISSUE_LABEL && event.created_at) {
            const parsed = Date.parse(event.created_at);
            if (Number.isFinite(parsed)) return parsed;
        }
    }
    return null;
}

function closingMessage(staleDays) {
    return [
        'Closing this pull request because it has carried the `' + NEEDS_ISSUE_LABEL + '` label without updates for ' + staleDays + ' days.',
        '',
        'To continue, link an open issue confirmed with `' + CONFIRM_LABEL + '` in the PR description (`Fixes #<number>` or `Related to #<number>`) and reopen the PR (or open a new one).',
    ].join('\n');
}

function parseStaleDays(value) {
    if (value === undefined || value === null || value === '') return DEFAULT_STALE_DAYS;
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 365) {
        throw new Error('stale_days must be an integer between 1 and 365.');
    }
    return parsed;
}

function parseDryRun(value) {
    if (value === undefined || value === null || value === '') return true;
    if (typeof value === 'boolean') return value;
    const normalized = String(value).trim().toLowerCase();
    if (normalized === 'true') return true;
    if (normalized === 'false') return false;
    throw new Error('dry_run must be true or false.');
}

async function run({github, context, core, dryRun = true, staleDays = DEFAULT_STALE_DAYS, now = Date.now()}) {
    const resolvedDryRun = parseDryRun(dryRun);
    const resolvedStaleDays = parseStaleDays(staleDays);
    const thresholdMs = resolvedStaleDays * MS_PER_DAY;
    const candidates = await listAll(github.rest.issues.listForRepo, {
        ...context.repo,
        state: 'open',
        labels: NEEDS_ISSUE_LABEL,
    });
    const pullNumbers = candidates.filter(item => Boolean(item.pull_request)).map(item => item.number);
    const closed = [];
    const dryRunCandidates = [];
    const skipped = [];

    for (const number of pullNumbers) {
        const {data: pr} = await github.rest.pulls.get({...context.repo, pull_number: number});
        if (pr.state !== 'open' || pr.base.ref !== BASE_BRANCH) {
            skipped.push({number, reason: 'closed-or-other-base'});
            continue;
        }
        const labels = new Set((pr.labels ?? []).map(label => label.name));
        if (!labels.has(NEEDS_ISSUE_LABEL)) {
            skipped.push({number, reason: 'label-removed'});
            continue;
        }
        if (labels.has(HOLD_LABEL) || labels.has(EXEMPT_LABEL)) {
            skipped.push({number, reason: labels.has(HOLD_LABEL) ? 'hold' : 'exempt'});
            continue;
        }
        const labeledAt = await latestNeedsIssueLabeledAt(github, context.repo, number);
        if (labeledAt === null) {
            skipped.push({number, reason: 'missing-label-timestamp'});
            continue;
        }
        const updatedAt = Date.parse(pr.updated_at);
        const lastActivity = Number.isFinite(updatedAt) ? Math.max(labeledAt, updatedAt) : labeledAt;
        if (now - lastActivity < thresholdMs) {
            skipped.push({number, reason: 'recent-activity'});
            continue;
        }
        if (resolvedDryRun) {
            dryRunCandidates.push(number);
            core.info(`[dry-run] Would close PR #${number} (stale >= ${resolvedStaleDays} days).`);
            continue;
        }
        await github.rest.issues.createComment({
            ...context.repo,
            issue_number: number,
            body: closingMessage(resolvedStaleDays),
        });
        await github.rest.pulls.update({
            ...context.repo,
            pull_number: number,
            state: 'closed',
        });
        closed.push(number);
        core.info(`Closed stale needs-issue PR #${number}.`);
    }

    const lines = [
        `Mode: ${resolvedDryRun ? 'dry-run' : 'enforce'} | Stale threshold: ${resolvedStaleDays} days.`,
        `Evaluated open \`${NEEDS_ISSUE_LABEL}\` PRs: ${pullNumbers.length}.`,
        `Closed: ${closed.length}${closed.length ? ' (' + closed.map(n => '#' + n).join(', ') + ')' : ''}.`,
        `Dry-run candidates: ${dryRunCandidates.length}${dryRunCandidates.length ? ' (' + dryRunCandidates.map(n => '#' + n).join(', ') + ')' : ''}.`,
        `Skipped: ${skipped.length}.`,
    ];
    await core.summary.addHeading('Stale needs-issue PR sweep').addRaw(lines.join('\n')).write();
    return {dryRun: resolvedDryRun, staleDays: resolvedStaleDays, evaluated: pullNumbers.length, closed, dryRunCandidates, skipped};
}

module.exports = {DEFAULT_STALE_DAYS, HOLD_LABEL, parseDryRun, parseStaleDays, closingMessage, run};
