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

const {createHash} = require('node:crypto');
const {execFile} = require('node:child_process');
const {readFileSync, writeFileSync} = require('node:fs');
const {join} = require('node:path');
const {promisify} = require('node:util');

const TOOL_REVISION = 'ab3e3944b052cc353ab4983c4a8a09e5e09fc2dc';
const POLICY_MODE = 'enforce';
const CHECK_NAME = 'issue-spec-policy';
const BASE_BRANCH = 'master';
const PHASES = ['proposal', 'design', 'implement'];
const FIELDS = ['mode', 'reason', ...PHASES, 'specs', 'tasks', 'validation'];
const CONFIRM_LABEL = 'status: accepted';
const NEEDS_ISSUE_LABEL = 'needs-issue';
const EXEMPT_LABEL = 'issue:exempt';
const REJECT_LABELS = new Set(['status: invalid', 'status: wontfix', 'type: duplicate', 'type: discussion', 'status:  discuss']);
const ISSUE_GATE_COMMENT_MARKER = '<!-- shenyu-issue-gate -->';
const BOT_AUTHORS = new Set(['dependabot[bot]', 'renovate[bot]']);
const BOT_CLASSIFIER_LOGIN = 'github-actions[bot]';
const MAINTAINER_PERMISSIONS = ['write', 'maintain', 'admin'];
const MAX_LINKED_ISSUES = 20;
const STALE_CLOSE_DAYS = 14;
const exec = promisify(execFile);

