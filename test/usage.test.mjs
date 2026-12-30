import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import register from '../index.ts';

const theme = {
	fg: (_, text) => text, bg: (_, text) => text, style: (_, text) => text,
	symbols: { box: { topLeft: '╭', topRight: '╮', bottomLeft: '╰', bottomRight: '╯', horizontal: '─', vertical: '│', teeRight: '├', teeLeft: '┤' } },
};

function fixture(t) {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ccusage-'));
	const prev = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = home;
	t.after(() => {
		if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prev;
		fs.rmSync(home, { recursive: true, force: true });
	});
	const file = path.join(home, 'sessions', 'project', 'session.jsonl');
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const branch = [];
	const events = {};
	let command, message, renderer, card, placement;
	const notifications = [];
	const ctx = {
		hasUI: true,
		sessionManager: { getSessionFile: () => file, getBranch: () => branch },
		ui: {
			setWidget(_, factory, opts) { card = factory?.(null, theme); placement = opts?.placement; },
			notify(text) { notifications.push(text); },
		},
	};
	function load() {
		card = placement = undefined;
		register({
			on(name, fn) { events[name] = fn; },
			registerCommand(_, c) { command = c; },
			registerMessageRenderer(_, fn) { renderer = fn; },
			sendMessage(msg) { message = msg; },
		});
	}
	load();
	return {
		home, file, branch, ctx, notifications, load,
		event: (name, e = {}) => events[name](e, ctx),
		widget: () => card?.render(96).join('\n'),
		placement: () => placement,
		async run(args = '') { message = undefined; await command.handler(args, ctx); return message?.details; },
		text: () => renderer(message, {}, theme).render(96).join('\n'),
		plain: () => message.content,
	};
}

function usage(id, responseId, cost, timestamp = Date.now()) {
	return { type: 'message', id, timestamp: new Date(timestamp).toISOString(), message: {
		role: 'assistant', model: 'model', responseId, timestamp,
		usage: { input: 10, output: 3, cacheRead: 90, cacheWrite: 0, cost },
	} };
}

function upstream(responseId, reported = 'model') {
	return { type: 'custom', customType: 'upstream-model', timestamp: new Date().toISOString(), data: { responseId, requested: 'model', reported } };
}

function lines(...records) {
	return records.map(record => JSON.stringify(record)).join('\n') + '\n';
}

test('disk, pending branch and repeated captures count once across every view', async t => {
	const f = fixture(t);
	const first = usage('a', 'resp', 2);
	const other = usage('b', undefined, 3);
	fs.writeFileSync(f.file, lines(first, other, upstream('resp'), upstream('resp')));
	fs.writeFileSync(f.file + '.jsonl', lines(first, other));
	f.branch.push(first, other, usage('c', 'pending', { total: 4 }), upstream('pending'));
	await f.event('session_start');
	assert.match(f.widget(), /会话.*\$9\.00[\s\S]*今日.*\$12\.00/);
	for (const mode of ['', 'today', 'daily 1', 'model']) {
		const report = await f.run(mode);
		assert.deepEqual(report.summary[0].totals, { requests: 4, input: 40, output: 12, cacheRead: 360, cacheWrite: 0, cost: 12 });
		assert.match(f.text(), /90\.0%.*\$12\.00/);
	}
	const overview = await f.run();
	const up = await f.run('upstream');
	assert.deepEqual(up.upSummary, overview.upstream);
	assert.equal(up.upSummary.count, 2);
	assert.equal(up.upSummary.pairs[0].cost, 6);
	assert.deepEqual(up.recent.map(r => r.cost).sort(), [2, 4]);
	fs.appendFileSync(f.file, lines(...f.branch));
	assert.equal((await f.run('today')).summary[0].totals.cost, 12);
});

test('unknown cost keeps tokens, distinct anonymous requests and real zero prices', async t => {
	const f = fixture(t);
	const unknown = usage(undefined, undefined, undefined);
	fs.writeFileSync(f.file, lines(unknown, unknown));
	const report = await f.run('today');
	assert.equal(report.summary[0].totals.input, 20);
	assert.match(f.plain(), /今日合计.*—/);
	f.branch.push(usage('free', 'free', 0));
	await f.run();
	assert.match(f.text(), /今日.*≥\$0\.00/);
	fs.unlinkSync(f.file);
	await f.run('today');
	assert.match(f.plain(), /今日合计.*  \$0\.00/);
});

for (const [day, hours] of [['2024-03-10', 23], ['2024-11-03', 25]]) {
	test(`calendar boundaries across a ${hours}-hour day`, async t => {
		const prev = process.env.TZ;
		process.env.TZ = 'America/New_York';
		t.after(() => { if (prev === undefined) delete process.env.TZ; else process.env.TZ = prev; });
		const start = new Date(day + 'T00:00:00');
		const next = new Date(start);
		next.setDate(start.getDate() + 1);
		assert.equal((+next - +start) / 3600000, hours);
		t.mock.timers.enable({ apis: ['Date'], now: +next + 1000 });
		const f = fixture(t);
		f.branch.push(...[+start - 1, +start, +next - 1, +next].map((ts, i) => usage(String(i), undefined, 1, ts)));
		assert.equal((await f.run()).summary[1].totals.requests, 2);
		assert.deepEqual((await f.run('daily 2')).days.map(d => d.totals.requests), [1, 2]);
	});
}

test('year boundary, empty dates and last bucket stop at midnight', async t => {
	const now = new Date(2024, 0, 1, 23, 59, 59).getTime();
	t.mock.timers.enable({ apis: ['Date'], now });
	const f = fixture(t);
	f.branch.push(usage('a', undefined, 4, now), usage('b', undefined, 9, now + 1000));
	assert.deepEqual((await f.run('daily 2')).days.map(d => [d.label, d.totals.cost]), [['2024-01-01', 4], ['2023-12-31', 0]]);
	assert.deepEqual((await f.run('today')).buckets.map(b => b.label), ['20:00-24:00']);
	assert.equal((await f.run()).days.length, 14);
	assert.equal((await f.run('daily 500')).days.length, 365);
});

test('switching to a branch without captures hides the badge but keeps global history', async t => {
	const f = fixture(t);
	fs.writeFileSync(f.file, lines(upstream('old', 'unrelated')));
	f.branch.push(upstream('a'), upstream('b', 'actual'));
	await f.event('session_start');
	assert.match(f.widget(), /上游 model→actual/);
	f.branch.length = 0;
	await f.event('session_switch');
	assert.doesNotMatch(f.widget(), /上游/);
	assert.equal((await f.run('up')).recent[0].reported, 'unrelated');
	f.branch.push(upstream('c'));
	await f.event('session_branch');
	assert.match(f.widget(), /上游 model/);
	f.branch.length = 0;
	await f.event('session_clear');
	assert.doesNotMatch(f.widget(), /上游/);
});
