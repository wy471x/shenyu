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

import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {test} from 'node:test';

const require = createRequire(import.meta.url);
const confirmCommands = require('./issue-confirm-commands.cjs');
const repo = {owner: 'apache', repo: 'shenyu'};

function fixture(body, options = {}) {
    const calls = [];
    const context = {
        repo,
        payload: {
            action: options.action ?? 'created',
            issue: {number: options.issueNumber ?? 501, ...(options.isPr ? {pull_request: {}} : {})},
            comment: {id: 77, body, user: {login: options.user ?? 'triager'}},
        },
    };
    const github = {
        rest: {
            repos: {
                getCollaboratorPermissionLevel: async args => {
                    calls.push({name: 'permission', args});
                    return {data: {permission: options.permission ?? 'triage'}};
                },
            },
            issues: {
                addLabels: async args => {
                    calls.push({name: 'add-labels', args});
                    return {data: []};
                },
                removeLabel: async args => {
                    calls.push({name: 'remove-label', args});
                    if (options.missingLabel) {
                        throw Object.assign(new Error('Not Found'), {status: 404});
                    }
                    return {data: {}};
                },
            },
            pulls: {
                list: async args => {
                    calls.push({name: 'list-pulls', args});
                    return {data: options.pulls ?? []};
                },
            },
            reactions: {
                createForIssueComment: async args => {
                    calls.push({name: 'reaction', args});
                    return {data: {}};
                },
            },
            actions: {
                createWorkflowDispatch: async args => {
                    calls.push({name: 'dispatch', args});
                    return {data: {}};
                },
            },
        },
    };
    const core = {info: () => {}, warning: () => {}};
    return {calls, context, github, core};
}

test('parses /confirm and /unconfirm outside code fences only', () => {
    assert.deepEqual(confirmCommands.parseIssueCommands([
        'Reproduced on master.',
        '/confirm',
        '```',
        '/unconfirm',
        '```',
        '/confirm extra-arg',
    ].join('\n')), ['confirm']);
});

for (const permission of ['triage', 'write', 'maintain', 'admin']) {
    test(`/confirm succeeds for ${permission} actors and dispatches linked open PRs`, async () => {
        const f = fixture('/confirm', {
            permission,
            pulls: [
                {number: 901, body: 'Fixes #501\nIssueSpec-Mode: lightweight'},
                {number: 902, body: 'Related to https://github.com/apache/shenyu/issues/501'},
                {number: 903, body: 'Fixes #999'},
            ],
        });
        const result = await confirmCommands.run(f);
        assert.deepEqual(result.executed, ['confirm']);
        assert.deepEqual(result.dispatched, [901, 902]);
        assert.deepEqual(f.calls.find(c => c.name === 'add-labels').args.labels, ['status: accepted']);
        assert.equal(f.calls.filter(c => c.name === 'dispatch').length, 2);
        assert.equal(f.calls.find(c => c.name === 'dispatch').args.workflow_id, 'issue-spec-policy.yml');
        assert.equal(f.calls.find(c => c.name === 'dispatch').args.ref, 'master');
        assert.equal(f.calls.filter(c => c.name === 'reaction').length, 1);
    });
}

for (const permission of ['read', 'none']) {
    test(`/confirm ignores unauthorized ${permission} actors`, async () => {
        const f = fixture('/confirm', {permission});
        const result = await confirmCommands.run(f);
        assert.equal(result.unauthorized, true);
        assert.deepEqual(result.executed, []);
        assert.equal(f.calls.filter(c => c.name === 'add-labels' || c.name === 'reaction').length, 0);
    });
}

test('/unconfirm removes status: accepted cleanly even when already absent', async () => {
    const f = fixture('/unconfirm', {
        permission: 'write',
        missingLabel: true,
        pulls: [{number: 910, body: 'Fixes #501'}],
    });
    const result = await confirmCommands.run(f);
    assert.deepEqual(result.executed, ['unconfirm']);
    assert.deepEqual(result.dispatched, [910]);
    assert.equal(f.calls.find(c => c.name === 'remove-label').args.name, 'status: accepted');
});

test('ignores pull request comments and edited comments', async () => {
    for (const options of [{isPr: true}, {action: 'edited'}]) {
        const f = fixture('/confirm', options);
        const result = await confirmCommands.run(f);
        assert.deepEqual(result.executed, []);
        assert.equal(f.calls.length, 0);
    }
});
