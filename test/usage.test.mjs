import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import register from '../index.ts';

const theme = {
	fg: (_, text) => text, bg: (_, text) => text, style: (_, text) => text,
	symbols: { box: { topLeft: '╭', topRight: '╮', bottomLeft: '╰', bottomRight: '╯', horizontal: '─', vertical: '│', teeRight: '├', teeLeft: '┤' } },
};

function fixture(t, palette = theme) {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ccusage-'));
	const prev = process.env.PI_CODING_AGENT_DIR;
	const profile = process.env.OMP_PROFILE;
	delete process.env.OMP_PROFILE;
	process.env.PI_CODING_AGENT_DIR = home;
	t.after(() => {
		if (profile !== undefined) process.env.OMP_PROFILE = profile;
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
			setWidget(_, factory, opts) { card = factory?.(null, palette); placement = opts?.placement; },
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
		command() { const instance = command; return args => instance.handler(args, ctx); },
		event: (name, e = {}) => events[name](e, ctx),
		widget: (width = 96) => card?.render(width).join('\n'),
		placement: () => placement,
		async run(args = '') { message = undefined; await command.handler(args, ctx); return message?.details; },
		text: (width = 96) => renderer(message, {}, palette).render(width).join('\n'),
		plain: () => message.content,
		message: () => message,
		complete: prefix => command.getArgumentCompletions(prefix)?.map(item => item.value),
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

async function panel(f, command = 'ui') {
	let view, closed = false, height = 30;
	let painted = Promise.withResolvers();
	const started = Promise.withResolvers();
	f.ctx.ui.custom = async factory => {
		const exit = Promise.withResolvers();
		view = factory({ size: () => ({ rows: height }), requestRender: () => painted.resolve() }, theme, {}, () => {
			closed = true;
			view.dispose();
			exit.resolve();
		});
		started.resolve();
		await exit.promise;
	};
	const mounted = f.run(command);
	await started.promise;
	const text = (w = 100, h = 30) => { height = h; return view.render(w).join('\n'); };
	while (text().includes('正在读取')) {
		painted = Promise.withResolvers();
		await painted.promise;
	}
	return { text, key: k => view.handleInput(k), closed: () => closed, mounted };
}

test('dashboard uses one deduplicated range on eight pages and leaves no model message', async t => {
	const f = fixture(t);
	const entry = usage('a', 'r', 7);
	entry.message.provider = 'cloud';
	fs.writeFileSync(f.file, lines(entry, upstream('r', 'other'), usage('old', 'o', 9, Date.now() - 10 * 86400000)));
	f.branch.push(entry);
	const expected = (await f.run('daily 7')).summary[0].totals;
	const p = await panel(f, 'dashboard');
	for (const [page, value] of [['总览', '项目排名'], ['项目', 'project'], ['会话', 'session'], ['模型', 'model'], ['服务商', 'cloud'], ['缓存', '缓存读取'], ['上游', 'model → other'], ['趋势', '每日趋势']]) {
		const text = p.text();
		assert.ok(text.includes('[' + page + ']') && text.includes(value), text);
		assert.ok(text.includes('$' + expected.cost.toFixed(2)) && text.includes('近 7 天'));
		await p.key('\r');
		assert.match(p.text(), /详情/);
		await p.key('\x1b');
		await p.key('\x1b[C');
	}
	await p.key('\x1b');
	await p.mounted;
	assert.equal(p.closed(), true);
	assert.equal(f.message(), undefined);
});

test('local calendar presets, custom leap-day range, cancellation and refresh keep the active page', async t => {
	t.mock.timers.enable({ apis: ['Date'], now: +new Date(2024, 2, 4, 12) });
	const f = fixture(t);
	for (const [i, date] of [new Date(2024, 2, 4), new Date(2024, 2, 3), new Date(2024, 1, 29, 23, 59), new Date(2024, 1, 10)].entries()) {
		f.branch.push(usage(String(i), String(i), 2 ** i, +date));
	}
	const p = await panel(f);
	await p.key('\x1b[C');
	for (const [name, cost] of [['近 7 天', 7], ['本月', 3], ['近 30 天', 15], ['上月', 12]]) {
		assert.ok(p.text().includes(name) && p.text().includes('$' + cost + '.00'));
		await p.key('\t');
	}
	for (const bad of ['2024-02-30 2024-03-01', '2024-03-02 2024-03-01', '2024-03-01 2024-03-05']) {
		await p.key(bad);
		await p.key('\r');
		assert.match(p.text(), /日期无效/);
		await p.key('\x1b');
		assert.match(p.text(), /上月/);
		await p.key('c');
	}
	await p.key('\x1b[200~2024-02-29 2024-02-29\x1b[201~');
	await p.key('\r');
	assert.match(p.text(), /自定义[\s\S]*\[项目\][\s\S]*\$4.00/);
	f.branch.push(usage('late', 'late', 5, +new Date(2024, 1, 29)));
	await p.key('R');
	assert.match(p.text(), /\$9.00/);
	for (const [name, cost] of [['今日', 1], ['昨日', 2], ['本周', 1]]) {
		await p.key('\t');
		assert.ok(p.text().includes(name) && p.text().includes('$' + cost + '.00'));
	}
	await p.key('\x1b');
	await p.mounted;
});

test('dashboard marks unreadable history, recovers on refresh and ignores stale date loads', async t => {
	const f = fixture(t);
	const sessions = path.join(f.home, 'sessions');
	fs.renameSync(sessions, sessions + '-saved');
	fs.writeFileSync(sessions, 'not a directory');
	f.branch.push(usage('active', 'active', 3));
	const p = await panel(f);
	assert.match(p.text(), /统计不完整[\s\S]*\$3\.00/);
	fs.unlinkSync(sessions);
	fs.renameSync(sessions + '-saved', sessions);
	fs.writeFileSync(f.file, lines(usage('disk', 'disk', 2)));
	await p.key('r');
	assert.doesNotMatch(p.text(), /统计不完整/);
	assert.match(p.text(), /\$5\.00/);
	await Promise.all([p.key('\t'), p.key('\t'), p.key('\t')]);
	assert.match(p.text(), /‹ 上月 ›[\s\S]*暂无记录/);
	await p.key('c');
	await p.key('2020-01-01 2021-01-31');
	await p.key('\r');
	assert.match(p.text(), /月费用/);
	await p.key('\x1b');
	await p.mounted;
});

test('dashboard adapts to resize, sorts, searches, scrolls and distinguishes unknown spend', async t => {
	const f = fixture(t);
	const p = await panel(f);
	assert.match(p.text(), /暂无记录/);
	for (let i = 0; i < 25; i++) {
		const r = usage('r' + i, 'id' + i, i ? 26 - i : undefined);
		r.message.model = '模型' + String(i).padStart(2, '0');
		f.branch.push(r);
	}
	await p.key('r');
	await p.key('?');
	assert.match(p.text(), /快捷键/);
	await p.key('\x1b');
	for (let i = 0; i < 3; i++) await p.key('\x1b[C');
	assert.match(p.text(), /≥\$/);
	for (const [width, height] of [[30, 14], [45, 18], [100, 32]]) {
		const rows = stripVTControlCharacters(p.text(width, height)).split('\n');
		assert.match(rows.at(-1), /Esc 退出/);
		assert.ok(rows.length <= height);
		for (const line of rows) assert.ok([...line].reduce((s, c) => s + (/\p{Script=Han}/u.test(c) ? 2 : 1), 0) <= width, line);
	}
	await p.key('\x1b[6~');
	assert.match(p.text(), /› 模型2/);
	for (let i = 0; i < 3; i++) await p.key('s');
	assert.match(p.text(), /名称[\s\S]*› 模型00/);
	await p.key('/'); await p.key('模型00'); await p.key('\r');
	assert.match(p.text(), /1\/1 /);
	await p.key('\r');
	assert.match(p.text(), /等效费用 +—/);
	await p.key('\x1b'); await p.key('\x1b');
	assert.match(p.text(), /1\/25/);
	await p.key('/'); await p.key('absent'); await p.key('\r');
	assert.match(p.text(), /无匹配/);
	await p.key('\x1b'); await p.key('\x1b');
	await p.mounted;
	f.ctx.hasUI = false;
	assert.equal((await f.run('ui')).kind, 'overview');
	assert.equal(f.message().excludeFromContext, true);
});

test('drilling a project reconciles branch, nested tasks, rollups and unassigned usage without exposing content', async t => {
	const f = fixture(t);
	const folder = f.file.slice(0, -6);
	fs.mkdirSync(path.join(folder, 'worker'), { recursive: true });
	const task = { type: 'message', id: 'spawn', timestamp: Date.now(), message: { role: 'toolResult', toolName: 'task', content: 'private-tool', details: {
		usage: { input: 12, output: 4, cost: { total: 13 } }, results: [{ id: 'sync', requests: 3 }],
		progress: [{ id: 'sync' }, { id: 'worker' }, { id: 'missing' }], async: { jobId: 'worker' },
	} } };
	const child = usage('ch', 'child-response', 5);
	child.message.content = 'private-output';
	fs.writeFileSync(path.join(folder, 'worker.jsonl'), lines(prompt('child-user'), child, { type: 'message', id: 'nested', timestamp: Date.now(),
		message: { role: 'toolResult', toolName: 'task', details: { async: { jobId: 'deep' } } } }));
	fs.writeFileSync(path.join(folder, 'worker', 'deep.jsonl'), lines(usage('sub', 'nested-response', 3)));
	fs.writeFileSync(path.join(folder, 'sync.jsonl'), lines(usage('sync', 'duplicate', 13)));
	const user = prompt('u');
	user.message.content = 'private-prompt';
	f.branch.push(usage('before', 'pre', 1), user, usage('main', 'main', 2), task, prompt('u2'));
	fs.writeFileSync(f.file, lines(...f.branch));
	f.branch.push(usage('new', 'pending', 7));
	const p = await panel(f);
	const text = () => {
		const s = p.text(115, 36);
		assert.doesNotMatch(s, /private-|duplicate/);
		return s;
	};
	assert.match(text(), /子任务日志缺失/);
	await p.key('\x1b[C');
	await p.key('\r');
	assert.match(text(), /项目内会话[\s\S]*\$31\.00 +8 请求/);
	await p.key('\r');
	const turns = text();
	assert.match(turns, /用户轮次[\s\S]*第 2 轮.*\$7\.00[\s\S]*第 1 轮 +6 .*\$23\.00[\s\S]*未归属用量.*\$1\.00/);
	await p.key('\x1b[B'); await p.key('\r');
	const requests = text();
	assert.match(requests, /请求明细[\s\S]*\$23\.00 +6 请求/);
	assert.equal(requests.match(/异步子任务/g).length, 2);
	assert.equal(requests.match(/同步汇总/g).length, 1);
	assert.match(requests, /同步汇总.*3 .*\$13\.00/);
	await p.key('/'); await p.key('同步'); await p.key('\r'); await p.key('\r');
	assert.match(text(), /仅有同步汇总，无法展开单次请求[\s\S]*请求次数 +3/);
	await p.key('\x1b'); await p.key('\x1b'); await p.key('/'); await p.key('异步'); await p.key('\r'); await p.key('\r');
	assert.match(text(), /发起轮次 +第 1 轮[\s\S]*响应 ID +(child|nested)-response/);
	await p.key('\x1b'); await p.key('\x1b[D');
	assert.match(text(), /› 第 1 轮/);
	await p.key('\x1b[B'); await p.key('\r'); await p.key('\r');
	assert.match(text(), /无可靠的发起轮次[\s\S]*响应 ID +pre/);
	for (let i = 0; i < 5; i++) await p.key('\x1b');
	await p.mounted;
	assert.equal(f.message(), undefined);
});

test('disk turns follow parent links across appends, sibling branches, stale tails and forks', async t => {
	const f = fixture(t);
	const log = f.file + '.history.jsonl';
	const entry = (id, parentId, cost) => ({ ...usage(id, id, cost), parentId });
	const first = entry('a', 'u1', 3);
	const task = { type: 'message', id: 'launch', parentId: 'a', timestamp: Date.now(), message: {
		role: 'toolResult', toolName: 'task', details: { async: { jobId: 'bg' } },
	} };
	fs.mkdirSync(log.slice(0, -6));
	fs.writeFileSync(path.join(log.slice(0, -6), 'bg.jsonl'), lines(usage('bg', 'background', 9)));
	fs.writeFileSync(log, lines({ type: 'session', id: 'ancestor' }, prompt('u1'), first, task) + JSON.stringify(prompt('u2')));
	await f.run('daily 7');
	fs.appendFileSync(log, '\n' + lines(entry('b', 'u2', 5), { type: 'label', id: 'bridge', parentId: 'a' }, entry('late', 'bridge', 2), entry('lost', 'absent', 1)));
	fs.writeFileSync(f.file + '.fork.jsonl', lines({ type: 'session', id: 'fork', branchOf: 'ancestor' }, prompt('u1'), first, entry('new', 'a', 4)));
	const p = await panel(f);
	await p.key('\r');
	assert.match(p.text(), /ancestor.*\$20\.00[\s\S]*fork.*\$4\.00/);
	await p.key('\r');
	assert.match(p.text(), /第 2 轮.*\$5\.00[\s\S]*第 1 轮.*\$14\.00[\s\S]*未归属用量.*\$1\.00/);
	await p.key('\x1b'); await p.key('\x1b[B'); await p.key('\r');
	assert.match(p.text(), /第 1 轮.*\$4\.00/);
	await p.key('r');
	assert.match(p.text(), /项目排名/);
	await p.key('\x1b'); await p.mounted;
});

test('return restores sorted, filtered and scrolled lists, even with identical project and session suffixes', async t => {
	const f = fixture(t);
	for (let i = 0; i < 22; i++) {
		const n = String(i).padStart(2, '0');
		fs.writeFileSync(f.file + n + '.jsonl', lines({ type: 'session', id: n + '-same-ending', cwd: '/work/' + n + '/same' }, prompt('u'), usage(n, 'r' + n, i + 1)));
	}
	const p = await panel(f);
	const screen = () => p.text(60, 14);
	await p.key('/'); await p.key('same'); await p.key('\r');
	for (let i = 0; i < 3; i++) await p.key('s');
	screen();
	for (let i = 0; i < 14; i++) { await p.key('\x1b[B'); screen(); }
	const before = screen();
	assert.match(before, /15\/22 +名称 +\/same[\s\S]*› \/work\/14\/same.*\$15\.00/);
	await p.key('\r'); await p.key('s');
	const sessions = screen();
	assert.match(sessions, /项目内会话[\s\S]*\$15\.00 +1 请求/);
	await p.key('\r'); await p.key('\r'); await p.key('\r');
	assert.match(p.text(), /响应 ID +r14/);
	await p.key('\x1b'); await p.key('\x1b'); await p.key('\x1b');
	assert.equal(screen(), sessions);
	await p.key('\x1b');
	assert.equal(screen(), before);
	await p.key('\x1b'); await p.key('\x1b'); await p.mounted;
});

test('terminal reports, alerts and widgets strip external control sequences without removing theme styling', async t => {
	const f = fixture(t, { ...theme, fg: (key, text) => key === 'warning' ? '\x1b[33m' + text + '\x1b[0m' : text });
	const decorated = '\x1b[31m远程\x1b[0m\x07\r\n\u202e模型';
	const call = usage('first', 'r', 4);
	call.message.model = decorated;
	call.message.provider = 'cloud\x1b[34m服务\x1b[0m';
	const capture = upstream('r', decorated);
	capture.data.requested = '客户\x1b[2K端';
	f.ctx.sessionManager.getCwd = () => '/work/项\x1b[31m目\x1b[0m';
	f.ctx.sessionManager.getSessionId = () => '例\x1b[32m子\x1b[0m';
	f.branch.push(call, capture);
	await f.event('session_start');
	const clean = text => {
		assert.doesNotMatch(text, /\x1b\[(?:31|32|34)m|\x1b\[2K|[\x07\r\u202e]|\[31m/);
		assert.doesNotMatch(stripVTControlCharacters(text), /[\x00-\x09\x0b-\x1f\x7f-\x9f]/);
	};
	for (const mode of ['standard', 'compact', 'detailed']) {
		await f.run('widget ' + mode);
		clean(f.widget());
		assert.match(f.widget(), /\x1b\[33m上游 客户端→远程模型\x1b\[0m/);
	}
	for (const cmd of ['', 'today', 'model', 'up mismatch', 'provider', 'cache', 'budget', 'sessions', 'project']) {
		await f.run(cmd);
		clean(f.plain()); clean(f.text(25)); clean(f.text(102));
		if (cmd === 'up mismatch') assert.match(f.plain(), /客户端 -> 远程模型/);
		if (cmd === 'sessions') assert.match(f.plain(), /例子 · 项目/);
		if (cmd === 'provider') assert.match(f.plain(), /cloud服务 \/ 远程模型/);
	}
	await f.run('alerts upstream on');
	const next = usage('next', 's', 1);
	next.message.provider = call.message.provider;
	const change = upstream('s', '改\x1b[31m变\x1b[0m-model\x07');
	change.data.requested = capture.data.requested;
	f.branch.push(next, change);
	await f.event('turn_end');
	assert.match(f.notifications.at(-1), /上游变化 远程模型 → 改变-model/);
	clean(f.notifications.at(-1));
});

test('dashboard uses unmodified provider keys behind cleaned names and sanitizes capture details and paste', async t => {
	const f = fixture(t);
	const a = usage('a', 'shared\x07id', 7), b = usage('b', 'shared\x07id', 2);
	a.message.provider = 'cl\x07oud'; b.message.provider = 'cloud';
	a.message.model = 'a\x1b[31mlpha\x1b[0m'; b.message.model = 'beta';
	const capture = upstream(a.message.responseId, 're\u2028ply\x07');
	capture.data.provider = a.message.provider;
	capture.data.requested = 'or\x1b[35mig\x1b[0m';
	capture.data.source = 'so\u009burce';
	f.branch.push(a, b, capture);
	assert.equal((await f.run('today')).summary[0].totals.cost, 9);
	const p = await panel(f);
	for (let i = 0; i < 4; i++) await p.key('\x1b[C');
	assert.match(p.text(), /cloud.*\$7\.00[\s\S]*cloud.*\$2\.00/);
	await p.key('\r');
	assert.match(p.text(), /alpha.*\$7\.00/);
	assert.doesNotMatch(p.text(), /beta|\x1b/);
	await p.key('\x1b'); await p.key('\x1b[B'); await p.key('\r');
	assert.match(p.text(), /beta.*\$2\.00/);
	assert.doesNotMatch(p.text(), /alpha/);
	await p.key('\x1b'); await p.key('\x1b[C'); await p.key('\x1b[C');
	await p.key('/'); await p.key('\x1b[200~or\x1b[35mig\x1b[0m\x1b[201~');
	assert.match(p.text(), /› orig/);
	await p.key('\r');
	assert.match(p.text(), /orig → reply/);
	await p.key('d');
	assert.doesNotMatch(p.text(), /[\x07\x1b\u009b\u2028]/);
	await p.key('\x1b'); await p.key('\r'); await p.key('\r');
	assert.match(p.text(), /返回模型 +reply[\s\S]*模型 +alpha[\s\S]*响应 ID +sharedid/);
	assert.doesNotMatch(p.text(), /[\x07\x1b\u009b\u2028]/);
	for (let i = 0; i < 4; i++) await p.key('\x1b');
	await p.mounted;
});

test('linked upstream details distinguish an unknown requested model from the recorded model', async t => {
	const f = fixture(t);
	const capture = upstream('r', 'remote-model');
	delete capture.data.requested;
	const row = usage('a', 'r', 2);
	row.message.model = 'local-model';
	f.branch.push(row, capture);
	const p = await panel(f);
	for (let i = 0; i < 6; i++) await p.key('\x1b[C');
	await p.key('\r'); await p.key('\r');
	assert.match(p.text(), /请求模型 +未知[\s\S]*返回模型 +remote-model[\s\S]*模型 +local-model/);
	await p.key('\x1b'); await p.key('\x1b'); await p.key('\x1b'); await p.mounted;
});

test('provider models stay scoped; upstream records link only to in-range assistant calls', async t => {
	const f = fixture(t);
	const r = usage('a', 'linked', { total: 3, input: 1, cacheRead: 0.5 });
	r.message.provider = 'alpha';
	const other = usage('b', 'other', 2);
	other.message.provider = 'beta';
	f.branch.push(prompt('u'), r, other, usage('old', 'outside', 6, Date.now() - 9 * 86400000),
		upstream('linked', 'different'), upstream('outside', 'different'), upstream('other', ''));
	const p = await panel(f);
	for (let i = 0; i < 4; i++) await p.key('\x1b[C');
	await p.key('\r');
	assert.match(p.text(), /服务商模型.*alpha[\s\S]*model.*\$3\.00/);
	assert.doesNotMatch(p.text(), /beta|\$5\.00/);
	await p.key('\r');
	assert.match(p.text(), /缓存读取 +90[\s\S]*读取费用 \$0\.50.*预计净节省 \$8\.50/);
	await p.key('\x1b'); await p.key('\x1b'); await p.key('\x1b[C'); await p.key('\x1b[C');
	await p.key('\r');
	assert.match(p.text(), /上游记录[\s\S]*≥\$3\.00 +2 捕获[\s\S]*关联请求 1 · 未关联 1/);
	await p.key('\r');
	assert.match(p.text(), /请求模型 +model[\s\S]*返回模型 +different[\s\S]*响应 ID +linked[\s\S]*等效费用 +\$3\.00/);
	await p.key('\x1b'); await p.key('\x1b[B'); await p.key('\r');
	assert.match(p.text(), /未关联 · 范围内无对应请求[\s\S]*outside/);
	assert.doesNotMatch(p.text(), /请求次数|\$6\.00/);
	await p.key('\x1b'); await p.key('\x1b'); await p.key('\x1b[B'); await p.key('\r'); await p.key('\r');
	assert.match(p.text(), /请求模型 +model[\s\S]*返回模型 +未返回[\s\S]*响应 ID +other/);
	await p.key('\x1b'); await p.key('\x1b'); await p.key('\x1b'); await p.mounted;
});

test('efficiency separates rollups, auxiliary and zero records and compares real compaction neighbors', async t => {
	const f = fixture(t);
	f.ctx.getContextUsage = () => ({ tokens: 1200, contextWindow: 8000, percent: 15 });
	const after = usage('post', 'post', 1);
	Object.assign(after.message.usage, { input: 30, cacheRead: 0, cacheWrite: 10 });
	const task = { type: 'message', id: 'task', timestamp: Date.now(), message: { role: 'toolResult', toolName: 'task', details: {
		usage: { input: 20, output: 4, cost: 6 }, results: [{ id: 'sync', requests: 3 }],
	} } };
	const aux = { type: 'model_usage', id: 'aux', timestamp: Date.now(), usage: { input: 20, output: 10, cost: 1 } };
	f.branch.push(aux, prompt('u'), usage('pre', 'pre', 2), task, { type: 'compaction', id: 'node', timestamp: new Date().toISOString(),
		tokensBefore: 7000, tokensAfter: 1100, summary: 'secret-compaction' }, prompt('u2'), after, { ...aux, id: 'empty', usage: { input: 0, output: 0, cost: 0 } });
	const d = await f.run('efficiency');
	assert.deepEqual(Object.fromEntries(d.sections[0].rows.map(r => [r.label, r.totals.requests])), { 主模型: 2, 子任务: 3, 辅助调用: 1, 零用量: 1 });
	assert.match(f.plain(), /轮均请求 3.00 · 轮均费用 \$4.50[\s\S]*单轮最高请求数 4 · 未归属请求 1/);
	assert.match(f.plain(), /请求平均输入 25.71 · 输入输出比 9.00[\s\S]*子任务费用占比 60.0% · 缓存写读比 0.11/);
	assert.match(f.plain(), /1200 \/ 8000（15.0%）[\s\S]*7000 → 1100[\s\S]*100 \/ 90.0% → 40 \/ 0.0%/);
	assert.doesNotMatch(f.plain(), /secret-compaction/);
	const p = await panel(f);
	await p.key('e');
	assert.match(p.text(), /效率分析[\s\S]*单轮最高请求数 4/);
	await p.key('\x1b'); await p.key('\x1b'); await p.mounted;
});

test('efficiency never infers context or costs and leaves undefined ratios unknown', async t => {
	const f = fixture(t);
	await f.run('efficiency');
	assert.match(f.plain(), /轮均请求 — · 轮均费用 —[\s\S]*请求平均输入 — · 输入输出比 —/);
	const r = usage('r', 'r', undefined);
	Object.assign(r.message.usage, { output: 0, cacheRead: 0 });
	f.branch.push(prompt('u'), r, { type: 'compaction', id: 'n', tokensBefore: 200 }, { type: 'compaction', id: 'n2' });
	await f.run('efficiency');
	assert.match(f.plain(), /轮均费用 —[\s\S]*子任务费用占比 — · 缓存写读比 —[\s\S]*当前上下文估计 —[\s\S]*200 → —[\s\S]*相邻请求 — → —/);
	assert.doesNotMatch(f.plain(), /NaN|Infinity/);
});

for (const [costs, threshold, expected, notify] of [
	[[0.7, 0.2, 0.1], '1', 1, true],
	[[0.7, 0.1, 0.2], '1', 1, true],
	[[0.7, 0.2, 0.099], '1', 0.999, false],
	[[0.7, 0.2, 0.101], '1', 1.001, true],
	[[0.3, 0.6], '0.9', 0.9, true],
	[[1e-7, 2e-7], '0.0000003', 3e-7, true],
	// The projected number rounds to 1, but the recorded decimal sum is still below it.
	[[0.7, 0.2, 0.09999999999999999], '1', 1, false],
]) {
	test('turn and daily alerts use unrounded costs: ' + costs.join(' + ') + ' vs ' + threshold, async t => {
		const f = fixture(t);
		t.mock.timers.enable({ apis: ['Date'], now: +new Date(2025, 6, 2, 12) });
		await f.run('alerts turn ' + threshold);
		await f.run('alerts daily ' + threshold);
		f.notifications.length = 0;
		f.branch.push(prompt('start'));
		for (const [i, cost] of costs.entries()) {
			assert.deepEqual(f.notifications, []);
			f.branch.push(usage('e' + i, 'r' + i, cost));
			await f.event('turn_end');
		}
		assert.equal(f.notifications.length, notify ? 1 : 0);
		if (notify) assert.match(f.notifications[0], /本轮费用 .*今日费用 /);
		for (const mode of ['turn', 'today']) assert.equal((await f.run(mode)).summary[0].totals.cost, expected);
	});
}

for (const [diskCost, pending] of [[0.2, 0.1], [0.1, 0.2]]) {
	test('daily threshold survives incremental, rebuilt and exported totals with disk cost ' + diskCost, async t => {
		const f = fixture(t);
		t.mock.timers.enable({ apis: ['Date'], now: +new Date(2025, 6, 2, 12) });
		await f.run('alerts daily 1');
		const first = usage('a', 'a', 0.7);
		const last = usage('c', 'c', pending);
		fs.writeFileSync(f.file, lines(first, upstream('a'), usage('b', 'b', diskCost), upstream('b')));
		f.branch.push(prompt('start'), first);
		await f.event('session_start');
		f.notifications.length = 0;
		f.branch.push(last, upstream('c'));
		await f.event('message_end', { message: last.message });
		await f.event('turn_end');
		assert.match(f.notifications[0], /今日费用 \$1\.00/);
		fs.appendFileSync(f.file, lines(last, upstream('c')));
		await f.run('refresh');
		t.mock.timers.tick(301000);
		await f.event('turn_end');
		assert.equal(f.notifications.filter(s => s.includes('今日费用')).length, 1);
		assert.equal((await f.run('today')).summary[0].totals.cost, 1);
		let target;
		f.ctx.ui.confirm = async (_, file) => { target = file; return true; };
		await f.run('export json 1');
		const { records } = JSON.parse(fs.readFileSync(target, 'utf8'));
		for (const section of ['total', 'daily', 'model', 'provider', 'cache', 'upstream']) {
			assert.equal(records.find(r => r.section === section).costUsd, 1, section);
		}
		// Fresh monitor, same data: the branch-first rescan must also trigger.
		f.load();
		f.notifications.length = 0;
		await f.event('turn_end');
		assert.match(f.notifications[0], /今日费用 \$1\.00/);
	});
}

test('daily alerts share the card scan window but include pending usage immediately', async t => {
	const f = fixture(t);
	t.mock.timers.enable({ apis: ['Date'], now: +new Date(2025, 6, 2, 12) });
	await f.run('alerts daily 10');
	const disk = usage('a', 'a', 2);
	fs.writeFileSync(f.file, lines(disk));
	f.branch.push(disk);
	await f.event('session_start');
	fs.appendFileSync(f.file, lines(usage('other', 'other', 3)));
	f.notifications.length = 0;
	f.branch.push(usage('b', 'b', 7));
	await f.event('turn_end');
	assert.match(f.widget(), /今日.*\$9\.00/);
	assert.deepEqual(f.notifications, []);
	f.branch.push(usage('pending', 'p', 1));
	await f.event('turn_end');
	assert.match(f.widget(), /今日.*\$10\.00/);
	assert.match(f.notifications[0], /今日费用 \$10\.00/);
	t.mock.timers.tick(15000);
	await f.event('turn_end');
	assert.match(f.widget(), /今日.*\$13\.00/);
	assert.equal(f.notifications.length, 1);
});

test('hidden daily alerts rescan on session switch, clock rollback and local midnight', async t => {
	const f = fixture(t);
	const now = +new Date(2025, 6, 2, 23, 59, 56);
	t.mock.timers.enable({ apis: ['Date'], now });
	await f.run('widget off'); await f.run('alerts daily 5'); await f.run('alerts cooldown 1');
	f.notifications.length = 0;
	await f.event('turn_end');
	fs.writeFileSync(f.file, lines(usage('a', 'a', 3)));
	await f.event('session_switch'); await f.event('turn_end');
	fs.appendFileSync(f.file, lines(usage('b', 'b', 2)));
	t.mock.timers.setTime(now - 1000);
	await f.event('turn_end');
	assert.match(f.notifications[0], /今日费用 \$5\.00/);
	t.mock.timers.tick(6000);
	fs.appendFileSync(f.file, lines(usage('c', 'c', 6)));
	await f.event('turn_end');
	assert.match(f.notifications[1], /今日费用 \$6\.00/);
	assert.equal(f.widget(), undefined);
});

test('alerts are opt-in, deduplicated per event, coalesced and cooled even when the widget is hidden', async t => {
	const f = fixture(t);
	t.mock.timers.enable({ apis: ['Date'], now: +new Date(2026, 0, 31, 23, 50) });
	f.branch.push(prompt('u'), usage('r', 'r', 4));
	await f.event('turn_end');
	assert.deepEqual(f.notifications, []);
	for (const arg of ['requests 2', 'turn 5', 'daily 10', 'cooldown 60']) await f.run('alerts ' + arg);
	await f.run('widget off');
	f.load();
	fs.writeFileSync(f.file + '.another.jsonl', lines(usage('disk', 'disk', 5)));
	f.branch.push(usage('s', 's', 1));
	f.notifications.length = 0;
	await f.event('turn_end');
	assert.match(f.notifications[0], /本轮 2 请求.*本轮费用 \$5.00.*今日费用 \$10.00/);
	assert.equal(f.message(), undefined);
	await f.event('turn_end');
	f.branch.push(prompt('two'), usage('t', 't', 6));
	await f.event('turn_end');
	t.mock.timers.tick(61000);
	await f.event('turn_end');
	assert.equal(f.notifications.length, 1);
	f.branch.push(prompt('three'), usage('v', 'v', 6));
	await f.event('turn_end');
	assert.equal(f.notifications.length, 2);
	assert.doesNotMatch(f.notifications[1], /今日/);
	t.mock.timers.tick(600000);
	f.branch.push(prompt('next'), usage('w', 'w', 12));
	await f.event('turn_end');
	assert.match(f.notifications.at(-1), /今日费用 \$12.00/);
	await f.run('alerts off');
	f.notifications.length = 0;
	f.branch.push(usage('z', 'z', 99));
	await f.event('turn_end');
	assert.deepEqual(f.notifications, []);
});

test('cache streaks do not cross providers or empty inputs; upstream changes require comparable observations', async t => {
	const f = fixture(t);
	await f.run('alerts cache 70 2'); await f.run('alerts upstream on');
	f.notifications.length = 0;
	const add = async (id, provider, model, input = 10, read = 0) => {
		const r = usage(id, id, 1);
		r.message.provider = provider;
		Object.assign(r.message.usage, { input, cacheRead: read });
		f.branch.push(r, upstream(id, model));
		await f.event('turn_end');
	};
	await add('a', 'x', 'm1'); await add('b', 'y', 'm2'); await add('c', 'y', '', 0);
	await add('d', 'y', 'm2');
	assert.deepEqual(f.notifications, []);
	await add('e', 'y', 'm3');
	assert.match(f.notifications[0], /连续 2 次.*70%.*上游变化 m2 → m3/);
	await f.event('turn_end'); await add('f', 'y', 'm3');
	assert.equal(f.notifications.length, 1);
});

test('invalid alert settings and write failures leave saved rules intact', async t => {
	const f = fixture(t);
	await f.run('alerts daily 3');
	for (const a of ['requests 0', 'daily -1', 'cache 101 2', 'cache 70 1', 'cooldown 0', 'turn 0', 'upstream maybe', 'off unintended']) {
		await f.run('alerts ' + a);
		assert.match(f.notifications.at(-1), /用法/);
	}
	const file = path.join(f.home, 'ccusage.json');
	fs.writeFileSync(file, '{');
	await f.run('alerts off');
	assert.match(f.notifications.at(-1), /原设置未改变/);
	assert.equal(fs.readFileSync(file, 'utf8'), '{');
	await f.run('alerts');
	assert.match(f.plain(), /今日费用 \$3.00/);
	assert.equal(f.message().excludeFromContext, true);
});

test('budgets preserve exact providers, count a pending entry once and keep configured payments separate', async t => {
	const f = fixture(t);
	t.mock.timers.enable({ apis: ['Date'], now: +new Date(2024, 1, 1, 12) });
	const row = (id, provider, cost) => {
		const r = usage(id, id, cost);
		r.message.provider = provider;
		return r;
	};
	const a = row('a', 'Cloud', 6);
	f.branch.push(a, row('b', 'cloud', 2), row('c', 'cloud', undefined), row('d', '', 3));
	fs.writeFileSync(f.file, lines(a));
	for (const command of ['budget set Cloud 5 2', 'budget set cloud 8 1', 'budget set unused - 0', 'widget compact', 'alerts requests 9']) await f.run(command);
	f.load();
	const d = await f.run('budget');
	assert.equal(d.summary[0].totals.cost, 11);
	assert.match(f.plain(), /Cloud · API 等效 \$6.00 · 月末预测 \$348.00\n月预算 \$5.00 · 进度 120.0% · 订阅支出 \$2.00 · 等效价值 3.00×/);
	assert.match(f.plain(), /cloud · API 等效 ≥\$2.00 · 月末预测 —\n月预算 \$8.00 · 进度 — · 订阅支出 \$1.00 · 等效价值 —/);
	assert.match(f.plain(), /unused · API 等效 \$0.00.*\n月预算 未设置 · 进度 — · 订阅支出 \$0.00 · 等效价值 —/);
	assert.match(f.plain(), /未归属服务商 · API 等效 \$3.00/);
	assert.doesNotMatch(f.plain(), /NaN|Infinity/);
	assert.equal(f.message().excludeFromContext, true);
	const p = await panel(f);
	await p.key('\r');
	const before = p.text();
	await p.key('b');
	assert.match(p.text(), /2024-02 · 月度预算[\s\S]*120.0%/);
	assert.doesNotMatch(p.text(), /近 7 天/);
	await p.key('\x1b');
	assert.equal(p.text(), before);
	await p.key('\x1b'); await p.key('\x1b'); await p.mounted;
	assert.equal(f.message(), undefined);
});

test('month rollover resets usage, retains provider plans and does not forecast at midnight', async t => {
	const f = fixture(t);
	t.mock.timers.enable({ apis: ['Date'], now: +new Date(2025, 11, 31, 23, 59, 59) });
	await f.run('budget set test 30 5');
	const r = usage('a', 'a', 12);
	r.message.provider = 'test';
	f.branch.push(r);
	await f.run('budget');
	assert.match(f.plain(), /进度 40.0%/);
	t.mock.timers.tick(1000);
	await f.run('budget');
	assert.match(f.plain(), /2026-01[\s\S]*API 等效 \$0.00 · 月末预测 —[\s\S]*进度 0.0% · 订阅支出 \$5.00/);
	await f.run('budget remove test');
	f.load();
	await f.run('budget');
	assert.match(f.plain(), /本月暂无用量或配置/);
});

test('invalid budgets cannot override preferences; incomplete logs suppress extrapolation', async t => {
	const f = fixture(t);
	await f.run('budget set x 20 -');
	for (const arg of ['set x 0 10', 'set x -1 2', 'set x 1 NaN', 'set x - -', 'set x 1', 'remove missing', 'remove x extra']) {
		await f.run('budget ' + arg);
		assert.match(f.notifications.at(-1), /用法/);
	}
	const sessions = path.join(f.home, 'sessions');
	fs.renameSync(sessions, sessions + '-saved');
	fs.writeFileSync(sessions, 'not a directory');
	const r = usage('a', 'a', 8);
	r.message.provider = 'x';
	f.branch.push(r);
	await f.run('budget');
	assert.match(f.plain(), /日志不完整[\s\S]*API 等效 \$8.00 · 月末预测 —\n月预算 \$20.00 · 进度 — · 订阅支出 未设置/);
});

test('local JSON and CSV share aggregate totals, calendar boundaries, safe names and unknown costs', async t => {
	const f = fixture(t);
	t.mock.timers.enable({ apis: ['Date'], now: +new Date(2024, 2, 1, 10) });
	const end = +new Date(2024, 1, 29, 23, 59);
	const a = usage('a', 'private-response', { total: 3, input: 1, cacheRead: 0.1 }, end);
	a.message.model = '  =SUM(1,2)"test"\nnext';
	a.message.provider = '@cloud';
	a.message.content = 'private-chat';
	a.message.apiKey = 'private-key';
	const b = usage('b', 'secret-id', undefined, end);
	b.message.model = 'C:\\private-path\\model';
	const header = { type: 'session', id: 'private-session', cwd: '/private-directory/demo' };
	const capture = { ...upstream('private-response', 'other'), timestamp: end };
	const tool = { type: 'message', message: { role: 'toolResult', content: 'private-tool', arguments: 'private-arguments' } };
	fs.writeFileSync(f.file, lines(header, prompt('u'), a, b, tool, capture, usage('march', 'new', 100)));
	f.ctx.sessionManager.getCwd = () => header.cwd;
	f.branch.push(a, capture);
	const report = await f.run('month 2024-02');
	let target;
	f.ctx.ui.confirm = async (_title, file) => { target = file; return true; };
	await f.run('export json 2024-02');
	assert.equal(f.message(), undefined);
	const raw = fs.readFileSync(target, 'utf8');
	const { meta, records } = JSON.parse(raw);
	assert.equal(meta.startLocal, '2024-02-01');
	assert.equal(meta.endLocal, '2024-02-29');
	assert.equal(meta.untilExclusiveMs, +new Date(2024, 2, 1));
	const group = section => records.filter(r => r.section === section);
	const total = group('total')[0];
	assert.equal(total.knownCostUsd, report.summary[0].totals.cost);
	assert.equal(total.costUsd, null);
	assert.equal(total.unknownCostCount, 1);
	assert.equal(total.hitRate, 0.9);
	for (const section of ['daily', 'project', 'session', 'model', 'provider', 'cache']) {
		for (const field of ['requests', 'inputTokens', 'outputTokens', 'knownCostUsd', 'unknownCostCount']) {
			assert.equal(group(section).reduce((sum, r) => sum + r[field], 0), total[field], section + ' ' + field);
		}
	}
	assert.equal(group('daily').length, 29);
	assert.equal(group('upstream')[0].captures, 1);
	assert.equal(group('upstream')[0].costUsd, 3);
	assert.equal(group('session')[0].project, group('project')[0].project);
	assert.equal(group('model')[0].model, a.message.model);
	await f.run('export csv 2024-02');
	const csv = fs.readFileSync(target, 'utf8');
	assert.ok(csv.includes('"\'  =SUM(1,2)""test""\nnext"'));
	assert.ok(csv.includes('"\'@cloud"'));
	assert.doesNotMatch(raw + csv, /private-|secret-id/);
	await f.run('export json 1');
	const day = JSON.parse(fs.readFileSync(target, 'utf8'));
	assert.equal(day.records[0].costUsd, 100);
	assert.equal(day.meta.startLocal, '2024-03-01');
});

test('both export formats hide embedded paths, sensitive aliases and fallback session directories without changing totals', async t => {
	const f = fixture(t);
	const privateNames = [
		'local:/Users/private-alias/file.gguf', 'model=/home/private-alias/file', 'dir(~/private-alias/file)',
		'local:C:\\Users\\private-alias\\model', 'alias=D:/private-alias/model', 'net:\\\\server\\private-alias\\m',
		'file:///private-alias', 'dir=..\\private-alias', 'path=%2Fprivate-alias', 'token=private-alias',
		'Bearer private-alias', 'alias:sk-private-alias', 'api_key:private-alias', 'tok\x1ben=private-alias',
	];
	const records = [];
	for (const [i, name] of privateNames.entries()) {
		const e = usage('e' + i, 'r' + i, 1);
		e.message.model = name;
		e.message.provider = name;
		const o = upstream('r' + i, name);
		o.data.requested = name;
		records.push(e, o);
	}
	const dir = path.join(f.home, 'sessions', '--Users-private-alias-work--');
	fs.mkdirSync(dir);
	fs.writeFileSync(path.join(dir, 'saved.jsonl'), lines(...records));
	const safe = usage('safe', 'normal', 5);
	safe.message.model = 'org/model-v2:latest';
	f.ctx.sessionManager.getCwd = () => '/home/private-alias/demo';
	f.branch.push(safe);
	let target;
	f.ctx.ui.confirm = async (_, file) => { target = file; return true; };
	for (const format of ['json', 'csv']) {
		await f.run('export ' + format + ' 7');
		const text = fs.readFileSync(target, 'utf8');
		assert.doesNotMatch(text, /private-alias/);
		assert.match(text, /org\/model-v2:latest/);
		assert.match(text, /\[redacted\]/);
		if (format === 'json') {
			const { records: rows } = JSON.parse(text);
			assert.equal(rows[0].costUsd, privateNames.length + 5);
			assert.deepEqual(rows.filter(r => r.section === 'project').map(r => r.name), ['demo', null]);
			assert.equal(rows.filter(r => r.section === 'model' && r.model === '[redacted]').length, privateNames.length);
			for (const row of rows.filter(r => r.section === 'upstream')) {
				assert.equal(row.requested, '[redacted]');
				assert.equal(row.reported, '[redacted]');
			}
		}
	}
});

test('export requires a valid range and confirmation and never replaces a concurrent file', async t => {
	const f = fixture(t);
	let calls = 0, target;
	f.ctx.ui.confirm = async (_title, file) => { calls++; target = file; return false; };
	for (const arg of ['xml', 'csv 0', 'json 366', 'json 2024-13', 'csv 9999-12', 'json 7 extra']) {
		await f.run('export ' + arg);
		assert.match(f.notifications.at(-1), /用法/);
	}
	f.ctx.hasUI = false;
	await f.run('export json');
	assert.equal(calls, 0);
	f.ctx.hasUI = true;
	await f.run('export csv');
	assert.equal(calls, 1);
	assert.equal(fs.existsSync(path.dirname(target)), false);
	f.ctx.ui.confirm = async (_title, file) => {
		target = file;
		fs.mkdirSync(path.dirname(file));
		fs.writeFileSync(file, 'original');
		return true;
	};
	await f.run('export csv 365');
	assert.match(f.notifications.at(-1), /未覆盖/);
	assert.equal(fs.readFileSync(target, 'utf8'), 'original');
	fs.renameSync(path.dirname(target), path.dirname(target) + '-old');
	fs.writeFileSync(path.dirname(target), 'blocked');
	f.ctx.ui.confirm = async () => true;
	await f.run('export json');
	assert.match(f.notifications.at(-1), /导出失败/);
	assert.equal(fs.readFileSync(path.dirname(target), 'utf8'), 'blocked');
});

test('help and long reports remain visible but excluded from subsequent model context', async t => {
	const f = fixture(t);
	for (const [command, label] of [['help', '用量总览'], ['daily 365', '近365天合计']]) {
		await f.run(command);
		assert.ok(f.text(110).includes(label));
		assert.equal(f.message().display, true);
		assert.equal(f.message().excludeFromContext, true);
	}
});

test('explicit resume retains default and designated stores without scanning the parent or siblings', async t => {
	const f = fixture(t);
	const external = path.join(f.home, 'outside', 'current.jsonl');
	const custom = path.join(f.home, 'custom');
	fs.mkdirSync(path.dirname(external));
	fs.mkdirSync(custom);
	const entry = usage('active', 'external', 2);
	fs.writeFileSync(f.file, lines(usage('a', 'default', 1)));
	fs.writeFileSync(external, lines(entry, usage('old', 'on-disk', 4)));
	fs.writeFileSync(path.join(path.dirname(external), 'ignore.jsonl'), lines(usage('x', 'wrong', 32)));
	fs.writeFileSync(path.join(custom, 'session.jsonl'), lines(usage('c', 'custom', 8)));
	f.ctx.sessionManager.getSessionFile = () => external;
	f.branch.push(entry, usage('p', 'pending', 3));
	assert.equal((await f.run('today')).summary[0].totals.cost, 10);
	f.ctx.sessionManager.getSessionStorageDirs = () => [custom, path.dirname(f.file)];
	await f.event('session_start');
	assert.match(f.widget(), /今日.*\$18\.00/);
	assert.equal((await f.run('daily 7')).summary[0].totals.requests, 5);
	assert.equal((await f.run('session')).summary[0].totals.cost, 5);
});

test('same response ID across providers has separate charges, scoped captures and ambiguous orphans', async t => {
	const f = fixture(t);
	const a = usage('a', 'shared', 2), b = usage('b', 'shared', 5);
	a.message.provider = 'cloud'; b.message.provider = 'local';
	const obs = (provider, reported) => {
		const o = upstream('shared', reported);
		o.data.provider = provider;
		return o;
	};
	const cloud = obs('cloud', 'a-model'), local = obs('local', 'b-model');
	f.branch.push(b, local);
	fs.writeFileSync(f.file, lines(a, cloud, b, local, cloud, upstream('shared', 'ambiguous')));
	assert.deepEqual((await f.run('provider')).sections[0].rows.map(r => [r.label, r.totals.cost]), [['local', 5], ['cloud', 2]]);
	const report = await f.run('up');
	assert.deepEqual(report.recent.map(r => [r.reported, r.cost]).sort(), [['a-model', 2], ['ambiguous', undefined], ['b-model', 5]]);
	assert.deepEqual([report.upSummary.requests, report.upSummary.covered, report.upSummary.count], [2, 2, 3]);
	assert.deepEqual((await f.run()).upstream, report.upSummary);
	await f.event('session_start');
	assert.match(f.widget(), /今日.*\$7\.00/);
	const p = await panel(f);
	for (let i = 0; i < 6; i++) await p.key('\x1b[C');
	await p.key('\r');
	assert.match(p.text(), /b-model[\s\S]*关联请求 1 · 未关联 0[\s\S]*\$5\.00/);
	await p.key('\x1b'); await p.key('\x1b'); await p.mounted;
});

test('legacy captures use their own transcript and never link an auxiliary or unrelated request', async t => {
	const f = fixture(t);
	const a = usage('a', 'r', 2), b = usage('b', 'r', 3);
	a.message.provider = 'alpha'; b.message.provider = 'beta';
	fs.writeFileSync(f.file, lines(a, upstream('r', 'one')));
	fs.writeFileSync(f.file + '.other.jsonl', lines(b, upstream('r', 'two')));
	fs.writeFileSync(f.file + '.orphan.jsonl', lines(upstream('r', 'orphan'), upstream('aux', 'side'),
		{ type: 'model_usage', timestamp: Date.now(), responseId: 'aux', usage: { input: 1, output: 2, cost: 4 } }));
	const r = await f.run('up');
	assert.deepEqual(Object.fromEntries(r.recent.map(o => [o.reported, o.cost])), { one: 2, two: 3, orphan: undefined, side: undefined });
	assert.equal(r.upSummary.covered, 2);
});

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

test('fork copies are billed to the ancestor even when the active copy has a reset cost', async t => {
	const f = fixture(t);
	const original = f.file + '.parent.jsonl';
	const inherited = [usage('a', undefined, 3), usage('b', 'with-id', 5)];
	fs.writeFileSync(original, lines({ type: 'session', id: 'root' }, ...inherited));
	f.branch.push(...inherited, usage('c', 'new', 2));
	fs.writeFileSync(f.file, lines({ type: 'session', id: 'fork', parentSession: original, forkedAt: 'b' }, ...f.branch));
	for (const mode of ['today', 'session', 'daily 1']) assert.equal((await f.run(mode)).summary[0].totals.cost, 10);
	await f.event('session_start');
	assert.match(f.widget(), /今日.*\$10.00/);
	const copy = structuredClone(f.branch);
	for (const e of copy) e.message.usage.cost = 0;
	fs.writeFileSync(f.file + '.copy.jsonl', lines({ type: 'session', id: 'next', parentSession: 'fork', inheritedThroughEntryId: 'c' }, ...copy));
	const sessions = (await f.run('sessions')).sections[0].rows;
	assert.deepEqual(sessions.map(r => r.totals.cost), [8, 2]);
	fs.unlinkSync(original);
	assert.equal((await f.run('today')).summary[0].totals.cost, 10);
});

test('an unsaved fork is deduplicated on the first widget render before it reaches disk', async t => {
	const f = fixture(t);
	const parent = f.file + '.original.jsonl';
	const first = usage('a', undefined, 3);
	fs.writeFileSync(parent, lines(first));
	f.ctx.sessionManager.getHeader = () => ({ parentSession: parent });
	f.branch.push(first, usage('b', undefined, 2));
	await f.event('session_start');
	assert.match(f.widget(), /会话.*\$5.00[\s\S]*今日.*\$5.00/);
});
test('fork entry IDs are scoped to lineage and an empty rewind copies nothing', async t => {
	const f = fixture(t);
	const aux = { type: 'model_usage', id: 'same', timestamp: Date.now(), usage: { input: 1, output: 2, cost: 3 } };
	const write = (name, meta, entry) => fs.writeFileSync(f.file + name + '.jsonl', lines({ type: 'session', id: name, ...meta }, entry));
	write('root', {}, aux);
	write('copy', { branchOf: 'root', forkedAt: 'same' }, aux);
	write('independent', {}, aux);
	write('rewind', { parentSession: 'root', forkedAt: null }, aux);
	write('fresh', { parentSession: 'root' }, { ...aux, timestamp: aux.timestamp - 1 });
	assert.equal((await f.run('daily 1')).summary[0].totals.cost, 12);
});

test('host tokensMissing is unknown, not free, across projections, UI, and exported subtotals', async t => {
	const f = fixture(t);
	const missing = usage('unknown', 'unknown', { total: 0 });
	missing.message.provider = 'cloud';
	Object.assign(missing.message.usage, { input: 0, output: 0, cacheRead: 0, tokensMissing: true });
	f.branch.push(prompt('turn'), missing, upstream('unknown'));
	await f.run('today');
	assert.match(f.plain(), /今日合计 +请求 1 +输入 — +输出 — +缓存 — +—/);
	assert.equal((await f.run('up')).recent[0].cost, undefined);
	await f.run('efficiency');
	assert.doesNotMatch(f.plain(), /零用量/);
	assert.match(f.plain(), /请求平均输入 — · 输入输出比 —/);
	await f.run('budget set cloud 20 10');
	await f.run('budget');
	assert.match(f.plain(), /月末预测 —[\s\S]*进度 —/);
	const free = usage('free', 'free', 0);
	free.message.provider = 'cloud';
	fs.writeFileSync(f.file, lines(missing, free));
	await f.run('month');
	assert.match(f.plain(), /输入 ≥10 +输出 ≥3 +缓存 — +≥\$0\.00/);
	assert.match(f.plain(), /预计全月 —/);
	await f.event('session_start');
	assert.match(f.widget(), /今日.*缓存 +—.*≥\$0\.00/);
	let target;
	f.ctx.ui.confirm = async (_, file) => { target = file; return true; };
	await f.run('export json 7');
	const { records } = JSON.parse(fs.readFileSync(target));
	const total = records[0];
	assert.deepEqual([total.inputTokens, total.outputTokens, total.cacheReadTokens, total.hitRate, total.costUsd], [null, null, null, null, null]);
	assert.deepEqual([total.requests, total.unknownTokenCount, total.knownInputTokens, total.knownCostUsd], [2, 1, 10, 0]);
	assert.equal(records.find(r => r.section === 'cache').estimatedNetUsd, null);
	await f.run('export csv 7');
	const [header, row] = fs.readFileSync(target, 'utf8').split('\r\n').map(s => s.split(','));
	assert.equal(row[header.indexOf('inputTokens')], '');
	assert.equal(row[header.indexOf('knownInputTokens')], '10');
});

test('omitted cache read breaks the alert streak but preserves known charges and output', async t => {
	const f = fixture(t);
	await f.run('alerts cache 70 2');
	f.notifications.length = 0;
	const add = async (id, cacheReadMissing) => {
		const r = usage(id, id, { total: 1, input: 1, cacheRead: 0 });
		Object.assign(r.message.usage, { cacheRead: 0, cacheReadMissing });
		f.branch.push(r);
		await f.event('turn_end');
	};
	await add('a', false); await add('b', true); await add('c', false);
	assert.deepEqual(f.notifications, []);
	await f.run('cache');
	assert.match(f.plain(), /输出 9 +缓存 — +\$3\.00/);
	assert.match(f.plain(), /读取费用 — .*预计净节省 —/);
	await add('d', false);
	assert.match(f.notifications.at(-1), /连续 2 次/);
	let target;
	f.ctx.ui.confirm = async (_, file) => { target = file; return true; };
	await f.run('export json 1');
	const { records: [r] } = JSON.parse(fs.readFileSync(target));
	assert.deepEqual([r.outputTokens, r.unknownCacheReadCount, r.cacheReadTokens, r.hitRate, r.costUsd], [12, 1, null, null, 4]);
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

test('committed damage suppresses projections across cached appends, but a pending tail does not', async t => {
	const f = fixture(t);
	t.mock.timers.enable({ apis: ['Date'], now: +new Date(2025, 4, 10, 12) });
	const entry = usage('a', 'a', 3);
	fs.writeFileSync(f.file, lines(entry) + ' \r\n{"type":');
	await f.run('month');
	assert.match(f.plain(), /预计全月 \$/);
	fs.appendFileSync(f.file, '\n' + lines(usage('b', 'b', 2)));
	assert.equal((await f.run('month')).summary[0].totals.cost, 5);
	assert.match(f.plain(), /预计全月 —/);
	assert.match(f.notifications.at(-1), /不完整/);
	fs.appendFileSync(f.file, lines(usage('c', 'c', 1)));
	await f.run('budget');
	assert.match(f.plain(), /日志不完整[\s\S]*月末预测 —/);
	let target;
	f.ctx.ui.confirm = async (_, file) => { target = file; return true; };
	await f.run('export json 7');
	assert.equal(JSON.parse(fs.readFileSync(target)).meta.incomplete, true);
	fs.writeFileSync(f.file, lines(entry));
	await f.run('month');
	assert.match(f.plain(), /预计全月 \$/);
});

test('missing and corrupt task transcripts invalidate forecasts until recovered on disk and branch', async t => {
	const f = fixture(t);
	t.mock.timers.enable({ apis: ['Date'], now: +new Date(2025, 4, 10, 12) });
	const task = { type: 'message', id: 'tool', timestamp: Date.now(), message: {
		role: 'toolResult', toolName: 'task', details: { async: { jobId: 'worker' } },
	} };
	fs.writeFileSync(f.file, lines(usage('a', 'a', 4), task));
	await f.run('month');
	assert.match(f.plain(), /预计全月 —/);
	assert.match(f.notifications.at(-1), /不完整/);
	fs.unlinkSync(f.file);
	f.branch.push(usage('b', 'b', 3), task);
	await f.run('month');
	assert.match(f.plain(), /预计全月 —/);
	const child = path.join(f.file.slice(0, -6), 'worker.jsonl');
	fs.mkdirSync(path.dirname(child));
	fs.writeFileSync(child, 'broken\n' + lines(usage('c', 'c', 2)));
	assert.equal((await f.run('month')).summary[0].totals.cost, 5);
	assert.match(f.plain(), /预计全月 —/);
	fs.writeFileSync(child, lines(usage('c', 'c', 2)));
	await f.run('month');
	assert.match(f.plain(), /预计全月 \$/);
});

test('append across UTF-8 and chunk boundaries, unfinished line and final newline', async t => {
	const f = fixture(t);
	const first = usage('a', '1', 1);
	first.message.content = '大'.repeat(100000);
	fs.writeFileSync(f.file, lines(first) + 'not JSON\r\n');
	assert.equal((await f.run('today')).summary[0].totals.cost, 1);
	const second = usage('b', '2', 2);
	second.message.model = '模型';
	const bytes = Buffer.from(JSON.stringify(second));
	const cut = bytes.indexOf('模') + 1;
	fs.appendFileSync(f.file, bytes.subarray(0, cut));
	assert.equal((await f.run('today')).summary[0].totals.cost, 1);
	fs.appendFileSync(f.file, bytes.subarray(cut));
	assert.equal((await f.run('today')).models[0].model, '模型');
	fs.appendFileSync(f.file, '\r\n' + lines(usage('c', '3', 3)));
	assert.equal((await f.run('today')).summary[0].totals.cost, 6);
	assert.equal((await f.run('daily 7')).summary[0].totals.requests, 3);
});

test('truncate, larger rewrite, replacement and deletion evict stale usage', async t => {
	const f = fixture(t);
	fs.writeFileSync(f.file, lines(usage('a', '1', 1), usage('b', '2', 2)));
	assert.equal((await f.run()).summary[0].totals.cost, 3);
	fs.writeFileSync(f.file, lines(usage('c', '3', 4)));
	assert.equal((await f.run()).summary[0].totals.cost, 4);
	fs.writeFileSync(f.file, lines(usage('d', '4', 5), usage('e', '5', 6)));
	assert.equal((await f.run()).summary[0].totals.cost, 11);
	fs.renameSync(f.file, f.file + '.old');
	fs.writeFileSync(f.file, lines(usage('f', '6', 7)));
	assert.equal((await f.run()).summary[0].totals.cost, 7);
	fs.unlinkSync(f.file);
	assert.equal((await f.run()).summary[0].totals.requests, 0);
});

test('a larger rewrite that preserves the old tail invalidates the changed file header', async t => {
	const f = fixture(t);
	const footer = usage('b', 'b', 2);
	footer.message.content = 'x'.repeat(5000);
	fs.writeFileSync(f.file, lines(usage('a', 'a', 1), footer));
	assert.equal((await f.run('today')).summary[0].totals.cost, 3);
	fs.writeFileSync(f.file, lines(usage('a', 'a', 9), footer, usage('c', 'c', 4)));
	assert.equal((await f.run('today')).summary[0].totals.cost, 15);
});

test('a first record larger than one read buffer still protects the file prefix', async t => {
	const f = fixture(t);
	const large = usage('large', 'first', 1);
	large.message.content = '大'.repeat(100000);
	fs.writeFileSync(f.file, lines(large));
	assert.equal((await f.run('today')).summary[0].totals.cost, 1);
	large.message.usage.cost = 9;
	fs.writeFileSync(f.file, lines(large, usage('extra', 'last', 2)));
	assert.equal((await f.run('today')).summary[0].totals.cost, 11);
});

test('manual refresh and compaction rebuild unchanged sample regions without changing preferences', async t => {
	const f = fixture(t);
	const first = usage('first', 'first', 1);
	first.message.content = 'x'.repeat(5000);
	const last = usage('last', 'last', 2);
	last.message.content = 'y'.repeat(300);
	const middle = usage('middle', 'middle', 3);
	const replace = (cost, ...more) => {
		middle.message.usage.cost = cost;
		fs.writeFileSync(f.file, lines(first, middle, last, ...more));
	};
	replace(3);
	await f.event('session_start');
	assert.match(f.widget(), /今日.*\$6.00/);
	const extra = usage('d', 'd', 1);
	replace(8, extra);
	await f.run('refresh');
	assert.match(f.widget(), /今日.*\$12.00/);
	assert.match(f.notifications.at(-1), /已刷新/);
	assert.equal((await f.run('daily 1')).summary[0].totals.cost, 12);
	replace(9, extra, usage('e', 'e', 2));
	await f.event('session_compact');
	assert.match(f.widget(), /今日.*\$15.00/);
	await f.run('widget off');
	replace(4, extra, usage('e', 'e', 2), usage('f', 'f', 1));
	await f.run('refresh');
	assert.equal(f.widget(), undefined);
	assert.equal((await f.run('today')).summary[0].totals.cost, 11);
	assert.deepEqual(f.complete('ref'), ['refresh']);
	await f.run('refresh bad');
	assert.match(f.notifications.at(-1), /参数过多/);
});
test('live counters reconcile a pending response with disk, preserve per-turn identity and reset after a rewind', async t => {
	const f = fixture(t);
	const request = (id, response, cost) => {
		const row = usage(id, response, cost);
		row.message.provider = 'cloud';
		return row;
	};
	fs.writeFileSync(f.file, lines(request('disk', 'shared', 8), request('other', 'other', 3)));
	f.branch.push(prompt('first'), request('a', 'a', 1));
	await f.run('widget detailed');
	const end = () => f.event('message_end', { message: { role: 'assistant' } });
	const check = (turn, session, today) => {
		const card = f.widget(128);
		for (const [key, value] of [['本轮', turn], ['会话', session], ['今日', today]]) {
			assert.ok(card.split('\n').find(l => l.includes(key))?.includes('$' + value + '.00'), card);
		}
	};
	check(1, 1, 12);
	f.branch.push(request('pending', 'shared', 2), request('copy', 'shared', 5));
	await end(); check(3, 3, 6);
	f.branch.push(prompt('next'), request('b', 'a', 7));
	await f.run('session'); await end(); check(7, 3, 6);
	f.branch.push(request('new', 'new', 4), request('new', 'second-id', 9));
	await end(); await f.event('turn_end'); check(11, 7, 10);
	f.branch.splice(2, f.branch.length - 2, prompt('fork'), request('c', 'c', 5));
	await end(); check(5, 6, 17);
	f.branch.push(prompt('empty'));
	await f.event('turn_end'); check(0, 6, 17);
});

test('late child appends update the live session even without new parent rows', async t => {
	const f = fixture(t);
	const dir = f.file.slice(0, -6);
	fs.mkdirSync(dir);
	f.branch.push(prompt('first'), usage('a', 'a', 2));
	await f.run('widget detailed');
	f.branch.push({ type: 'message', id: 'child', timestamp: Date.now(), message: {
		role: 'toolResult', toolName: 'task', details: { async: { jobId: 'worker' } },
	} });
	const child = path.join(dir, 'worker.jsonl');
	fs.writeFileSync(child, lines(usage('child', 'b', 3)));
	await f.event('turn_end');
	assert.match(f.widget(), /本轮.*\$5\.00[\s\S]*今日.*\$5\.00/);
	f.branch.push(prompt('second'), usage('c', 'c', 4));
	await f.event('turn_end');
	fs.appendFileSync(child, lines(usage('late', 'late', 6)));
	await f.event('turn_end');
	assert.match(f.widget(), /本轮.*\$4\.00[\s\S]*会话.*\$15\.00[\s\S]*今日.*\$15\.00/);
});

test('evicted history is reread without dropping costs or displacing recent logs', async t => {
	const f = fixture(t);
	const old = path.join(path.dirname(f.file), 'old.jsonl');
	fs.writeFileSync(old, lines(usage('old', 'old', 3)));
	fs.utimesSync(old, Date.now() / 1000 - 120, Date.now() / 1000 - 120);
	for (let i = 0; i < 128; i++) fs.writeFileSync(f.file + i + '.jsonl', lines(usage('a' + i, 'a' + i, 1)));
	const total = async () => (await f.run('daily 7')).summary[0].totals.cost;
	assert.equal(await total(), 131);
	const open = t.mock.method(fs.promises, 'open');
	assert.equal(await total(), 131);
	assert.deepEqual(open.mock.calls.map(c => c.arguments[0]), [old]);
	fs.appendFileSync(old, lines(usage('late', 'late', 2)));
	assert.equal(await total(), 133);
	assert.equal(await total(), 133);
});

test('busy per-turn alerts cannot evict the day or repeat the current turn after cooldown', async t => {
	const f = fixture(t);
	t.mock.timers.enable({ apis: ['Date'], now: +new Date(2025, 6, 2, 12) });
	await f.run('widget off'); await f.run('alerts daily 1'); await f.run('alerts requests 1');
	f.notifications.length = 0;
	for (let i = 0; i < 4098; i++) {
		f.branch.push(prompt('turn' + i), usage('r' + i, 'id' + i, 1));
		await f.event('turn_end');
	}
	t.mock.timers.tick(301000);
	await f.event('turn_end');
	assert.equal(f.notifications.length, 1);
	f.branch.length = 2;
	await f.event('turn_end');
	assert.equal(f.notifications.length, 2);
	assert.match(f.notifications[1], /本轮 1 请求/);
	assert.doesNotMatch(f.notifications[1], /今日费用/);
});

test('a stale async scan cannot overwrite a branch change or a hidden card', async t => {
	const f = fixture(t);
	fs.writeFileSync(f.file, lines(usage('disk', 'r', 1)));
	f.branch.push(usage('branch', 'a', 2));
	const start = f.event('session_start');
	f.branch[0] = usage('new', 'b', 3);
	await Promise.all([start, f.event('session_tree')]);
	assert.match(f.widget(), /会话.*\$3\.00[\s\S]*今日.*\$4\.00/);
	f.branch.push(usage('last', 'c', 5));
	await f.event('message_end', { message: { role: 'assistant' } });
	assert.match(f.widget(), /会话.*\$8\.00[\s\S]*今日.*\$9\.00/);
	const switching = f.event('session_switch');
	await f.run('widget off');
	await switching;
	assert.equal(f.widget(), undefined);
});

test('widget settings persist across reload, invalid commands leave the last choice intact', async t => {
	const f = fixture(t);
	for (const [option, expected] of [['below', 'belowEditor'], ['off', undefined], ['above', 'aboveEditor']]) {
		await f.run('widget ' + option);
		await f.run('widget wrong');
		assert.match(f.notifications.at(-1), /用法/);
		f.load();
		await f.event('session_start');
		assert.equal(f.placement(), expected);
		if (!expected) {
			await f.event('turn_end');
			assert.equal(f.widget(), undefined);
		} else assert.match(f.widget(), /Token 用量/);
	}
});

test('two loaded windows merge budgets, individual alerts and independent widget fields', async t => {
	const f = fixture(t);
	const file = path.join(f.home, 'ccusage.json');
	fs.writeFileSync(file, '{"future":{"option":true}}');
	const other = f.command();
	f.load();
	await f.run('config budget set Cloud 10 3');
	await other('budget set cloud 5 -');
	await f.run('alerts daily 8');
	await other('config alerts cache 70 3');
	await f.run('widget off');
	await other('config widget compact');
	assert.equal(f.placement(), undefined);
	assert.deepEqual(JSON.parse(fs.readFileSync(file)), {
		future: { option: true }, placement: 'off', mode: 'compact',
		budgets: { Cloud: { limit: 10, subscription: 3 }, cloud: { limit: 5 } },
		alerts: { daily: 8, cache: { percent: 70, consecutive: 3 } },
	});
	await other('budget set Third 7 -');
	await f.run('budget remove Third');
	await other('alerts turn 3');
	await f.run('alerts daily off');
	await other('widget below');
	await f.run('config');
	assert.equal(f.placement(), 'belowEditor');
	assert.match(f.plain(), /下方 · compact[\s\S]*单轮费用 \$3.00[\s\S]*今日费用 关闭[\s\S]*连续 3 次低于 70%/);
	assert.doesNotMatch(f.plain(), /Third/);
});

test('busy settings reject normal and confirmed writes without removing another writer’s lock', async t => {
	const f = fixture(t);
	await f.run('widget below');
	await f.run('alerts requests 2');
	const file = path.join(f.home, 'ccusage.json');
	const snapshot = () => [file, file + '.bak'].map(p => fs.readFileSync(p, 'utf8'));
	const before = snapshot();
	fs.mkdirSync(file + '.lock');
	f.ctx.ui.confirm = async () => true;
	for (const action of ['config widget off', 'alerts off', 'budget set X 1 -', 'config reset', 'config restore']) {
		await f.run(action);
		assert.match(f.notifications.at(-1), /请重试/);
		assert.deepEqual(snapshot(), before);
		assert.equal(f.placement(), 'belowEditor');
	}
	fs.rmdirSync(file + '.lock');
	await f.run('widget off');
	assert.equal(JSON.parse(snapshot()[0]).placement, 'off');
});

test('unified settings preserve legacy choices, reset only on consent, and restore previous preferences', async t => {
	const f = fixture(t);
	const file = path.join(f.home, 'ccusage.json');
	fs.writeFileSync(file, JSON.stringify({ placement: 'belowEditor', mode: 'compact', unrelated: 'private-value' }));
	f.load();
	await f.run('config alerts daily 10');
	await f.run('config budget set Cloud 100 20');
	await f.run('config widget detailed');
	assert.equal(f.placement(), 'belowEditor');
	assert.match(f.widget(), /本轮/);
	const saved = fs.readFileSync(file, 'utf8');
	await f.run('config');
	assert.match(f.plain(), /输入框下方 · detailed[\s\S]*今日费用 \$10.00[\s\S]*Cloud · 预算 100 · 订阅 20/);
	assert.doesNotMatch(f.plain(), /private-value/);
	assert.equal(f.message().excludeFromContext, true);
	f.ctx.ui.confirm = async () => false;
	await f.run('config reset');
	assert.equal(fs.readFileSync(file, 'utf8'), saved);
	assert.equal(f.placement(), 'belowEditor');
	f.ctx.ui.confirm = async () => true;
	await f.run('config reset');
	assert.equal(f.placement(), 'aboveEditor');
	await f.run('config');
	assert.match(f.plain(), /上方 · standard[\s\S]*今日费用 关闭[\s\S]*未配置服务商/);
	await f.run('config restore');
	assert.equal(f.placement(), 'belowEditor');
	assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), JSON.parse(saved));
	f.load();
	await f.run('config');
	assert.match(f.plain(), /Cloud · 预算 100/);
});

test('repair salvages individual rules and amounts, keeps the damaged original and rejects partial backups', async t => {
	const f = fixture(t);
	const file = path.join(f.home, 'ccusage.json');
	const damaged = JSON.stringify({
		mode: 'compact', placement: 'belowEditor', extra: 'untouched',
		alerts: { requests: 0, daily: 4, turn: -1, cache: { percent: 80, consecutive: 1 }, upstream: true, cooldown: 60 },
		budgets: { Alpha: { limit: 30, subscription: -1 }, Beta: { limit: 0, subscription: 0 },
			Good: { limit: 5, subscription: 2 }, 'bad name': { limit: 1 }, Broken: null, Empty: {} },
	});
	fs.writeFileSync(file, damaged);
	fs.writeFileSync(file + '.bak', '{"mode":"standard"}');
	f.load(); await f.event('session_start');
	await f.run('config');
	assert.match(f.plain(), /下方 · compact[\s\S]*今日费用 \$4.00[\s\S]*上游变化 开启[\s\S]*低命中 关闭[\s\S]*Alpha · 预算 30 · 订阅 —[\s\S]*Beta · 预算 — · 订阅 0/);
	await f.run('alerts daily 5');
	assert.match(f.notifications.at(-1), /原设置未改变/);
	f.ctx.ui.confirm = async () => false;
	await f.run('config repair');
	assert.equal(fs.readFileSync(file, 'utf8'), damaged);
	f.ctx.ui.confirm = async () => true;
	await f.run('config repair');
	const repaired = fs.readFileSync(file, 'utf8');
	assert.deepEqual(JSON.parse(repaired), {
		mode: 'compact', placement: 'belowEditor', extra: 'untouched', alerts: { daily: 4, upstream: true, cooldown: 60 },
		budgets: { Alpha: { limit: 30 }, Beta: { subscription: 0 }, Good: { limit: 5, subscription: 2 } },
	});
	assert.equal(fs.readFileSync(file + '.bak', 'utf8'), '{"mode":"standard"}');
	const copy = fs.readdirSync(f.home).find(n => n.startsWith('ccusage.json.damaged-'));
	assert.equal(fs.readFileSync(path.join(f.home, copy), 'utf8'), damaged);
	fs.writeFileSync(file + '.bak', damaged);
	await f.run('config restore');
	assert.match(f.notifications.at(-1), /没有可用/);
	assert.equal(fs.readFileSync(file, 'utf8'), repaired);
	await f.run('config repair');
	assert.match(f.notifications.at(-1), /无需修复/);
});

test('repair of invalid containers does not discard a valid cache rule or unrelated provider', async t => {
	const f = fixture(t);
	const file = path.join(f.home, 'ccusage.json');
	f.ctx.ui.confirm = async () => true;
	const cache = { percent: 75, consecutive: 3 };
	fs.writeFileSync(file, JSON.stringify({ alerts: { cache, cooldown: 0, requests: 5, upstream: 'no' }, budgets: [] }));
	await f.run('config repair');
	assert.deepEqual(JSON.parse(fs.readFileSync(file)).alerts, { cache, requests: 5 });
	fs.writeFileSync(file, JSON.stringify({ alerts: null, budgets: { Keep: { limit: 6 }, Bad: 'x' } }));
	await f.run('config repair');
	const fixed = JSON.parse(fs.readFileSync(file));
	assert.deepEqual(fixed.alerts, {});
	assert.deepEqual(fixed.budgets, { Keep: { limit: 6 } });
});

test('repair preserves usable sections and damaged originals; restore refuses invalid or changed files', async t => {
	const f = fixture(t);
	const file = path.join(f.home, 'ccusage.json');
	const bad = JSON.stringify({ placement: 'off', mode: 'broken', alerts: { daily: 3 }, budgets: { x: { limit: -1 } } });
	fs.writeFileSync(file, bad);
	f.load();
	await f.event('session_start');
	assert.equal(f.placement(), undefined);
	f.ctx.ui.confirm = async () => true;
	await f.run('config repair');
	assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { placement: 'off', mode: 'standard', alerts: { daily: 3 }, budgets: {} });
	const damaged = fs.readdirSync(f.home).find(s => s.startsWith('ccusage.json.damaged-'));
	assert.equal(fs.readFileSync(path.join(f.home, damaged), 'utf8'), bad);
	await f.run('widget below');
	fs.writeFileSync(file, '{');
	await f.run('config restore');
	assert.equal(f.placement(), undefined);
	assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).alerts.daily, 3);
	fs.writeFileSync(file + '.bak', '{');
	await f.run('config restore');
	assert.match(f.notifications.at(-1), /没有可用/);
	f.ctx.ui.confirm = async () => { fs.writeFileSync(file, '{"placement":"belowEditor"}'); return true; };
	await f.run('config reset');
	assert.match(f.notifications.at(-1), /文件发生变化/);
	assert.equal(fs.readFileSync(file, 'utf8'), '{"placement":"belowEditor"}');
});

function interceptSettingsRename(t, intercept) {
	const rename = fs.renameSync;
	const stub = t.mock.method(fs, 'renameSync', (from, to) => {
		if (intercept(from, to)) throw Object.assign(new Error('file in use'), { code: 'EPERM' });
		return rename(from, to);
	});
	syncBuiltinESMExports();
	t.after(() => { stub.mock.restore(); syncBuiltinESMExports(); });
}

test('failed live replacement preserves both files byte for byte and restore can be retried', async t => {
	const f = fixture(t);
	const file = path.join(f.home, 'ccusage.json');
	const backup = file + '.bak';
	const a = '{ "placement": "belowEditor", "mode": "detailed" }\n';
	const b = '{ "placement": "aboveEditor", "alerts": {"daily":4} }\n';
	fs.writeFileSync(file, a); fs.writeFileSync(backup, b);
	f.load(); await f.event('session_start');
	f.ctx.ui.confirm = async () => true;
	let busy = true;
	interceptSettingsRename(t, (_, to) => busy && to === file);
	for (const cmd of ['config restore', 'config reset', 'widget off']) {
		await f.run(cmd);
		assert.match(f.notifications.at(-1), /原设置未改变/);
		assert.equal(f.placement(), 'belowEditor');
		assert.equal(fs.readFileSync(file, 'utf8'), a);
		assert.equal(fs.readFileSync(backup, 'utf8'), b);
		assert.deepEqual(fs.readdirSync(f.home).sort(), ['ccusage.json', 'ccusage.json.bak', 'sessions']);
	}
	busy = false;
	await f.run('config restore');
	assert.equal(f.placement(), 'aboveEditor');
	assert.equal(JSON.parse(fs.readFileSync(file)).alerts.daily, 4);
	assert.equal(fs.readFileSync(backup, 'utf8'), a);
});

test('failed backup rotation rolls back or retains the prior file if rollback is blocked', async t => {
	const f = fixture(t);
	const file = path.join(f.home, 'ccusage.json');
	const backup = file + '.bak';
	await f.run('widget below'); await f.run('alerts daily 4');
	const before = fs.readFileSync(file, 'utf8');
	const original = fs.readFileSync(backup, 'utf8');
	let rejectRollback = false;
	interceptSettingsRename(t, (from, to) => to === backup || rejectRollback && from.startsWith(backup + '.') && to === file);
	await f.run('widget off');
	assert.equal(f.placement(), 'belowEditor');
	assert.equal(fs.readFileSync(file, 'utf8'), before);
	assert.equal(fs.readFileSync(backup, 'utf8'), original);
	assert.match(f.notifications.at(-1), /原设置未改变/);
	rejectRollback = true;
	await f.run('widget off');
	assert.equal(f.placement(), undefined);
	assert.equal(JSON.parse(fs.readFileSync(file)).placement, 'off');
	assert.equal(fs.readFileSync(backup, 'utf8'), original);
	const notice = f.notifications.find(s => s.includes('回滚均失败'));
	assert.ok(notice);
	assert.equal(fs.readFileSync(notice.split('原设置保留在：')[1], 'utf8'), before);
});

test('backup errors and non-interactive recovery never replace live or saved settings', async t => {
	const f = fixture(t);
	await f.run('config widget below');
	const file = path.join(f.home, 'ccusage.json');
	const before = fs.readFileSync(file, 'utf8');
	fs.mkdirSync(file + '.bak');
	f.ctx.ui.confirm = async () => true;
	for (const sub of ['widget off', 'config alerts requests 5', 'config budget set Cloud 100 1', 'config reset']) {
		await f.run(sub);
		assert.match(f.notifications.at(-1), /原设置未改变/);
		assert.equal(fs.readFileSync(file, 'utf8'), before);
		assert.equal(f.placement(), 'belowEditor');
	}
	assert.equal(fs.readdirSync(f.home).some(n => n.endsWith('.tmp')), false);
	f.ctx.hasUI = false;
	await f.run('config reset');
	assert.match(f.notifications.at(-1), /交互确认/);
	assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('bad preferences are not overwritten; write failure preserves last valid placement', async t => {
	const f = fixture(t);
	const config = path.join(f.home, 'ccusage.json');
	for (const invalid of ['{', '{"placement":"side"}']) {
		fs.writeFileSync(config, invalid);
		f.load();
		await f.event('session_start');
		assert.equal(f.placement(), 'aboveEditor');
		assert.match(f.notifications.at(-1), /无法读取/);
		assert.equal(fs.readFileSync(config, 'utf8'), invalid);
	}
	fs.unlinkSync(config);
	fs.mkdirSync(config);
	await f.run('widget below');
	assert.equal(f.placement(), 'aboveEditor');
	assert.match(f.notifications.at(-1), /原设置未改变/);
	assert.deepEqual(fs.readdirSync(f.home).sort(), ['ccusage.json', 'sessions']);
});

function prompt(id) {
	return { type: 'message', id, message: { role: 'user', content: 'go' } };
}

test('turn covers tool loops, retries, interruptions, resume and branch changes', async t => {
	const f = fixture(t);
	f.branch.push(usage('old', 'old', 50));
	assert.equal((await f.run('turn')).summary[0].totals.requests, 0);
	const retry = usage('r', 'retry', 3);
	retry.message.stopReason = 'aborted';
	f.branch.push(prompt('user'), usage('a', '1', 2), { type: 'message', message: { role: 'user', synthetic: true } }, retry, retry,
		{ type: 'model_usage', id: 'aux', timestamp: Date.now(), usage: { input: 1, output: 3, cost: 1 } });
	await f.event('turn_end');
	f.load();
	const totals = (await f.run('turn')).summary[0].totals;
	assert.equal(totals.requests, 3);
	assert.equal(totals.cost, 6);
	assert.match(f.text(), /本轮.*\$6\.00/);
	f.branch.push(prompt('next'));
	assert.equal((await f.run('turn')).summary[0].totals.cost, 0);
	f.branch.pop();
	await f.event('session_tree');
	assert.equal((await f.run('turn')).summary[0].totals.cost, 6);
});

test('a fresh nested transcript counts across midnight even if both its ancestors are idle', async t => {
	const f = fixture(t);
	const now = +new Date(2026, 0, 1, 1);
	t.mock.timers.enable({ apis: ['Date'], now });
	const past = new Date(2025, 11, 28, 23);
	const spawn = id => ({ type: 'message', id, timestamp: +past, message: {
		role: 'toolResult', toolName: 'task', details: { async: { jobId: id } },
	} });
	const main = f.file + '.old.jsonl';
	const folder = main.slice(0, -6);
	const child = path.join(folder, 'worker.jsonl');
	const nested = path.join(folder, 'worker', 'sub.jsonl');
	fs.mkdirSync(path.dirname(nested), { recursive: true });
	fs.writeFileSync(main, lines({ type: 'session', cwd: '/work/owner' }, usage('a', 'parent', 20, +past), spawn('worker')));
	fs.writeFileSync(child, lines(usage('b', 'old', 3, +past), spawn('sub')));
	fs.writeFileSync(nested, lines(usage('c', 'sub', 7)));
	for (const file of [main, child]) fs.utimesSync(file, past, past);
	fs.utimesSync(nested, new Date(now), new Date(now));
	await f.event('session_start');
	assert.match(f.widget(), /今日.*\$7.00/);
	fs.appendFileSync(child, lines(usage('d', 'worker', 5)));
	fs.utimesSync(child, new Date(now), new Date(now));
	fs.writeFileSync(path.join(folder, 'unlinked.jsonl'), lines(usage('u', 'unlinked', 80)));
	for (const mode of ['daily 1', 'today', '', 'week', 'month', 'project 1']) {
		const report = await f.run(mode);
		assert.equal(report.summary[0].totals.cost, 12, mode);
		if (mode === 'project 1') assert.equal(report.sections[0].rows[0].label, 'owner');
	}
	assert.equal((await f.run('daily 7')).summary[0].totals.cost, 35);
	fs.unlinkSync(nested);
	assert.equal((await f.run('daily 1')).summary[0].totals.cost, 5);
});
test('task rollup and async transcript are each charged once to their initiating turn', async t => {
	const f = fixture(t);
	const folder = f.file.slice(0, -6);
	fs.mkdirSync(folder);
	fs.writeFileSync(path.join(folder, 'sync.jsonl'), lines(usage('duplicate', 'x', 13)));
	fs.writeFileSync(path.join(folder, 'worker.jsonl'), lines(usage('child', 'ch', 5)));
	const task = { type: 'message', id: 'task', timestamp: Date.now(), message: { role: 'toolResult', toolName: 'task', details: {
		usage: { input: 30, output: 20, cost: { total: 13 } }, results: [{ id: 'sync', requests: 3 }],
		progress: [{ id: 'sync' }, { id: 'worker' }], async: { jobId: 'worker' },
	} } };
	f.branch.push(prompt('go'), usage('a', 'parent', 2), task);
	fs.writeFileSync(f.file, lines(...f.branch));
	for (const mode of ['turn', 'today']) {
		const total = (await f.run(mode)).summary[0].totals;
		assert.equal(total.cost, 20);
		assert.equal(total.requests, 5);
	}
	f.branch.push(prompt('next'), usage('b', 'next', 7));
	fs.appendFileSync(path.join(folder, 'worker.jsonl'), lines(usage('late', 'late', 9)));
	assert.equal((await f.run('turn')).summary[0].totals.cost, 7);
	assert.equal((await f.run('today')).summary[0].totals.cost, 36);
	assert.deepEqual((await f.run('session')).sections[0].rows.map(x => x.totals.cost), [29, 7]);
	assert.deepEqual((await f.run('sessions')).sections[0].rows.map(x => x.totals.cost), [36]);
});

test('three modes persist independently from placement and read old preferences', async t => {
	const f = fixture(t);
	fs.writeFileSync(path.join(f.home, 'ccusage.json'), '{"placement":"belowEditor"}');
	f.branch.push(usage('before', 'before', 5), prompt('user'), usage('now', 'now', 2), upstream('now'));
	f.load();
	await f.event('session_start');
	assert.equal(f.widget().split('\n').length, 4);
	assert.doesNotMatch(f.widget(), /本轮/);
	await f.run('widget detailed');
	assert.equal(f.placement(), 'belowEditor');
	assert.equal(f.widget().split('\n').length, 5);
	assert.match(f.widget(), /本轮 +1 请求.*\$2.00[\s\S]*会话 +2 请求.*\$7.00/);
	await f.run('widget off');
	await f.run('widget compact');
	f.load();
	await f.event('session_start');
	assert.equal(f.widget(), undefined);
	await f.run('widget above');
	assert.doesNotMatch(f.widget(), /\n/);
	assert.match(f.widget(), /本轮 \$2.00.*会话 \$7.00.*今日 \$7.00.*缓存 90.0%.*上游 model/);
	await f.run('widget standard');
	assert.equal(f.widget().split('\n').length, 4);
});

test('narrow cards keep amounts intact and reports respect terminal width', async t => {
	const f = fixture(t);
	f.branch.push(prompt('u'), usage('a', 'one', 12345.67), upstream('one', '超长模型'.repeat(20)));
	const widths = [1, 6, 12, 16, 18, 20, 23, 25, 30, 31, 33, 36, 48, 60, 80, 132];
	function fits(text, width) {
		for (const line of text.split('\n')) {
			const cells = [...line].reduce((n, c) => n + (/\p{Script=Han}/u.test(c) ? 2 : 1), 0);
			assert.ok(cells <= width, width + ': ' + line);
		}
	}
	for (const mode of ['standard', 'compact', 'detailed']) {
		await f.run('widget ' + mode);
		for (const width of widths) {
			const rendered = f.widget(width);
			fits(rendered, width);
			if (width >= 16) assert.match(rendered, /\$12345\.67/);
		}
	}
	assert.match(f.widget(36), /上游不一致/);
	for (const cmd of ['', 'daily 3', 'turn', 'today', 'model', 'up']) {
		await f.run(cmd);
		for (const width of widths) fits(f.text(width), width);
	}
});

test('only confirmed mismatches and low cache use warning color, never normal costs', async t => {
	const codes = { warning: 33, success: 32, dim: 90 };
	const f = fixture(t, { ...theme, fg: (key, s) => codes[key] ? '\x1b[' + codes[key] + 'm' + s + '\x1b[0m' : s });
	f.branch.push(usage('a', 'one', 9), upstream('one'));
	await f.event('session_start');
	assert.ok(f.widget().includes('\x1b[32m上游 model'));
	assert.ok(f.widget().includes('\x1b[32m90.0%'));
	for (const cmd of ['today', 'model', 'up', 'daily 1']) {
		await f.run(cmd);
		assert.ok(!f.text().includes('\x1b[33m'));
	}
	const low = usage('b', 'two', undefined);
	low.message.usage.cacheRead = 0;
	f.branch.push(prompt('q'), low, upstream('two', 'other'));
	await f.run('widget detailed');
	assert.ok(f.widget().includes('\x1b[33m上游 model→other'));
	assert.ok(f.widget().includes('\x1b[33m0.0%'));
	assert.ok(f.widget().includes('\x1b[90m—'));
});

test('help, full argument replacements, aliases and explicit invalid argument errors', async t => {
	const f = fixture(t);
	assert.deepEqual(f.complete('tu'), ['turn']);
	assert.deepEqual(f.complete('widget d'), ['widget detailed']);
	assert.ok(f.complete('up ').includes('up 15'));
	for (const input of ['up', 'day', 'up 1', 'upstream 2', 'daily 3', 'day 9']) assert.equal(f.complete(input), undefined);
	assert.ok(f.complete('daily ').includes('daily 365'));
	assert.equal(f.complete('today '), undefined);
	await f.run('widget compact');
	await f.run('help');
	assert.match(f.text(), /daily .*365[\s\S]*当前：compact[\s\S]*detailed/);
	assert.equal((await f.run('day 3')).days.length, 3);
	assert.equal((await f.run('今日')).kind, 'today');
	for (const arg of ['typo', 'daily -1', 'up 0', 'daily 1.5', 'model 7', 'widget off extra']) {
		assert.equal(await f.run(arg), undefined);
		assert.match(f.notifications.at(-1), /用法|help/);
	}
	assert.match(f.widget(), /本轮/);
});

test('coverage, valid returns and comparable model agreement have distinct denominators', async t => {
	const f = fixture(t);
	for (let i = 0; i < 100; i++) {
		f.branch.push(usage('m' + i, String(i), 1));
		if (i < 90) f.branch.push(upstream(String(i), i < 80 ? 'model' : i < 85 ? 'other' : '  '));
	}
	f.branch.push(upstream('0'), { type: 'model_usage', timestamp: Date.now(), usage: { input: 5, output: 1, cost: 5 } });
	const overview = (await f.run()).upstream;
	assert.match(f.text(), /覆盖率 90.0%.*有效返回率 94.4%.*一致率 94.1%/);
	const { upSummary: s, recent } = await f.run('up 1');
	assert.deepEqual(s, overview);
	assert.equal(recent.length, 1);
	assert.deepEqual([s.covered, s.requests, s.matched, s.mismatch, s.missing], [90, 100, 80, 5, 5]);
	assert.match(f.plain(), /覆盖率 90.0%.*有效返回率 94.4%.*一致率 94.1%/);
});

test('orphan, unknown and missing upstream names never create mismatches or inflate coverage', async t => {
	const f = fixture(t);
	let s = (await f.run('up')).upSummary;
	assert.deepEqual([s.coverage, s.returnRate, s.rate], ['—', '—', '—']);
	const orphan = upstream('orphan');
	delete orphan.data.requested;
	f.branch.push(usage('a', '1', 1), usage('b', undefined, 1), orphan, upstream('1', ''));
	s = (await f.run('up')).upSummary;
	assert.deepEqual([s.coverage, s.returnRate, s.rate], ['50.0%', '50.0%', '—']);
	assert.deepEqual([s.unidentified, s.mismatch, s.missing], [1, 0, 1]);
	assert.match(f.text(35), /一致率 —/);
});

test('projects merge working directories across logs, distinguish duplicate names and include pending usage', async t => {
	const f = fixture(t);
	f.ctx.cwd = 'E:/A/Demo';
	const header = cwd => ({ type: 'session', cwd });
	fs.writeFileSync(f.file, lines(header('e:/a/demo'), usage('a', 'r', 2)));
	fs.writeFileSync(f.file + '.jsonl', lines(header('E:/B/demo'), usage('a', 's', 5)));
	f.branch.push(usage('a', 'r', 2), usage('b', 't', 1));
	const result = await f.run('project 7');
	assert.deepEqual(result.sections[0].rows.map(r => r.totals.cost), [5, 3]);
	assert.match(f.text(), /项目排名/);
	assert.deepEqual(f.complete('project c'), ['project current']);
	assert.equal((await f.run('project current')).summary[0].totals.cost, 3);
	fs.appendFileSync(f.file, lines(usage('new', 'new', 4)));
	assert.equal((await f.run('project current')).summary[0].totals.cost, 7);
});

test('session analysis separates pre-prompt costs, aggregates retries and ranks parent sessions', async t => {
	const f = fixture(t);
	f.branch.push(usage('initial', 'x', 8), prompt('p'), usage('a', 'a', 2), usage('b', 'b', 3), prompt('q'), usage('c', 'c', 1));
	fs.writeFileSync(f.file, lines(...f.branch));
	fs.writeFileSync(f.file + '.jsonl', lines({ type: 'session', id: 'other' }, usage('z', 'z', 23)));
	const r = await f.run('session');
	assert.deepEqual(r.summary.map(x => x.totals.cost), [14, 1]);
	assert.match(f.text(), /用户轮次 2 · 每轮请求 1.5 · 每轮费用 \$3.00/);
	assert.match(f.plain(), /单轮峰值 第 1 轮 · \$5.00/);
	assert.equal(f.complete('session'), undefined);
	const rank = await f.run('sessions 7');
	assert.deepEqual(rank.sections[0].rows.map(x => x.totals.cost), [23, 14]);
	assert.match(f.text(), /other/);
});

test('same model across providers splits by recorded provider and preserves unpriced usage', async t => {
	const f = fixture(t);
	const a = usage('a', 'a', 2);
	const b = usage('b', 'b', 5);
	a.message.provider = 'local';
	b.message.provider = 'cloud';
	fs.writeFileSync(f.file, lines(a, b));
	f.branch.push(a, usage('c', 'c', undefined));
	const report = await f.run('provider 7');
	assert.deepEqual(report.sections[0].rows.map(x => [x.label, x.totals.cost]), [['cloud', 5], ['local', 2], ['未知', 0]]);
	assert.equal(report.summary[0].totals.requests, 3);
	assert.match(f.text(), /cloud \/ model/);
	assert.match(f.plain(), /未知 \/ model.*—/);
});

test('Monday week and leap month windows exclude neighboring dates and retain empty months', async t => {
	const now = +new Date(2024, 2, 3, 13);
	t.mock.timers.enable({ apis: ['Date'], now });
	const f = fixture(t);
	for (const [i, ts] of [new Date(2023, 11, 31), new Date(2024, 1, 25, 23, 59), new Date(2024, 1, 26), new Date(2024, 1, 29, 23, 59), new Date(2024, 2, 1)].entries()) {
		f.branch.push(usage(String(i), undefined, 1, +ts));
	}
	assert.equal((await f.run('week')).summary[0].totals.requests, 3);
	assert.equal((await f.run('month')).summary[0].totals.requests, 1);
	const leap = await f.run('month 2024-02');
	assert.equal(leap.sections[0].rows.length, 29);
	assert.equal(leap.summary[0].totals.requests, 3);
	assert.match(f.text(), /2024-02-29/);
	const monthly = await f.run('monthly 4');
	assert.deepEqual(monthly.sections[0].rows.map(r => r.totals.requests), [1, 3, 0, 1]);
	assert.equal((await f.run('monthly 100')).sections[0].rows.length, 36);
	assert.equal(f.complete('month'), undefined);
	for (const arg of ['month 2024-04', 'month 2023-13', 'month 2023-2', 'monthly 0']) {
		assert.equal(await f.run(arg), undefined);
		assert.match(f.notifications.at(-1), /用法/);
	}
});

test('same-clock comparisons exclude later spend; monthly average accounts for fractional days', async t => {
	t.mock.timers.enable({ apis: ['Date'], now: +new Date(2024, 4, 8, 12) });
	const f = fixture(t);
	for (const [day, hour, cost] of [[8, 11, 15], [7, 12, 5], [7, 13, 4], [1, 12, 3], [1, 13, 3]]) {
		f.branch.push(usage(String(day) + hour, undefined, cost, +new Date(2024, 4, day, hour)));
	}
	assert.deepEqual((await f.run('today')).summary.map(r => r.totals.cost), [15, 5]);
	assert.match(f.text(), /同期费用变化 \+200.0%/);
	assert.deepEqual((await f.run('week')).summary.map(r => r.totals.cost), [24, 3]);
	await f.run('month');
	assert.match(f.plain(), /日均费用 \$4.00 · 预计全月 \$124.00/);
	assert.match(f.text(), /无基数/);
	f.branch.push(usage('missing', 'm', undefined));
	await f.run('month');
	assert.match(f.plain(), /预计全月 —/);
});

test('month end compares only overlapping dates, leaving full totals unchanged', async t => {
	t.mock.timers.enable({ apis: ['Date'], now: +new Date(2024, 2, 31, 12) });
	const f = fixture(t);
	f.branch.push(usage('feb', 'a', 2, +new Date(2024, 1, 29, 23)), usage('mar', 'b', 4, +new Date(2024, 2, 29)), usage('last', 'c', 10));
	assert.deepEqual((await f.run('month')).summary.map(r => r.totals.cost), [14, 4, 2]);
	assert.match(f.text(), /同期费用变化 \+100.0%/);
	await f.run('month 2024-02');
	assert.doesNotMatch(f.plain(), /预计全月|同期/);
});

test('orchestration tokens join the billed buckets once without repricing or treating totalTokens as an extra amount', async t => {
	const f = fixture(t);
	const r = usage('main', 'r', { total: 4, input: 2, cacheRead: 1, output: 1 });
	r.message.provider = 'remote';
	Object.assign(r.message.usage, { orchestration: { input: 10, output: 7, cacheRead: 10 }, totalTokens: 130 });
	f.branch.push(prompt('u'), r, upstream('r'));
	fs.writeFileSync(f.file, lines(r));
	const expected = { requests: 1, input: 20, output: 10, cacheRead: 100, cacheWrite: 0, cost: 4 };
	for (const mode of ['today', 'turn', 'session', 'provider', 'cache']) {
		assert.deepEqual((await f.run(mode)).summary[0].totals, expected, mode);
	}
	assert.match(f.plain(), /缓存 83\.3%[\s\S]*总输入 120[\s\S]*预计净节省 \$9\.00/);
	assert.equal((await f.run('up')).recent[0].cost, 4);
	let target;
	f.ctx.ui.confirm = async (_, file) => { target = file; return true; };
	await f.run('export json 7');
	const { records } = JSON.parse(fs.readFileSync(target));
	const c = records.find(r => r.section === 'cache');
	assert.deepEqual([c.inputTokens, c.outputTokens, c.cacheReadTokens, c.costUsd, c.estimatedNetUsd], [20, 10, 100, 4, 9]);
	const extra = { input: 1, output: 2, cost: 3, orchestration: { output: 5 } };
	f.branch.push({ type: 'model_usage', id: 'aux', timestamp: Date.now(), usage: extra },
		{ type: 'message', id: 'task', timestamp: Date.now(), message: { role: 'toolResult', toolName: 'task', details: {
			usage: extra, results: [{ requests: 2 }],
		} } });
	assert.deepEqual((await f.run('turn')).summary[0].totals, { ...expected, requests: 4, input: 22, output: 24, cost: 10 });
});

test('cache benefits use each request price and include writes, not just read hit rate', async t => {
	const f = fixture(t);
	const a = usage('a', 'r', { total: 3, input: 1, cacheRead: 0.5, cacheWrite: 1.5 });
	a.message.usage.cacheWrite = 10;
	const b = usage('b', 's', { total: 3, input: 2, cacheRead: 1 });
	b.message.model = 'other';
	fs.writeFileSync(f.file, lines(a, b));
	const r = await f.run('cache 7');
	assert.match(f.text(), /总输入 210 · 非缓存 20 · 缓存读取 180 · 写入 10/);
	assert.match(f.plain(), /读取费用 \$1.50 · 写入费用 \$1.50 · 预计净节省 \$25.00/);
	assert.equal(r.sections[0].rows.length, 2);
	assert.equal(r.sections[1].rows.length, 7);
	f.branch.push(usage('c', 'unpriced', 1));
	await f.run('cache');
	assert.match(f.text(), /读取费用 —.*预计净节省 —/);
});

test('premium writes report extra cost; zero non-cached input cannot supply a unit price', async t => {
	const f = fixture(t);
	const r = usage('a', 'x', { total: 3, input: 1, cacheWrite: 2 });
	Object.assign(r.message.usage, { cacheRead: 0, cacheWrite: 10 });
	f.branch.push(r);
	await f.run('cache');
	assert.match(f.plain(), /预计额外成本 \$1.00/);
	const cached = usage('b', 'y', { total: 1, input: 0, cacheRead: 1 });
	cached.message.usage.input = 0;
	f.branch.push(cached);
	await f.run('cache');
	assert.match(f.plain(), /读取费用 \$1.00.*预计净节省 —/);
});

test('upstream filters keep scope denominators, sum all matching costs before limiting and show projects', async t => {
	const f = fixture(t);
	const now = +new Date(2025, 7, 5, 12);
	t.mock.timers.enable({ apis: ['Date'], now });
	const old = upstream('old', 'beta');
	old.timestamp = new Date(2025, 5, 1).toISOString();
	f.branch.push(old, usage('x', 'old', 2, Date.parse(old.timestamp)), upstream('ok'), usage('ok', 'ok', 1));
	const recent = upstream('a', 'other');
	const earlier = upstream('b', 'other');
	earlier.timestamp = new Date(now - 500).toISOString();
	fs.writeFileSync(f.file, lines({ type: 'session', cwd: '/work/alpha' }, usage('a', 'a', 3), recent, usage('b', 'b', 5), earlier, upstream('none', ''), usage('n', 'none', 0)));
	const filtered = await f.run('up today mismatch 1');
	assert.equal(filtered.upSummary.count, 4);
	assert.deepEqual(filtered.recent.map(x => [x.cost, x.project]), [[3, 'alpha']]);
	assert.match(f.text(), /不一致 2 条 · 涉及费用 \$8.00/);
	assert.match(f.plain(), /最近变化 .*alpha/);
	assert.deepEqual((await f.run('up session mismatch')).recent.map(x => x.cost), [2]);
	assert.equal((await f.run('up missing')).recent[0].cost, 0);
	assert.doesNotMatch(f.text(), /未观测/);
	assert.match(f.text(), /未返回.*\$0\.00 +未返回/);
	assert.equal((await f.run('up session missing')).recent.length, 0);
	assert.match(f.text(), /没有符合条件/);
	assert.deepEqual(f.complete('up today mis').sort(), ['up today mismatch', 'up today missing']);
	assert.equal(f.complete('up today mismatch 1'), undefined);
	for (const invalid of ['up today session', 'up mismatch missing', 'up 2 3', 'up missing -1']) {
		assert.equal(await f.run(invalid), undefined);
		assert.match(f.notifications.at(-1), /用法/);
	}
});
