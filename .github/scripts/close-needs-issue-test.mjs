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
const sweeper = require('./close-needs-issue.cjs');
const repo = {owner: 'apache', repo: 'shenyu'};
const NOW = Date.parse('2026-12-20T02:00:00Z');
const DAY = 24 * 60 * 60 * 1000;

function isoDaysAgo(days) {
    return new Date(NOW - days * DAY).toISOString();
}

function fixture(entries) {
    const calls = [];
    const summaries = [];
    const byNumber = new Map(entries.map(entry => [entry.number, entry]));
    const github = {
        rest: {
            issues: {
                listForRepo: async args => {
                    calls.push({name: 'list-issues', args});
                    return {
                        data: entries.map(entry => ({
                            number: entry.number,
                            ...(entry.isIssueOnly ? {} : {pull_request: {}}),
                        })),
                    };
                },
                listEvents: async args => {
                    calls.push({name: 'list-events', args});
                    return {data: byNumber.get(args.issue_number)?.events ?? []};
                },
                createComment: async args => {
                    calls.push({name: 'comment', args});
                    return {data: {id: 1}};
                },
            },
            pulls: {
                get: async args => {
                    calls.push({name: 'get-pr', args});
                    const entry = byNumber.get(args.pull_number);
                    return {
                        data: {
                            number: entry.number,
                            state: entry.state ?? 'open',
                            base: {ref: entry.base ?? 'master'},
                            labels: (entry.labels ?? ['needs-issue']).map(name => ({name})),
                            updated_at: entry.updated_at ?? isoDaysAgo(20),
                        },
                    };
                },
                update: async args => {
                    calls.push({name: 'close-pr', args});
                    return {data: {}};
                },
            },
        },
    };
    const core = {
        info: () => {},
        warning: () => {},
        summary: {
            addHeading() { return this; },
            addRaw(text) { summaries.push(text); return this; },
            async write() {},
        },
    };
    return {calls, summaries, github, core, context: {repo}};
}

test('parses dry_run and stale_days inputs strictly', () => {
    assert.equal(sweeper.parseDryRun(undefined), true);
    assert.equal(sweeper.parseDryRun('true'), true);
    assert.equal(sweeper.parseDryRun('false'), false);
    assert.equal(sweeper.parseDryRun(false), false);
    assert.throws(() => sweeper.parseDryRun('yes'), /dry_run/);

    assert.equal(sweeper.parseStaleDays(undefined), 14);
    assert.equal(sweeper.parseStaleDays('7'), 7);
    assert.throws(() => sweeper.parseStaleDays('0'), /stale_days/);
    assert.throws(() => sweeper.parseStaleDays('abc'), /stale_days/);
});

test('dry-run reports stale candidates without commenting or closing PRs', async () => {
    const f = fixture([
        {
            number: 10,
            updated_at: isoDaysAgo(16),
            events: [{event: 'labeled', label: {name: 'needs-issue'}, created_at: isoDaysAgo(15)}],
        },
        {
            number: 11,
            updated_at: isoDaysAgo(5),
            events: [{event: 'labeled', label: {name: 'needs-issue'}, created_at: isoDaysAgo(20)}],
        },
    ]);
    const result = await sweeper.run({...f, dryRun: true, staleDays: 14, now: NOW});
    assert.equal(result.dryRun, true);
    assert.deepEqual(result.dryRunCandidates, [10]);
    assert.deepEqual(result.closed, []);
    assert.equal(f.calls.filter(c => c.name === 'comment' || c.name === 'close-pr').length, 0);
    assert.match(f.summaries[0], /Mode: dry-run/);
    assert.match(f.summaries[0], /#10/);
});

test('enforce mode closes only stale needs-issue PRs targeting master and respects hold and exemptions', async () => {
    const f = fixture([
        {
            number: 20,
            updated_at: isoDaysAgo(15),
            events: [{event: 'labeled', label: {name: 'needs-issue'}, created_at: isoDaysAgo(15)}],
        },
        {
            number: 21,
            labels: ['needs-issue', 'hold'],
            updated_at: isoDaysAgo(30),
            events: [{event: 'labeled', label: {name: 'needs-issue'}, created_at: isoDaysAgo(30)}],
        },
        {
            number: 22,
            labels: ['needs-issue', 'issue:exempt'],
            updated_at: isoDaysAgo(30),
            events: [{event: 'labeled', label: {name: 'needs-issue'}, created_at: isoDaysAgo(30)}],
        },
        {
            number: 23,
            base: 'release-2.7',
            updated_at: isoDaysAgo(30),
            events: [{event: 'labeled', label: {name: 'needs-issue'}, created_at: isoDaysAgo(30)}],
        },
        {
            number: 24,
            updated_at: isoDaysAgo(30),
            events: [{event: 'labeled', label: {name: 'needs-issue'}, created_at: isoDaysAgo(2)}],
        },
        {
            number: 25,
            isIssueOnly: true,
        },
        {
            number: 26,
            updated_at: isoDaysAgo(20),
            events: [],
        },
    ]);
    const result = await sweeper.run({...f, dryRun: false, staleDays: 14, now: NOW});
    assert.deepEqual(result.closed, [20]);
    assert.equal(f.calls.filter(c => c.name === 'comment').length, 1);
    assert.equal(f.calls.filter(c => c.name === 'close-pr').length, 1);
    assert.equal(f.calls.find(c => c.name === 'close-pr').args.pull_number, 20);
    assert.equal(f.calls.find(c => c.name === 'close-pr').args.state, 'closed');
    assert.match(f.calls.find(c => c.name === 'comment').args.body, /status: accepted/);
});