function visibleLines(body, keepComments = false) {
    let text = String(body ?? '').replace(/\r\n?/g, '\n');
    if (!keepComments) text = text.replace(/<!--[\s\S]*?(?:-->|$)/g, '');
    let fence;
    return text.split('\n').filter(line => {
        const marker = line.match(/^\s{0,3}(`{3,}|~{3,})/);
        if (marker) {
            if (!fence) fence = marker[1];
            else if (marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = undefined;
            return false;
        }
        return !fence && !/^(?: {4}|\t|>)/.test(line);
    });
}

function meaningful(value) {
    return Boolean(value && !/^(?:n\/a|none|todo|tbd|\.{3}|describe\b.*|list the actual\b.*)$/i.test(value.trim()));
}

function issueNumber(value, repo) {
    const escaped = (repo.owner + '/' + repo.repo).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = String(value ?? '').match(new RegExp('^(?:#|https://github\\.com/' + escaped + '/issues/)([1-9][0-9]*)$', 'i'));
    if (!match || !Number.isSafeInteger(Number(match[1]))) return null;
    return Number(match[1]);
}

function parseLinkedIssues(body, repo) {
    const escaped = (repo.owner + '/' + repo.repo).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(
        '(?:^|[^A-Za-z0-9_])(?:fix(?:e[sd])?|close[sd]?|resolve[sd]?|related\\s+to|issue)\\s*:?\\s*(?:#|https://github\\.com/'
        + escaped + '/issues/)([1-9][0-9]*)(?![0-9A-Za-z_/#-])',
        'gi',
    );
    const numbers = [];
    const seen = new Set();
    for (const line of visibleLines(body)) {
        for (const match of line.matchAll(pattern)) {
            const value = Number(match[1]);
            if (Number.isSafeInteger(value) && !seen.has(value)) {
                seen.add(value);
                numbers.push(value);
            }
        }
    }
    return numbers;
}

function parseTitleIssueHint(title) {
    const match = String(title ?? '').match(/(?:^|[^A-Za-z0-9_])#([1-9][0-9]*)(?![0-9A-Za-z_/#-])/);
    if (!match) return null;
    const value = Number(match[1]);
    return Number.isSafeInteger(value) ? value : null;
}

function parseMetadata(body, repo) {
    const fields = {};
    const findings = [];
    for (const line of visibleLines(body)) {
        const match = line.match(/^IssueSpec-([A-Za-z-]+):[ \t]*(.*?)\s*$/i);
        if (!match) continue;
        const key = match[1].toLowerCase();
        if (!FIELDS.includes(key)) findings.push('Unknown IssueSpec field: ' + key + '.');
        else if (Object.hasOwn(fields, key)) findings.push('Duplicate IssueSpec field: ' + key + '.');
        else fields[key] = match[2];
    }
    if (!['full', 'lightweight'].includes(fields.mode)) findings.push('Set IssueSpec-Mode to full or lightweight.');
    for (const field of ['reason', 'validation']) {
        if (!meaningful(fields[field])) findings.push('Fill IssueSpec-' + field + ' with the actual scope or verification.');
    }
    const phases = Object.fromEntries(PHASES.map(phase => [phase, issueNumber(fields[phase], repo)]));
    const ids = {};
    if (fields.mode === 'full') {
        for (const phase of PHASES) {
            if (!phases[phase]) findings.push('IssueSpec-' + phase + ' must reference an issue in this repository.');
        }
        if (new Set(Object.values(phases)).size !== PHASES.length) findings.push('Proposal, Design and Implement must be distinct issues.');
        for (const type of ['specs', 'tasks']) {
            const prefix = type === 'specs' ? 'SPEC' : 'TASK';
            ids[type] = (fields[type] ?? '').split(',').map(value => value.trim());
            if (ids[type].length > 100 || ids[type].some(id => !new RegExp('^' + prefix + '-[0-9]{3,}$').test(id))
                    || new Set(ids[type]).size !== ids[type].length) {
                findings.push('IssueSpec-' + type + ' must list distinct ' + prefix + ' IDs, separated by commas (maximum 100).');
            }
        }
    } else if (fields.mode === 'lightweight' && [...PHASES, 'specs', 'tasks'].some(field => Object.hasOwn(fields, field))) {
        findings.push('Remove artifact-reference fields for lightweight changes, or select full.');
    }
    return {fields, phases, ids, findings};
}

function documentationPath(path) {
    if (/^(?:\.github|\.agents|\.claude|issue-spec)\//.test(path) || /(?:^|\/)(?:AGENTS|CLAUDE)\.md$/i.test(path)) return false;
    return /(?:^|\/)docs\//.test(path) || /(?:^|\/)README[^/]*\.md$/i.test(path) || /^[^/]+\.md$/i.test(path);
}

function documentationOnlyDiff(files) {
    return files.length > 0 && files.every(file => documentationPath(file.filename)
        && (!file.previous_filename || documentationPath(file.previous_filename)));
}

function lightweightPath(path) {
    return documentationPath(path) || (!/^(?:\.github|\.agents|\.claude|issue-spec)\//.test(path) && /\/src\/test\//.test(path));
}

function lightweightDiff(files) {
    return files.length > 0 && files.every(file => lightweightPath(file.filename)
        && (!file.previous_filename || lightweightPath(file.previous_filename)));
}

function digest(value) {
    return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function prIdentity(pr) {
    return {head: pr.head.sha, base: pr.base.sha, branch: pr.base.ref, state: pr.state,
        body: pr.body ?? '', labels: pr.labels.map(label => label.name).sort()};
}

async function listAll(method, args, maxPages = 10) {
    const items = [];
    for (let page = 1; page <= maxPages; page++) {
        const {data} = await method({...args, per_page: 100, page});
        if (!Array.isArray(data)) throw new Error('Unexpected paginated API response.');
        items.push(...data);
        if (data.length < 100) return items;
    }
    throw new Error('API result exceeds the policy pagination bound; rerun after narrowing the change.');
}

function phaseIdentity(issue, phase, repo, expectedPredecessor) {
    if (issue.pull_request) throw new Error('The ' + phase + ' reference is a pull request, not an issue.');
    const lines = visibleLines(issue.body, true);
    const markers = lines.filter(line => /^\s*<!--\s*issue-spec:issue=/.test(line));
    const marker = markers[0]?.match(/^<!--\s*issue-spec:issue=(proposal|design|implement)\s+change=([^\s>]+)\s+version=1\s*-->$/);
    if (markers.length !== 1 || !marker || marker[1] !== phase) throw new Error('The ' + phase + ' issue needs one canonical version-1 phase marker.');
    if (expectedPredecessor) {
        const label = phase === 'design' ? 'Proposal' : 'Design';
        const links = visibleLines(issue.body).map(line => line.match(new RegExp('^\\s*-\\s*' + label + '\\s+Issue\\s*:\\s*(.*?)\\s*$', 'i'))).filter(Boolean);
        if (links.length !== 1 || issueNumber(links[0][1], repo) !== expectedPredecessor) {
            throw new Error('The ' + phase + ' issue must link the selected ' + label + ' predecessor.');
        }
    }
    return marker[2];
}

async function readPhases(github, repo, phases) {
    const inputs = [];
    for (const phase of PHASES) {
        const number = phases[phase];
        const {data: issue} = await github.rest.issues.get({...repo, issue_number: number});
        const previous = phase === 'design' ? phases.proposal : phase === 'implement' ? phases.design : null;
        const change = phaseIdentity(issue, phase, repo, previous);
        const comments = await listAll(github.rest.issues.listComments, {...repo, issue_number: number});
        inputs.push({number, change, body: issue.body, state: issue.state,
            comments: comments.map(comment => ({id: comment.id, body: comment.body, updated: comment.updated_at})).sort((a, b) => a.id - b.id)});
    }
    if (new Set(inputs.map(input => input.change)).size !== 1) throw new Error('The three phase issues belong to different changes.');
    return digest(inputs);
}

function resolveBotClassificationActor(comment, mode, commentsById) {
    const markers = visibleLines(comment.body, true)
        .map(line => line.match(/^<!--\s*issue-spec-classify:\s*comment_id=([1-9][0-9]*)\s+actor=([A-Za-z0-9-]+)\s*-->$/))
        .filter(Boolean);
    if (markers.length !== 1) return null;
    const source = commentsById.get(Number(markers[0][1]));
    const actor = markers[0][2];
    if (!source || source.user?.login?.toLowerCase() !== actor.toLowerCase()) return null;
    const matched = visibleLines(source.body).some(line => {
        const m = line.trim().match(/^\/classify[ \t]+(lightweight|full)[ \t]*$/i);
        return Boolean(m && m[1].toLowerCase() === mode);
    });
    return matched ? source.user.login : null;
}

async function hasMaintainerClassification(github, repo, pr) {
    const comments = await listAll(github.rest.issues.listComments, {...repo, issue_number: pr.number});
    const commentsById = new Map(comments.map(comment => [comment.id, comment]));
    const candidates = comments.map(comment => ({comment, decisions: visibleLines(comment.body)
        .map(line => line.match(/^IssueSpec-Classification: (lightweight|full) ([a-f0-9]{40})$/)).filter(Boolean)}))
        .filter(item => item.decisions.length === 1 && item.decisions[0][2] === pr.head.sha)
        .sort((a, b) => b.comment.id - a.comment.id);
    if (candidates.length > 50) throw new Error('Too many classification candidates; no policy verdict.');
    const permissions = new Map();
    for (const {comment, decisions} of candidates) {
        let actor = comment.user?.login;
        if (!actor) continue;
        if (actor === BOT_CLASSIFIER_LOGIN) {
            actor = resolveBotClassificationActor(comment, decisions[0][1], commentsById);
            if (!actor) continue;
        }
        if (!permissions.has(actor)) {
            const {data} = await github.rest.repos.getCollaboratorPermissionLevel({...repo, username: actor});
            permissions.set(actor, MAINTAINER_PERMISSIONS.includes(data.permission));
        }
        if (permissions.get(actor)) return decisions[0][1] === 'lightweight';
    }
    return false;
}

async function readLinkedIssues(github, repo, numbers) {
    const records = [];
    for (const number of numbers) {
        try {
            const {data: issue} = await github.rest.issues.get({...repo, issue_number: number});
            const labels = (issue.labels ?? []).map(label => typeof label === 'string' ? label : label.name).sort();
            records.push({number, exists: true, isPr: Boolean(issue.pull_request), state: issue.state,
                author: issue.user?.login ?? '', labels});
        } catch (error) {
            if (error.status === 404) {
                records.push({number, exists: false, isPr: false, state: 'missing', author: '', labels: []});
            } else {
                throw error;
            }
        }
    }
    return {records, snapshotDigest: digest(records)};
}

async function findConfirmActor(github, repo, issueNumberValue) {
    if (typeof github.rest.issues.listEvents !== 'function') return null;
    const events = await listAll(github.rest.issues.listEvents, {...repo, issue_number: issueNumberValue});
    for (let i = events.length - 1; i >= 0; i--) {
        const event = events[i];
        if (event.event === 'labeled' && event.label?.name === CONFIRM_LABEL) {
            return event.actor?.login ?? null;
        }
    }
    return null;
}

async function evaluateIssueGate(github, repo, pr, files, metadata) {
    const author = pr.user?.login ?? '';
    if (BOT_AUTHORS.has(author)) {
        return {status: 'exempt', reason: 'Automated dependency PR is exempt from the confirmed-issue gate.', findings: []};
    }
    if (documentationOnlyDiff(files)) {
        return {status: 'exempt', reason: 'Documentation-only change is exempt from the confirmed-issue gate.', findings: []};
    }
    if (pr.labels.some(label => label.name === EXEMPT_LABEL)) {
        return {status: 'exempt', reason: 'PR carries the ' + EXEMPT_LABEL + ' label.', findings: []};
    }
    if (metadata.fields.mode === 'full') {
        return {status: 'exempt', reason: 'Full IssueSpec planning uses the confirmed SPEC gate.', findings: []};
    }

    const linked = parseLinkedIssues(pr.body, repo);
    const titleHint = parseTitleIssueHint(pr.title);
    if (linked.length === 0) {
        const hint = titleHint
            ? ' Detected #' + titleHint + ' in the PR title only; add `Fixes #' + titleHint + '` or `Related to #' + titleHint + '` to the PR description.'
            : '';
        return {
            status: 'missing',
            linked: [],
            titleHint,
            findings: ['Link an open issue confirmed with the `' + CONFIRM_LABEL + '` label in the PR description (for example, `Fixes #123` or `Related to #123`).' + hint],
        };
    }
    if (linked.length > MAX_LINKED_ISSUES) {
        return {
            status: 'unconfirmed',
            linked,
            findings: ['PR links more than ' + MAX_LINKED_ISSUES + ' issues; narrow the PR references to the directly relevant issue(s).'],
        };
    }

    const {records, snapshotDigest} = await readLinkedIssues(github, repo, linked);
    const rejectedReasons = [];
    for (const record of records) {
        if (!record.exists) {
            rejectedReasons.push('Issue #' + record.number + ' does not exist in this repository.');
            continue;
        }
        if (record.isPr) {
            rejectedReasons.push('#' + record.number + ' is a pull request, not an issue.');
            continue;
        }
        if (record.state !== 'open') {
            rejectedReasons.push('Issue #' + record.number + ' is closed; link an open confirmed issue.');
            continue;
        }
        const blocked = record.labels.filter(label => REJECT_LABELS.has(label));
        if (blocked.length > 0) {
            rejectedReasons.push('Issue #' + record.number + ' carries non-confirmable label(s): ' + blocked.join(', ') + '.');
            continue;
        }
        if (!record.labels.includes(CONFIRM_LABEL)) {
            rejectedReasons.push('Issue #' + record.number + ' does not carry the `' + CONFIRM_LABEL + '` label yet.');
            continue;
        }

        const selfAuthored = Boolean(author && record.author && author.toLowerCase() === record.author.toLowerCase());
        const confirmedBy = selfAuthored ? await findConfirmActor(github, repo, record.number) : null;
        return {
            status: 'confirmed',
            linked,
            acceptedIssue: record.number,
            selfAuthored,
            confirmedBy,
            digest: snapshotDigest,
            findings: [],
        };
    }

    return {
        status: 'unconfirmed',
        linked,
        digest: snapshotDigest,
        findings: rejectedReasons,
    };
}

function formatIssueGateComment(evaluation) {
    if (evaluation.status === 'confirmed' || evaluation.status === 'exempt') {
        return [
            ISSUE_GATE_COMMENT_MARKER,
            'Confirmed issue requirement satisfied; the `' + NEEDS_ISSUE_LABEL + '` label has been removed.',
        ].join('\n');
    }
    const instructions = evaluation.status === 'missing'
        ? [
            '1. Open or find an issue describing the problem and wait for a maintainer (triage+) to confirm it with the `' + CONFIRM_LABEL + '` label (or `/confirm`).',
            '2. Link the open issue in this PR description using `Fixes #<number>` or `Related to #<number>`.',
        ]
        : [
            '- Ask a maintainer (triage+) to confirm the linked open issue by adding the `' + CONFIRM_LABEL + '` label or commenting `/confirm` on the issue, or link another open issue that is already confirmed.',
        ];
    return [
        ISSUE_GATE_COMMENT_MARKER,
        'This pull request requires a linked, maintainer-confirmed open issue before it can pass the `' + CHECK_NAME + '` check.',
        '',
        '**What is missing**',
        ...evaluation.findings.map(finding => '- ' + finding),
        '',
        '**How to resolve**',
        ...instructions,
        '',
        'This PR has been labeled `' + NEEDS_ISSUE_LABEL + '` and will update automatically once satisfied. PRs carrying `' + NEEDS_ISSUE_LABEL + '` without updates for ' + STALE_CLOSE_DAYS + ' days may be automatically closed (add `hold` to pause auto-closing).',
    ].join('\n');
}

async function syncNeedsIssue({github, context, core, number}) {
    if (!Number.isSafeInteger(number) || number <= 0) throw new Error('Invalid pull request number.');
    const {data: pr} = await github.rest.pulls.get({...context.repo, pull_number: number});
    if (pr.state !== 'open' || pr.base.ref !== BASE_BRANCH) {
        core.info('Skipping needs-issue triage for a closed PR or another target branch.');
        return {skipped: true};
    }
    if (pr.changed_files >= 3000) {
        core.warning('Skipping needs-issue triage because PR file listing reaches GitHub bounds.');
        return {skipped: true};
    }
    const files = await listAll(github.rest.pulls.listFiles, {...context.repo, pull_number: number}, 30);
    if (files.length !== pr.changed_files) {
        core.warning('Skipping needs-issue triage because PR file listing is incomplete.');
        return {skipped: true};
    }
    const metadata = parseMetadata(pr.body, context.repo);
    const evaluation = await evaluateIssueGate(github, context.repo, pr, files, metadata);
    const hasNeedsIssue = pr.labels.some(label => label.name === NEEDS_ISSUE_LABEL);
    const comments = await listAll(github.rest.issues.listComments, {...context.repo, issue_number: number});
    const existing = comments.find(comment => String(comment.body ?? '').includes(ISSUE_GATE_COMMENT_MARKER));
    const needsAttention = evaluation.status === 'missing' || evaluation.status === 'unconfirmed';

    if (needsAttention) {
        if (!hasNeedsIssue) {
            await github.rest.issues.addLabels({...context.repo, issue_number: number, labels: [NEEDS_ISSUE_LABEL]});
        }
        const body = formatIssueGateComment(evaluation);
        if (existing) {
            if (existing.body !== body) {
                await github.rest.issues.updateComment({...context.repo, comment_id: existing.id, body});
            }
        } else {
            await github.rest.issues.createComment({...context.repo, issue_number: number, body});
        }
        return {status: evaluation.status, labeled: true};
    }

    if (hasNeedsIssue) {
        try {
            await github.rest.issues.removeLabel({...context.repo, issue_number: number, name: NEEDS_ISSUE_LABEL});
        } catch (error) {
            if (error.status !== 404) throw error;
        }
    }
    if (existing) {
        const resolvedBody = formatIssueGateComment(evaluation);
        if (existing.body !== resolvedBody) {
            await github.rest.issues.updateComment({...context.repo, comment_id: existing.id, body: resolvedBody});
        }
    }
    return {status: evaluation.status, labeled: false};
}

function isRelevantIssueLabelEvent(payload) {
    const action = payload.action;
    if (action === 'labeled' || action === 'unlabeled') {
        const changed = payload.label?.name;
        return changed === CONFIRM_LABEL || REJECT_LABELS.has(changed);
    }
    if (action === 'closed' || action === 'reopened') {
        const labels = (payload.issue?.labels ?? []).map(label => typeof label === 'string' ? label : label.name);
        return labels.some(label => label === CONFIRM_LABEL || REJECT_LABELS.has(label));
    }
    return false;
}

async function discover({github, context, core}) {
    let numbers = [];
    if (context.eventName === 'workflow_run') {
        const run = context.payload.workflow_run;
        if (run.event === 'pull_request' && run.path === '.github/workflows/issue-spec-pr-update.yml') {
            // GitHub can omit pull_requests for fork runs. Resolve only the live PR
            // for this exact head; a delayed run must not select a newer revision.
            const source = run.head_repository;
            if (!Number.isSafeInteger(source?.id) || !source.owner?.login || !run.head_branch || !/^[a-f0-9]{40}$/.test(run.head_sha)) {
                throw new Error('Missing workflow run head identity.');
            }
            const pulls = await listAll(github.rest.pulls.list, {...context.repo, state: 'open', base: BASE_BRANCH,
                head: source.owner.login + ':' + run.head_branch}, 20);
            numbers = pulls.filter(pr => pr.head.repo?.id === source.id
                && pr.head.ref === run.head_branch && pr.head.sha === run.head_sha).map(pr => pr.number);
        }
    } else if (context.eventName === 'workflow_dispatch') {
        const number = Number(context.payload.inputs?.pull_request);
        if (!Number.isSafeInteger(number) || number <= 0) throw new Error('A positive pull_request number is required.');
        numbers = [number];
    } else if (context.payload.issue?.pull_request) {
        const body = (context.payload.comment?.body ?? '') + '\n' + (context.payload.changes?.body?.from ?? '');
        if (/IssueSpec-Classification:/i.test(body) || /(?:^|\n)\s*\/classify\b/i.test(body)) {
            numbers = [context.payload.issue.number];
        }
    } else if (context.payload.issue) {
        // Ordinary repository conversations do not cause a scan of every PR.
        const body = (context.payload.issue.body ?? '') + '\n' + (context.payload.changes?.body?.from ?? '');
        const isPhaseIssue = /<!--\s*issue-spec:issue=/.test(body);
        const isConfirmationChange = context.eventName === 'issues' && isRelevantIssueLabelEvent(context.payload);
        if (isPhaseIssue || isConfirmationChange) {
            const pulls = await listAll(github.rest.pulls.list, {...context.repo, state: 'open', base: BASE_BRANCH}, 20);
            const targetIssue = context.payload.issue.number;
            const matched = new Set();
            for (const pr of pulls) {
                if (isPhaseIssue && Object.values(parseMetadata(pr.body, context.repo).phases).includes(targetIssue)) {
                    matched.add(pr.number);
                }
                if (isConfirmationChange && parseLinkedIssues(pr.body, context.repo).includes(targetIssue)) {
                    matched.add(pr.number);
                }
            }
            numbers = [...matched];
        }
    }
    if (numbers.length > 200) throw new Error('More than 200 affected PRs; use manual dispatch for bounded review.');
    core.setOutput('pull_requests', JSON.stringify(numbers));
    core.setOutput('has_targets', numbers.length > 0 ? 'true' : 'false');
    return numbers;
}

function statePath(directory, number) {
    if (!Number.isSafeInteger(number) || number <= 0) throw new Error('Invalid pull request number.');
    return join(directory, 'issue-spec-policy-' + number + '.json');
}

async function prepare({github, context, core, directory, number, mode = POLICY_MODE}) {
    if (!['observe', 'enforce'].includes(mode)) throw new Error('Unknown policy mode.');
    const path = statePath(directory, number);
    const {data: pr} = await github.rest.pulls.get({...context.repo, pull_number: number});
    if (pr.state !== 'open' || pr.base.ref !== BASE_BRANCH) {
        core.info('No policy evaluation for a closed PR or another target branch.');
        return;
    }
    const metadata = parseMetadata(pr.body, context.repo);
    const state = {number, mode, pr: prIdentity(pr), metadata, findings: [...metadata.findings], incomplete: false};
    const {data: check} = await github.rest.checks.create({...context.repo, name: CHECK_NAME, head_sha: pr.head.sha,
        status: 'in_progress', external_id: 'issue-spec-pr-' + number,
        output: {title: 'Reading IssueSpec policy inputs', summary: 'Mode: ' + mode + '. This check does not approve or merge a PR.'}});
    state.checkId = check.id;
    try {
        if (pr.changed_files >= 3000) throw new Error('The PR reaches GitHub file-list bounds; classify it manually after splitting the change.');
        const files = await listAll(github.rest.pulls.listFiles, {...context.repo, pull_number: number}, 30);
        if (files.length !== pr.changed_files) throw new Error('The changed-file listing is incomplete.');
        const required = pr.labels.some(label => label.name === 'issuespec:required');
        state.issueGate = await evaluateIssueGate(github, context.repo, pr, files, metadata);
        if (state.issueGate.findings.length > 0) {
            state.findings.push(...state.issueGate.findings);
        }
        state.needsClassification = metadata.fields.mode === 'lightweight' && !lightweightDiff(files) && !required;
        if (metadata.fields.mode === 'lightweight' && (required
                || (state.needsClassification && !await hasMaintainerClassification(github, context.repo, pr)))) {
            state.findings.push('Use full planning, or obtain maintainer classification for a behavior-preserving fix; issuespec:required always wins.');
        }
        if (metadata.fields.mode === 'full' && metadata.findings.length === 0) {
            state.specDigest = await readPhases(github, context.repo, metadata.phases);
        }
    } catch (error) {
        state.incomplete = true;
        state.findings.push(error.status ? 'GitHub input lookup failed (HTTP ' + error.status + '); no policy verdict.' : error.message);
    }
    writeFileSync(path, JSON.stringify(state), {mode: 0o600});
    core.setOutput('prepared', 'true');
    core.setOutput('needs_cli', state.specDigest && state.findings.length === 0 ? 'true' : 'false');
    core.setOutput('tool_revision', TOOL_REVISION);
    return state;
}

async function runTool(binary, args) {
    try {
        const {stdout} = await exec(binary, ['--profile', 'github', ...args], {timeout: 120000, maxBuffer: 2 * 1024 * 1024});
        return {code: 0, data: JSON.parse(stdout)};
    } catch (error) {
        if (Number.isInteger(error.code) && error.stdout) {
            try { return {code: error.code, data: JSON.parse(error.stdout)}; } catch { /* Report an invalid CLI response below. */ }
        }
        throw new Error('The pinned IssueSpec CLI failed, timed out, or returned invalid JSON; no policy verdict.');
    }
}

function validateArtifacts(metadata, status, artifacts) {
    const findings = [];
    if (status.ok !== true) findings.push('IssueSpec implement planning gate is not satisfied; inspect issue-spec status for blockers.');
    const selected = new Map();
    for (const artifact of artifacts) {
        if (selected.has(artifact.id)) findings.push('Duplicate active artifact: ' + artifact.id + '.');
        selected.set(artifact.id, artifact);
    }
    for (const id of metadata.ids.specs) {
        const artifact = selected.get(id);
        if (!artifact || artifact.type !== 'SPEC' || artifact.status !== 'confirmed') findings.push(id + ' is not an active confirmed SPEC.');
    }
    for (const id of metadata.ids.tasks) {
        const artifact = selected.get(id);
        if (!artifact || artifact.type !== 'TASK' || !['ready', 'in-progress', 'done'].includes(artifact.status)) {
            findings.push(id + ' is not an active ready/in-progress/done TASK.');
        }
    }
    const edges = status.relationships?.edges;
    if (!Array.isArray(edges)) findings.push('The pinned CLI did not return a relationship index.');
    else for (const spec of metadata.ids.specs) {
        if (!edges.some(edge => edge.kind === 'task-covers-spec' && metadata.ids.tasks.includes(edge.owner?.id) && edge.target?.id === spec)) {
            findings.push(spec + ' is not covered by a selected TASK.');
        }
    }
    return findings;
}

function formatIssueGateSummary(issueGate, prAuthor) {
    if (!issueGate) return null;
    if (issueGate.status === 'exempt') return 'Confirmed-issue gate: exempt (' + issueGate.reason + ')';
    if (issueGate.status === 'confirmed') {
        if (issueGate.selfAuthored) {
            const actor = issueGate.confirmedBy ? '@' + issueGate.confirmedBy : 'unknown';
            const sameAuthor = issueGate.confirmedBy && prAuthor
                && issueGate.confirmedBy.toLowerCase() === prAuthor.toLowerCase();
            return sameAuthor
                ? 'Confirmed issue: #' + issueGate.acceptedIssue + ' (self-authored issue confirmed by ' + actor + ' — same as PR author; reviewer must independently verify).'
                : 'Confirmed issue: #' + issueGate.acceptedIssue + ' (self-authored issue confirmed by ' + actor + ').';
        }
        return 'Confirmed issue: #' + issueGate.acceptedIssue + '.';
    }
    return 'Confirmed-issue gate: ' + issueGate.status + '.';
}

async function finish({github, context, core, directory, number, binary, tool = runTool}) {
    const state = JSON.parse(readFileSync(statePath(directory, number), 'utf8'));
    const {metadata} = state;
    let prAuthor = '';
    try {
        if (state.specDigest && state.findings.length === 0) {
            const repo = context.repo.owner + '/' + context.repo.repo;
            const config = await tool(binary, ['workflow', 'validate', '--repo', repo, '--json']);
            if (config.code !== 0 || config.data.ok !== true) throw new Error('IssueSpec project configuration validation failed.');
            const phases = PHASES.flatMap(phase => ['--' + phase, String(metadata.phases[phase])]);
            const status = await tool(binary, ['status', '--repo', repo, ...phases, '--gate', 'implement', '--json']);
            if (status.code > 1 || typeof status.data.ok !== 'boolean') throw new Error('IssueSpec planning output is incomplete.');
            const artifacts = [];
            for (const phase of PHASES) {
                const result = await tool(binary, ['comment', 'list', '--repo', repo, '--issue', String(metadata.phases[phase]),
                    '--active-only', '--include-all-links', '--json']);
                if (result.code !== 0 || result.data.ok !== true || !Array.isArray(result.data.comments)) {
                    throw new Error('IssueSpec artifact lookup failed.');
                }
                artifacts.push(...result.data.comments);
            }
            state.findings.push(...validateArtifacts(metadata, status.data, artifacts));
        }
        const {data: current} = await github.rest.pulls.get({...context.repo, pull_number: number});
        prAuthor = current.user?.login ?? '';
        if (digest(prIdentity(current)) !== digest(state.pr)) throw new Error('PR head, body, labels or base changed during validation; rerun.');
        if (state.issueGate?.digest) {
            const {snapshotDigest} = await readLinkedIssues(github, context.repo, state.issueGate.linked);
            if (snapshotDigest !== state.issueGate.digest) {
                throw new Error('Linked issue state or labels changed during validation; rerun.');
            }
        }
        if (state.needsClassification && !await hasMaintainerClassification(github, context.repo, current)) {
            throw new Error('Current-head maintainer classification is absent or revoked; use full planning or request classification.');
        }
        if (state.specDigest && await readPhases(github, context.repo, metadata.phases) !== state.specDigest) {
            throw new Error('IssueSpec inputs changed during validation; rerun.');
        }
    } catch (error) {
        state.incomplete = true;
        state.findings.push(error.status ? 'GitHub validation lookup failed (HTTP ' + error.status + '); rerun.' : error.message);
    }
    const valid = !state.incomplete && state.findings.length === 0;
    const conclusion = valid ? 'success' : state.mode === 'observe' ? 'neutral' : 'failure';
    const title = valid ? 'Planning policy satisfied' : state.mode === 'observe' ? 'Advisory: policy needs attention' : 'Planning policy not satisfied';
    const issueLine = formatIssueGateSummary(state.issueGate, prAuthor);
    const summary = [
        'Mode: ' + state.mode + '. Candidate: `' + state.pr.head + '`.',
        'IssueSpec revision: `' + TOOL_REVISION + '`.',
        state.specDigest ? 'Observed specification digest: `' + state.specDigest + '`.' : 'No full specification snapshot was validated.',
        ...(issueLine ? [issueLine] : []),
        '',
        ...(state.findings.length ? state.findings.map(finding => '- ' + finding) : ['Selected planning metadata passed.']),
        '',
        'This is not a test result, independent review, approval or merge-readiness receipt.',
        'See issue-spec/project/workflow.md for scope, examples and manual rerun instructions.',
    ].join('\n');
    await github.rest.checks.update({...context.repo, check_run_id: state.checkId, status: 'completed',
        conclusion, output: {title, summary}});
    await core.summary.addHeading('IssueSpec policy #' + number + ' — ' + title).addRaw(summary).write();
    return {conclusion, findings: state.findings, incomplete: state.incomplete};
}

module.exports = {TOOL_REVISION, POLICY_MODE, CONFIRM_LABEL, NEEDS_ISSUE_LABEL, EXEMPT_LABEL, REJECT_LABELS,
    ISSUE_GATE_COMMENT_MARKER, parseMetadata, parseLinkedIssues, parseTitleIssueHint, issueNumber,
    documentationOnlyDiff, lightweightDiff, phaseIdentity, validateArtifacts, evaluateIssueGate,
    syncNeedsIssue, discover, prepare, finish, runTool};
