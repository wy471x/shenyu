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

const {CONFIRM_LABEL, parseLinkedIssues} = require('./issue-spec-policy.cjs');

const TRIAGE_PERMISSIONS = ['triage', 'write', 'maintain', 'admin'];
const BASE_BRANCH = 'master';
const POLICY_WORKFLOW_FILE = 'issue-spec-policy.yml';
const MAX_DISPATCH_PRS = 20;

function parseIssueCommands(body) {
    const commands = [];
    let inCodeBlock = false;
    for (const rawLine of String(body ?? '').split(/\r?\n/)) {
        const line = rawLine.trim();
        if (line.startsWith('```') || line.startsWith('~~~')) {
            inCodeBlock = !inCodeBlock;
            continue;
        }
        if (inCodeBlock || !line.startsWith('/')) {
            continue;
        }
        const match = line.match(/^\/(confirm|unconfirm)[ \t]*$/i);
        if (match) {
            commands.push(match[1].toLowerCase());
        }
    }
    return commands;
}

async function listAllPulls(github, repo) {
    const items = [];
    for (let page = 1; page <= 20; page++) {
        const {data} = await github.rest.pulls.list({...repo, state: 'open', base: BASE_BRANCH, per_page: 100, page});
        if (!Array.isArray(data)) throw new Error('Unexpected paginated API response.');
        items.push(...data);
        if (data.length < 100) return items;
    }
    return items;
}

async function dispatchLinkedPullRequests({context, github, core}, issueNumber) {
    const pulls = await listAllPulls(github, context.repo);
    const affected = pulls
        .filter(pr => parseLinkedIssues(pr.body, context.repo).includes(issueNumber))
        .map(pr => pr.number);
    const bounded = affected.slice(0, MAX_DISPATCH_PRS);
    if (affected.length > MAX_DISPATCH_PRS) {
        core.warning(`Issue #${issueNumber} is linked by ${affected.length} open PRs; dispatching only the first ${MAX_DISPATCH_PRS}.`);
    }
    const dispatched = [];
    for (const prNumber of bounded) {
        await github.rest.actions.createWorkflowDispatch({
            ...context.repo,
            workflow_id: POLICY_WORKFLOW_FILE,
            ref: BASE_BRANCH,
            inputs: {pull_request: String(prNumber)},
        });
        dispatched.push(prNumber);
    }
    return dispatched;
}

async function run({context, github, core}) {
    const {action, issue, comment} = context.payload ?? {};
    if (action !== 'created' || !issue || issue.pull_request || !comment) {
        return {executed: []};
    }
    const commands = parseIssueCommands(comment.body);
    if (!commands.length) {
        return {executed: []};
    }
    const actor = comment.user?.login;
    if (!actor) {
        return {executed: []};
    }
    const {data: access} = await github.rest.repos.getCollaboratorPermissionLevel({
        ...context.repo,
        username: actor,
    });
    if (!TRIAGE_PERMISSIONS.includes(access.permission)) {
        core.info(`Ignoring issue confirmation command from @${actor} (permission: ${access.permission}).`);
        return {executed: [], unauthorized: true};
    }

    const executed = [];
    for (const command of commands) {
        if (command === 'confirm') {
            await github.rest.issues.addLabels({
                ...context.repo,
                issue_number: issue.number,
                labels: [CONFIRM_LABEL],
            });
            executed.push('confirm');
        } else if (command === 'unconfirm') {
            try {
                await github.rest.issues.removeLabel({
                    ...context.repo,
                    issue_number: issue.number,
                    name: CONFIRM_LABEL,
                });
            } catch (error) {
                if (error.status !== 404) throw error;
            }
            executed.push('unconfirm');
        }
    }

    await github.rest.reactions.createForIssueComment({
        ...context.repo,
        comment_id: comment.id,
        content: 'rocket',
    });

    // GITHUB_TOKEN label mutations do not trigger downstream `issues: labeled` workflows,
    // so dispatch policy re-evaluation explicitly for open PRs referencing this issue.
    const dispatched = await dispatchLinkedPullRequests({context, github, core}, issue.number);
    return {executed, dispatched};
}

module.exports = {TRIAGE_PERMISSIONS, parseIssueCommands, run};
