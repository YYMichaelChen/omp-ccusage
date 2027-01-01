import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent';

const WIDGET_KEY = 'ccusage-meter';

const commands = [
	['dashboard', '交互式用量分析中心（ui）'],
	['turn', '本轮请求、Token、缓存和费用'],
	['today', '今日按模型和时段汇总'],
	['daily', '最近 N 天明细（默认 30，上限 365）'],
	['week', '本周 · 周一起算'],
	['month', '本月或指定自然月 YYYY-MM'],
	['monthly', '近 N 个自然月（默认 6，上限 36）'],
	['model', '近 30 天模型分析'],
	['provider', '服务商费用及分模型明细 · 默认近 30 天'],
	['cache', '缓存读写、节省估算与命中率趋势 · 默认近 30 天'],
	['project', '项目费用排名 · current 仅看当前项目'],
	['session', '当前分支会话分析与单轮费用'],
	['sessions', '高消耗会话排名 · 默认近 30 天'],
	['upstream', '上游统计 · 条数默认 15，上限 200'],
	['widget', '设置常驻卡片位置和显示模式'],
	['efficiency', '当前分支效率、上下文与压缩变化'],
	['alerts', '设置本地用量提醒 · 默认关闭'],
	['budget', '本月分服务商预算与订阅支出'],
	['export', '确认后导出本地 CSV 或 JSON'],
	['config', '查看、修改和恢复用量偏好'],
	['refresh', '丢弃用量缓存并重新统计'],
	['help', '查看使用帮助'],
] as const;
const dayCommands = new Set(['daily', 'project', 'sessions', 'provider', 'cache']);
const selectors = new Map<string, string[][]>([
	['project', [['current', '当前项目近 30 天']]],
	['upstream', [['mismatch', '确认不一致'], ['missing', '未返回模型名'], ['today', '今日'], ['session', '当前分支']]],
]);

const widgetOptions = [
	['above', '显示在输入框上方'], ['below', '显示在输入框下方'], ['off', '隐藏卡片'],
	['compact', '极简 · 单行'], ['standard', '标准 · 会话和今日'], ['detailed', '详细 · 增加本轮和请求数'],
];
const aliases = new Map([['ui', 'dashboard'], ['今日', 'today'], ['day', 'daily'], ['up', 'upstream'], ['?', 'help']]);

interface UsageFields {
	input?: unknown;
	output?: unknown;
	cacheRead?: unknown;
	cacheWrite?: unknown;
	cost?: unknown;
	tokensMissing?: unknown;
	cacheReadMissing?: unknown;
	orchestration?: { input?: unknown; output?: unknown; cacheRead?: unknown };
}

interface UsageRow {
	transcript?: string;
	turnId?: string;
	child?: boolean;
	prices?: { input?: number; read?: number; write?: number };
	provider?: string;
	turn?: number;
	origin?: Origin;
	requests?: number;
	auxiliary?: boolean;
	ts: number;
	model: string;
	responseId?: string;
	entryId?: string;
	usage: {
		input: number; output: number; cacheRead: number; cacheWrite: number; cost?: number;
		tokensMissing: boolean; cacheReadMissing: boolean;
	};
}

interface ObsRow {
	provider?: string;
	transcript?: string;
	entryId?: string;
	origin?: Origin;
	ts: number;
	responseId: string;
	requested?: string;
	reported?: string;
	source?: string;
}

interface UpstreamPair {
	requested?: string;
	reported?: string;
	source?: string;
	count: number;
	cost: number;
	unknownCosts?: number;
}

interface UpstreamRecent {
	project?: string;
	ts: number;
	requested?: string;
	reported?: string;
	source?: string;
	cost?: number;
}

interface UpstreamSummary {
	requests: number;
	covered: number;
	coverage: string;
	returnRate: string;
	unidentified: number;
	count: number;
	matched: number;
	mismatch: number;
	missing: number;
	rate: string;
	pairs: UpstreamPair[];
}

interface Totals {
	unknownCosts?: number;
	unknownTokens?: number;
	unknownCacheReads?: number;
	requests: number;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
}

type MetricRow = {
	label: string;
	totals: Totals;
	highlight?: boolean;
	today?: boolean;
};

interface ModelMetric {
	model: string;
	totals: Totals;
}

interface Analysis {
	kind: 'analysis';
	subtitle: string;
	summary: MetricRow[];
	sections: { title: string; header: string; rows: MetricRow[] }[];
	notes: string[];
}

type ReportModel =
	| Analysis
	| { kind: 'turn'; subtitle: string; summary: MetricRow[] }
	| { kind: 'overview' | 'model'; subtitle: string; summary: MetricRow[]; days?: MetricRow[]; models: ModelMetric[]; totalModelCost: number; upstream?: UpstreamSummary }
	| { kind: 'today'; subtitle: string; summary: MetricRow[]; models: ModelMetric[]; buckets: MetricRow[]; totalModelCost: number; notes?: string[] }
	| { kind: 'daily'; subtitle: string; summary: MetricRow[]; days: MetricRow[] }
	| { kind: 'upstream'; subtitle: string; upSummary: UpstreamSummary; recent: UpstreamRecent[]; filtered?: UpstreamPair[]; notes?: string[] };

interface ThemeLike {
	fg(key: string, text: string): string;
	bg(key: string, text: string): string;
	style(tokens: string, text: string): string;
	bold?(text: string): string;
	symbols: {
		box: {
			topLeft: string;
			topRight: string;
			bottomLeft: string;
			bottomRight: string;
			horizontal: string;
			vertical: string;
			teeRight: string;
			teeLeft: string;
		};
	};
}

type Placement = 'aboveEditor' | 'belowEditor' | 'off';
type WidgetMode = 'compact' | 'standard' | 'detailed';
type ColAlign = 'left' | 'right';

interface ColSpec {
	id: string;
	header: string;
	w: number;
	min: number;
	align: ColAlign;
	flex: number;
	priority: number; // lower survives narrow widths first
	max?: number;
}

function toNum(v: unknown): number {
	return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function recordedPrice(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function toUsageRow(ts: number, model: unknown, u: UsageFields, responseId?: unknown): UsageRow {
	const tokensMissing = u.tokensMissing === true;
	const cacheReadMissing = tokensMissing || u.cacheReadMissing === true;
	// The host splits orchestration counters out, but already includes them in cost.
	const extra = u.orchestration;
	const rawCost = tokensMissing ? undefined : u.cost;
	const value = rawCost && typeof rawCost === 'object' && 'total' in rawCost ? rawCost.total : rawCost;
	const cost = typeof value === 'number' && Number.isFinite(value) ? value : undefined;
	const prices = rawCost && typeof rawCost === 'object' ? rawCost as Record<string, unknown> : undefined;
	return {
		ts,
		model: typeof model === 'string' && model.length > 0 ? model : 'unknown',
		prices: prices ? { input: recordedPrice(prices.input), read: recordedPrice(prices.cacheRead), write: recordedPrice(prices.cacheWrite) } : undefined,
		...(typeof responseId === 'string' && responseId ? { responseId } : {}),
		usage: {
			tokensMissing, cacheReadMissing,
			input: tokensMissing ? 0 : toNum(u.input) + toNum(extra?.input),
			output: tokensMissing ? 0 : toNum(u.output) + toNum(extra?.output),
			cacheRead: cacheReadMissing ? 0 : toNum(u.cacheRead) + toNum(extra?.cacheRead),
			cacheWrite: tokensMissing ? 0 : toNum(u.cacheWrite),
			cost,
		},
	};
}

function toObsRow(ts: number, data: unknown): ObsRow | undefined {
	if (typeof data !== 'object' || data === null || !('responseId' in data) || typeof data.responseId !== 'string' || !data.responseId || !Number.isFinite(ts)) return undefined;
	const pick = (k: string): string | undefined => k in data && typeof Reflect.get(data, k) === 'string' ? String(Reflect.get(data, k)) : undefined;
	const requested = pick('requested')?.trim();
	const reported = pick('reported')?.trim();
	const source = pick('source');
	return {
		ts,
		responseId: data.responseId,
		provider: pick('provider')?.trim() || undefined,
		...(requested ? { requested } : {}),
		...(reported ? { reported } : {}),
		...(source ? { source } : {}),
	};
}

interface Origin {
	file: string;
	project: string;
	hasCwd: boolean;
	session: string;
	parent?: string;
	branchOf?: string;
}
interface SessionData {
	rows: UsageRow[];
	obs: ObsRow[];
	incomplete?: boolean;
	children?: Map<string, TurnRef | undefined>;
	missingChildren?: boolean;
	origin?: Origin;
	lineage?: { sessions: Map<string, Origin>; entries?: Map<string, number> };
}

function readAncestry(origin: Origin, header: { parentSession?: unknown; branchOf?: unknown; forkedAt?: unknown; continuationOf?: unknown }) {
	if (header.forkedAt === null) return;
	const parent = header.parentSession ?? header.continuationOf;
	if (typeof parent === 'string' && parent) {
		origin.parent = path.isAbsolute(parent) ? path.normalize(parent) : parent;
	}
	if (typeof header.branchOf === 'string' && header.branchOf) origin.branchOf = header.branchOf;
}

function projectKey(cwd: string): string {
	if (path.win32.isAbsolute(cwd) && !cwd.startsWith('/')) return path.win32.resolve(cwd).toLowerCase();
	return path.posix.normalize(cwd).replace(/(.+)\/$/, '$1');
}

function makeOrigin(file: string, cwd?: string, session?: string): Origin {
	return { file, hasCwd: !!cwd, project: cwd ? projectKey(cwd) : path.dirname(file), session: session || path.basename(file, '.jsonl') || '临时会话' };
}

function projectLabel(key: string): string {
	return terminalText(path.win32.basename(key) || key);
}

function groupTotals<K>(rows: UsageRow[], key: (row: UsageRow) => K): Map<K, Totals> {
	const groups = new Map<K, Totals>();
	for (const row of rows) {
		const k = key(row);
		let totals = groups.get(k);
		if (!totals) {
			totals = emptyTotals();
			groups.set(k, totals);
		}
		addUsage(totals, row);
	}
	return groups;
}

function ranked(rows: UsageRow[], key: (row: UsageRow) => string): MetricRow[] {
	return Array.from(groupTotals(rows, key), ([label, totals]) => ({ label, totals }))
		.sort((a, b) => b.totals.cost - a.totals.cost || b.totals.requests - a.totals.requests || a.label.localeCompare(b.label));
}

function modelTotals(rows: UsageRow[]): ModelMetric[] {
	return Array.from(groupTotals(rows, r => r.model), ([model, totals]) => ({ model, totals }))
		.sort((a, b) => b.totals.cost - a.totals.cost);
}

interface TurnRef { turn: number; turnId?: string }

// Only IDs and turn numbers survive parsing. A late record can point back to an
// older branch, so the most recent user message alone is not sufficient.
interface TurnIndex {
	count: number;
	current?: TurnRef;
	byId: Map<string, TurnRef>;
}

function startsTurn(entry: object & { type: unknown }): boolean {
	const msg = entry.type === 'message' && 'message' in entry ? entry.message : entry.type === 'custom_message' ? entry : undefined;
	if (!msg || typeof msg !== 'object') return false;
	if ('role' in msg && msg.role === 'user') return !('synthetic' in msg && msg.synthetic) && !('attribution' in msg && msg.attribution === 'agent');
	return 'customType' in msg && typeof msg.customType === 'string' && 'attribution' in msg && msg.attribution === 'user' &&
		['skill-prompt', 'btw-inject', 'collab-prompt'].includes(msg.customType);
}

function collectEntry(data: SessionData, o: unknown, file: string, turn?: TurnRef): void {
	if (!o || typeof o !== 'object' || !('type' in o)) return;
	if (o.type === 'session') {
		if (data.origin?.file === file) {
			if ('cwd' in o && typeof o.cwd === 'string' && o.cwd) {
				data.origin.project = projectKey(o.cwd);
				data.origin.hasCwd = true;
			}
			if ('id' in o && typeof o.id === 'string' && o.id) data.origin.session = o.id;
			if ('parentSession' in o || 'branchOf' in o || 'continuationOf' in o) readAncestry(data.origin, o);
		}
		return;
	}
	const timestamp = 'timestamp' in o ? o.timestamp : undefined;
	const entryTs = typeof timestamp === 'string' ? Date.parse(timestamp) : typeof timestamp === 'number' ? timestamp : NaN;
	const entryId = 'id' in o && typeof o.id === 'string' && o.id ? file + '\0' + o.id : undefined;
	if (o.type === 'custom' && 'customType' in o && o.customType === 'upstream-model' && 'data' in o) {
		const obs = toObsRow(entryTs, o.data);
		if (obs) { obs.origin = data.origin; obs.transcript = file; obs.entryId = entryId; data.obs.push(obs); }
		return;
	}
	const m = o.type === 'model_usage' ? o : o.type === 'message' && 'message' in o ? o.message : undefined;
	if (!m || typeof m !== 'object') return;
	const role = 'role' in m ? m.role : undefined;
	const ts = 'timestamp' in m && typeof m.timestamp === 'number' ? m.timestamp : entryTs;
	if (!Number.isFinite(ts)) return;
	if (role === 'toolResult' && 'toolName' in m && m.toolName === 'task' && 'details' in m) {
		const details = m.details as { usage?: UsageFields; results?: { id?: string; requests?: number }[]; progress?: { id?: string }[]; async?: { jobId?: string; jobIds?: string[] } } | null;
		if (!details) return;
		// The task rollup covers blocking results only. Async spawns have their own transcripts.
		const results = Array.isArray(details.results) ? details.results : [];
		if (details.usage && typeof details.usage === 'object') {
			const row = toUsageRow(ts, 'task 子任务', details.usage);
			row.auxiliary = true;
			row.requests = results.reduce((n, r) => n + toNum(r?.requests), 0) || 1;
			row.origin = data.origin;
			row.entryId = entryId;
			if (turn) Object.assign(row, turn);
			if (data.origin?.file !== file) row.child = true;
			data.rows.push(row);
		}
		if (file.endsWith('.jsonl') && details.async) {
			const ids = Array.isArray(details.progress) && details.progress.length ? details.progress.map(p => p?.id)
				: Array.isArray(details.async.jobIds) ? details.async.jobIds : [details.async.jobId];
			for (const id of ids) {
				if (typeof id !== 'string' || !id || /[\\/:]/.test(id) || results.some(r => r?.id === id)) continue;
				const child = path.join(file.slice(0, -6), id + '.jsonl');
				if (!data.children?.has(child)) (data.children ??= new Map()).set(child, turn);
			}
		}
		return;
	}
	if ((role !== 'assistant' && o.type !== 'model_usage') || !('usage' in m)) return;
	const u = m.usage;
	if (!u || typeof u !== 'object') return;
	if (!('input' in u && 'output' in u) && !('tokensMissing' in u && u.tokensMissing === true)) return;
	const row = toUsageRow(ts, 'model' in m ? m.model : undefined, u, 'responseId' in m ? m.responseId : undefined);
	if (o.type === 'model_usage') row.auxiliary = true;
	if ('provider' in m && typeof m.provider === 'string') row.provider = m.provider.trim();
	row.origin = data.origin;
	row.transcript = file;
	row.entryId = entryId;
	if (turn) Object.assign(row, turn);
	if (data.origin?.file !== file) row.child = true;
	data.rows.push(row);
}

function parseSessionLine(data: SessionData, line: string, file: string, index?: TurnIndex, prior?: TurnIndex): void {
	if (!line.trim()) return;
	let entry: unknown;
	try { entry = JSON.parse(line); } catch {
		if (index) index.current = undefined;
		data.incomplete = true;
		return;
	}
	if (index && entry && typeof entry === 'object' && 'type' in entry && entry.type !== 'session') {
		const id = 'id' in entry && typeof entry.id === 'string' ? entry.id : undefined;
		if (startsTurn(entry)) index.current = { turn: ++index.count, turnId: id };
		else if ('parentId' in entry) {
			const parent = entry.parentId;
			index.current = typeof parent === 'string' ? index.byId.get(parent) ?? prior?.byId.get(parent) : undefined;
		}
		if (id && index.current) index.byId.set(id, index.current);
	}
	collectEntry(data, entry, file, index?.current);
}

// A fork can copy a response-less entry (or reset its cost). Only defer to an
// actual ancestor row; isolated branches and missing parent files retain their usage.
function inheritedRow(row: UsageRow | ObsRow, disk: SessionData): boolean {
	const lineage = disk.lineage;
	if (!row.origin || !row.entryId || !lineage) return false;
	const { sessions } = lineage;
	const origin = sessions.get(row.origin.file) ?? row.origin;
	if (!origin.parent && !origin.branchOf) return false;
	if (!lineage.entries) {
		lineage.entries = new Map();
		for (const records of [disk.rows, disk.obs]) {
			for (const r of records) if (r.entryId) lineage.entries.set(r.entryId, r.ts);
		}
	}
	// Preserve the child transcript suffix, not just its local entry ID.
	const suffix = row.entryId.slice(origin.file.length - '.jsonl'.length);
	let current = origin;
	let copied = false;
	for (let depth = 0; current.parent || current.branchOf; depth++) {
		const ancestor = (current.parent && sessions.get(current.parent)) || (current.branchOf && sessions.get(current.branchOf));
		if (!ancestor) break;
		if (ancestor === origin || depth >= sessions.size) return false;
		const key = ancestor.file.slice(0, -'.jsonl'.length) + suffix;
		if (lineage.entries.get(key) === row.ts) copied = true;
		current = ancestor;
	}
	return copied;
}

function responseKey(row: UsageRow): string | undefined {
	if (!row.responseId || row.auxiliary) return undefined;
	if (row.provider) return JSON.stringify([row.provider, row.responseId]);
	// Older logs may lack a provider. Only coalesce a matching copy of the entry.
	return row.entryId ? JSON.stringify([row.responseId, row.ts, row.entryId.slice(row.entryId.lastIndexOf('\0') + 1)]) : undefined;
}

type LinkedCapture = ObsRow & { record?: UsageRow };

// Resolve after merging the entire range: a later row can make an ID ambiguous.
function linkCaptures(rows: UsageRow[], obs: ObsRow[]): LinkedCapture[] {
	if (!obs.length) return [];
	const candidates = new Map<string, UsageRow | null>();
	function index(key: string, row: UsageRow) {
		candidates.set(key, candidates.has(key) ? null : row);
	}
	for (const row of rows) {
		if (row.auxiliary || !row.responseId) continue;
		index(JSON.stringify([row.transcript, undefined, row.responseId]), row);
		if (row.provider) index(JSON.stringify([row.transcript, row.provider, row.responseId]), row);
	}
	const linked = new Map<UsageRow | ObsRow, LinkedCapture>();
	for (const capture of obs) {
		const record = candidates.get(JSON.stringify([capture.transcript, capture.provider, capture.responseId]));
		if (!record) linked.set(capture, capture);
		else if (!linked.has(record)) linked.set(record, { ...capture, record });
	}
	return [...linked.values()];
}

// Keep the same first-wins policy in report merges and live counters.
class RowIndex {
	private readonly responses = new Set<string>();
	private readonly entries = new Set<string>();

	accept(row: UsageRow, key = responseKey(row)): boolean {
		if (row.entryId && this.entries.has(row.entryId) || key && this.responses.has(key)) return false;
		if (key) this.responses.add(key);
		if (row.entryId) this.entries.add(row.entryId);
		return true;
	}
}

// Branch entries come first: a write to disk may still be pending.
function mergeData(branch: SessionData, disk: SessionData, since: number, until = Infinity): SessionData {
	const index = new RowIndex();
	const rows: UsageRow[] = [];
	const observations = new Map<string, ObsRow>();
	for (const source of [branch, disk]) {
		for (const r of source.rows) {
			if (r.ts < since || r.ts >= until || inheritedRow(r, disk)) continue;
			if (index.accept(r)) rows.push(r);
		}
		for (const o of source.obs) {
			if (o.ts < since || o.ts >= until || inheritedRow(o, disk)) continue;
			const key = JSON.stringify([o.transcript, o.provider, o.responseId]);
			if (!observations.has(key)) observations.set(key, o);
		}
	}
	return { rows, obs: [...observations.values()], incomplete: branch.incomplete || disk.incomplete,
		missingChildren: branch.missingChildren || disk.missingChildren };
}

function incompleteLogs(data: Pick<SessionData, 'incomplete' | 'missingChildren'>): boolean {
	return !!(data.incomplete || data.missingChildren);
}

function upstreamRate(matched: number, count: number): string {
	return count > 0 ? ((matched / count) * 100).toFixed(1) + '%' : '—';
}

function upstreamKey(o: ObsRow | UpstreamPair): string {
	return JSON.stringify([o.requested, o.reported, o.reported ? undefined : o.source]);
}

function buildUpstreamSummary(obs: LinkedCapture[], rows: UsageRow[]): UpstreamSummary {
	let requests = 0;
	let covered = 0;
	for (const r of rows) if (!r.auxiliary) requests++;

	const pairMap = new Map<string, UpstreamPair>();
	let matched = 0;
	let mismatch = 0;
	let missing = 0;
	let unidentified = 0;
	for (const o of obs) {
		if (o.record) covered++;
		if (!o.reported) missing++;
		else if (!o.requested) unidentified++;
		else if (o.reported === o.requested) matched++;
		else mismatch++;

		const key = upstreamKey(o);
		const p: UpstreamPair = pairMap.get(key) ?? { requested: o.requested, reported: o.reported, source: o.source, count: 0, cost: 0 };
		p.count += 1;
		const cost = o.record?.usage.cost;
		if (cost === undefined) p.unknownCosts = (p.unknownCosts ?? 0) + 1;
		else addCost(p, cost);
		pairMap.set(key, p);
	}
	const pairs = [...pairMap.values()].sort((a, b) => b.count - a.count || b.cost - a.cost);
	return {
		count: obs.length, matched, mismatch, missing, unidentified, pairs, requests, covered,
		coverage: upstreamRate(covered, requests),
		returnRate: upstreamRate(obs.length - missing, obs.length),
		rate: upstreamRate(matched, matched + mismatch),
	};
}

function upstreamReport(data: SessionData, scope: string, filter: string | undefined, limit: number): ReportModel {
	const { rows } = data;
	const obs = linkCaptures(rows, data.obs);
	const upSummary = buildUpstreamSummary(obs, rows);
	const different = (o: ObsRow | UpstreamPair) => !!o.requested && !!o.reported && o.requested !== o.reported;
	const match = filter === 'mismatch' ? different : filter === 'missing' ? (o: ObsRow | UpstreamPair) => !o.reported : undefined;
	const selected = match ? obs.filter(match) : obs;
	const filtered = match ? upSummary.pairs.filter(match) : undefined;

	selected.sort((a, b) => b.ts - a.ts);
	const recent = selected.slice(0, limit).map(o => {
		const row = o.record;
		const origin = row?.origin ?? o.origin;
		return { ts: o.ts, requested: o.requested, reported: o.reported, source: o.source,
			project: origin ? projectLabel(origin.project) : '未知', cost: row?.usage.cost };
	});
	const notes: string[] = [];
	const label = filter === 'mismatch' ? '不一致' : filter === 'missing' ? '未返回' : '';
	if (filtered) {
		const total: UpstreamPair = { cost: 0, count: selected.length, unknownCosts: 0 };
		for (const pair of filtered) {
			addCost(total, pair);
			total.unknownCosts = (total.unknownCosts ?? 0) + (pair.unknownCosts ?? 0);
		}
		notes.push(`筛选：${label} ${selected.length} 条 · 涉及费用 ${totalCost(total)}`);
		if (!selected.length) notes.push('没有符合条件的捕获记录');
	}
	if (filter === 'mismatch' && recent.length) {
		const rates = new Map<string, { changes: number; comparable: number }>();
		for (const pair of upSummary.pairs) {
			if (!pair.requested || !pair.reported) continue;
			const t = rates.get(pair.requested) ?? { changes: 0, comparable: 0 };
			t.comparable += pair.count;
			if (different(pair)) t.changes += pair.count;
			rates.set(pair.requested, t);
		}
		const [name, rate] = [...rates].sort(([, a], [, b]) => b.changes / b.comparable - a.changes / a.comparable || b.changes - a.changes)[0];
		notes.push(`不一致率最高 ${terminalText(name)} · ${upstreamRate(rate.changes, rate.comparable)}（${rate.changes}/${rate.comparable}）`);
		const latest = new Date(recent[0].ts);
		notes.push(`最近变化 ${localDayKey(recent[0].ts)} ${latest.toTimeString().slice(0, 5)} · ${recent[0].project}`);
	}
	return { kind: 'upstream', subtitle: scope + (label ? ' · ' + label : '') + ' · ' + limit + ' 条', upSummary, recent, filtered, notes };
}

// Use the decimal spelling of each logged amount, including sub-cent and
// scientific notation. Keep the exact sum outside the serializable report:
// the numeric cost is a projection, never the input to the next addition.
type Cost = { cost: number };
type Decimal = { readonly units: bigint; readonly exponent: number };
const exactCosts = new WeakMap<Cost, Decimal>();

function decimal(value: number): Decimal {
	if (Number.isSafeInteger(value)) return { units: BigInt(value), exponent: 0 };
	const text = String(value);
	const e = text.indexOf('e');
	const digits = e < 0 ? text : text.slice(0, e);
	const point = digits.indexOf('.');
	const places = point < 0 ? 0 : digits.length - point - 1;
	return { units: BigInt(digits.replace('.', '')), exponent: (e < 0 ? 0 : Number(text.slice(e + 1))) - places };
}

function unitsAt(amount: Decimal, exponent: number): bigint {
	return amount.exponent === exponent ? amount.units : amount.units * 10n ** BigInt(amount.exponent - exponent);
}

function addCost(target: Cost, value: number | Cost): void {
	const cost = typeof value === 'number' ? value : value.cost;
	if (!cost) return;
	const part = typeof value === 'number' ? undefined : exactCosts.get(value);
	const previous = exactCosts.get(target);
	if (!previous && !part && !target.cost) {
		target.cost = cost;
		return;
	}
	if (!previous && !part && Number.isSafeInteger(target.cost) && Number.isSafeInteger(cost) && Number.isSafeInteger(target.cost + cost)) {
		target.cost += cost;
		return;
	}
	const a = previous ?? decimal(target.cost);
	const b = part ?? decimal(cost);
	const exponent = Math.min(a.exponent, b.exponent);
	const units = unitsAt(a, exponent) + unitsAt(b, exponent);
	exactCosts.set(target, { units, exponent });
	target.cost = Number(`${units}e${exponent}`);
}

function reachedCost(total: Totals, threshold: number): boolean {
	// A genuinely smaller decimal sum can round to the threshold as a double.
	if (total.cost !== threshold) return total.cost > threshold;
	const sum = exactCosts.get(total);
	if (!sum) return true;
	const limit = decimal(threshold);
	const exponent = Math.min(sum.exponent, limit.exponent);
	return unitsAt(sum, exponent) >= unitsAt(limit, exponent);
}

function snapshotTotals(total: Totals): Totals {
	const copy = { ...total };
	const sum = exactCosts.get(total);
	if (sum) exactCosts.set(copy, sum);
	return copy;
}

function addUsage(t: Totals, row: UsageRow): void {
	const u = row.usage;
	const count = row.requests ?? 1;
	t.requests += count;
	t.input += u.input;
	t.output += u.output;
	t.cacheRead += u.cacheRead;
	t.cacheWrite += u.cacheWrite;
	if (u.tokensMissing) t.unknownTokens = (t.unknownTokens ?? 0) + count;
	if (u.cacheReadMissing) t.unknownCacheReads = (t.unknownCacheReads ?? 0) + count;
	if (u.cost === undefined) t.unknownCosts = (t.unknownCosts ?? 0) + count;
	else addCost(t, u.cost);
}

function emptyTotals(): Totals {
	return { requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
}

function sumRows(rows: UsageRow[]): Totals {
	const t = emptyTotals();
	for (const r of rows) addUsage(t, r);
	return t;
}

function cacheRatio(t: Totals): number | null {
	if (t.unknownCacheReads) return null;
	const denom = totalInput(t);
	return denom > 0 ? t.cacheRead / denom : null;
}

function hitRate(t: Totals): string {
	const r = cacheRatio(t);
	return r === null ? '—' : (r * 100).toFixed(1) + '%';
}

function tokenText(t: Totals, field: 'input' | 'output' | 'cacheRead' | 'cacheWrite' | 'totalInput', exact = false): string {
	const missing = field === 'cacheRead' || field === 'totalInput' ? t.unknownCacheReads : t.unknownTokens;
	if (missing && missing === t.requests) return '—';
	const n = field === 'totalInput' ? totalInput(t) : t[field];
	return (missing ? '≥' : '') + (exact ? String(n) : fmtTokens(n));
}

function fmtTokens(n: number): string {
	if (n >= 1_000_000_000) return (n / 1_000_000_000).toFixed(2) + 'B';
	if (n >= 1_000_000) return (n / 1_000_000).toFixed(2) + 'M';
	if (n >= 1_000) return (n / 1_000).toFixed(1) + 'k';
	return String(Math.round(n));
}

function fmtCost(n: number): string {
	if (n === 0) return '$0.00';
	if (n < 0.01) return '$' + n.toFixed(4);
	return '$' + n.toFixed(2);
}

function totalCost(t: Totals | UpstreamPair): string {
	if (!t.unknownCosts) return fmtCost(t.cost);
	return t.unknownCosts === ('requests' in t ? t.requests : t.count) ? '—' : '≥' + fmtCost(t.cost);
}

function localDayKey(ts: number): string {
	const d = new Date(ts);
	const p = (v: number) => String(v).padStart(2, '0');
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function startOfLocalDay(d: Date, offset = 0): number {
	return new Date(d.getFullYear(), d.getMonth(), d.getDate() + offset).getTime();
}

function monthStart(now: Date, offset = 0): Date {
	return new Date(now.getFullYear(), now.getMonth() + offset, 1);
}

function monthKey(date: Date): string {
	return localDayKey(date.getTime()).slice(0, 7);
}

function cacheCosts(rows: UsageRow[]) {
	let read: Cost | undefined = { cost: 0 };
	let write: Cost | undefined = { cost: 0 };
	let saved: number | undefined = 0;
	for (const { usage, prices, requests } of rows) {
		if (usage.tokensMissing) return { read: undefined, write: undefined, saved: undefined };
		if (usage.cacheReadMissing) read = saved = undefined;
		const cached = usage.cacheRead + usage.cacheWrite;
		if (!cached) continue;
		const rc = usage.cacheRead ? prices?.read : 0;
		const wc = usage.cacheWrite ? prices?.write : 0;
		if (rc === undefined) read = undefined;
		else if (read) addCost(read, rc);
		if (wc === undefined) write = undefined;
		else if (write) addCost(write, wc);
		// Do not infer a unit price across requests, tiers or task rollups.
		if (!usage.input || !prices?.input || requests !== undefined || rc === undefined || wc === undefined) saved = undefined;
		else if (saved !== undefined) saved += cached * (prices.input / usage.input) - rc - wc;
	}
	return { read: read?.cost, write: write?.cost, saved };
}

function cacheNotes(rows: UsageRow[], totals: Totals): string[] {
	const { read, write, saved } = cacheCosts(rows);
	const net = saved === undefined ? '预计净节省 —（缺少逐请求单价或费用明细）'
		: saved < 0 ? '预计额外成本 ' + fmtCost(-saved) : '预计净节省 ' + fmtCost(saved);
	return [
		`总输入 ${tokenText(totals, 'totalInput')} · 非缓存 ${tokenText(totals, 'input')} · 缓存读取 ${tokenText(totals, 'cacheRead')} · 写入 ${tokenText(totals, 'cacheWrite')}`,
		`读取费用 ${read === undefined ? '—' : fmtCost(read)} · 写入费用 ${write === undefined ? '—' : fmtCost(write)} · ${net}`,
	];
}

function comparison(current: Totals, previous: Totals): string {
	const difference = current.cost - previous.cost;
	const change = current.unknownCosts || previous.unknownCosts ? '—'
		: previous.cost === 0 ? (current.cost ? '无基数' : '持平')
		: (difference > 0 ? '+' : '') + (100 * difference / previous.cost).toFixed(1) + '%';
	return '同期费用变化 ' + change + ' · 请求变化 ' + (current.requests > previous.requests ? '+' : '') + (current.requests - previous.requests);
}

function dailyTotals(rows: UsageRow[], now: Date, days: number): MetricRow[] {
	const totals = new Map<string, Totals>();
	const result: MetricRow[] = [];
	for (let i = 0; i < days; i++) {
		const label = localDayKey(startOfLocalDay(now, -i));
		const day = emptyTotals();
		totals.set(label, day);
		result.push({ label, totals: day, today: i === 0 });
	}
	for (const row of rows) {
		const day = totals.get(localDayKey(row.ts));
		if (day) addUsage(day, row);
	}
	return result;
}

// Strip controls from external text before measuring or adding theme styles.
// Keep the original identifiers for aggregation, comparisons and drilldown.
const terminalControls = /[\x00-\x1f\x7f-\x9f\u2028\u2029\p{Bidi_Control}\u200b\ufeff]/gu;
function terminalText(text: string): string {
	if (text.search(terminalControls) === -1) return text;
	// Some runtimes treat a CSI followed by text and a bell as one long escape.
	const plain = text.replace(ANSI_RE, '');
	return stripVTControlCharacters(plain).replace(terminalControls, '');
}

const ANSI_RE = /(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g;

function cpWidth(cp: number): number {
	if (cp === 0x200d || cp === 0xfe0f || (cp >= 0x300 && cp <= 0x36f)) return 0;
	if (cp >= 0x2e80 || (cp >= 0x1100 && cp <= 0x115f)) return 2;
	return 1;
}

function plainWidth(s: string): number {
	const plain = s.replace(ANSI_RE, '');
	let w = 0;
	for (const ch of plain) w += cpWidth(ch.codePointAt(0) ?? 0);
	return w;
}

function truncatePlain(s: string, maxW: number): string {
	if (maxW <= 0) return '';
	if (plainWidth(s) <= maxW) return s;
	if (maxW === 1) return '…';
	let w = 0;
	let out = '';
	for (const ch of s) {
		const cw = cpWidth(ch.codePointAt(0) ?? 0);
		if (w + cw > maxW - 1) break;
		out += ch;
		w += cw;
	}
	return out + '…';
}

function fitPlain(s: string, width: number, align: ColAlign = 'left'): string {
	const t = truncatePlain(s, width);
	const w = plainWidth(t);
	const pad = ' '.repeat(Math.max(0, width - w));
	return align === 'right' ? pad + t : t + pad;
}

function padAnsi(s: string, width: number): string {
	const w = plainWidth(s);
	if (w <= width) return s + ' '.repeat(Math.max(0, width - w));
	// Truncate while keeping SGR sequences intact so outer colors never bleed.
	let out = '';
	let used = 0;
	let i = 0;
	while (i < s.length && used < width) {
		if (s[i] === '\x1b') {
			const m = /^\x1b\[[0-?]*[ -/]*[@-~]/.exec(s.slice(i));
			if (m) {
				out += m[0];
				i += m[0].length;
				continue;
			}
		}
		const cp = s.codePointAt(i) ?? 0;
		const ch = String.fromCodePoint(cp);
		const cw = cpWidth(cp);
		if (used + cw > width) break;
		out += ch;
		used += cw;
		i += ch.length;
	}
	return out + '\x1b[39m\x1b[22m' + ' '.repeat(Math.max(0, width - used));
}

function wrapPlain(s: string, width: number): string[] {
	s = terminalText(s);
	if (width < 8 || plainWidth(s) <= width) return [truncatePlain(s, width)];
	// Pack space-separated phrases so ASCII tokens never split mid-word.
	const lines: string[] = [];
	let cur = '';
	for (const seg of s.split(/\s+/)) {
		if (!seg) continue;
		const cand = cur ? cur + ' ' + seg : seg;
		if (plainWidth(cand) <= width) {
			cur = cand;
			continue;
		}
		if (cur) lines.push(cur);
		cur = plainWidth(seg) <= width ? seg : truncatePlain(seg, width);
	}
	if (cur) lines.push(cur);
	return lines.length > 0 ? lines : [''];
}

function boldOf(theme: ThemeLike, s: string): string {
	return theme.bold ? theme.bold(s) : theme.style('strong', s);
}

function styleCache(theme: ThemeLike, t: Totals): string {
	const r = cacheRatio(t);
	const txt = hitRate(t);
	if (r === null) return theme.fg('dim', txt);
	if (r >= 0.9) return theme.fg('success', txt);
	if (r < 0.7) return theme.fg('warning', txt);
	return txt;
}

function styleCost(theme: ThemeLike, value: string): string {
	return value.trim() === '—' ? theme.fg('dim', value) : value;
}

function barStr(ratio: number, width: number, theme: ThemeLike): string {
	if (width <= 0) return '';
	const r = Number.isFinite(ratio) ? Math.max(0, Math.min(1, ratio)) : 0;
	let filled = Math.round(r * width);
	if (r > 0 && filled === 0 && width >= 4) filled = 1;
	return theme.fg('accent', '█'.repeat(filled)) + theme.fg('dim', '░'.repeat(width - filled));
}

function shareCell(ratio: number, width: number, theme: ThemeLike): string {
	const barW = Math.max(2, width - 6);
	const pct = Math.round(Math.max(0, Math.min(1, ratio)) * 100) + '%';
	return barStr(ratio, barW, theme) + ' ' + theme.fg('muted', fitPlain(pct, 5, 'right'));
}

function layoutCols(specs: ColSpec[], availW: number, gapW: number): { spec: ColSpec; width: number }[] {
	const gapTotal = (n: number) => Math.max(0, n - 1) * gapW;
	const byPriority = [...specs].sort((a, b) => a.priority - b.priority);
	const chosen: ColSpec[] = [];
	for (const s of byPriority) {
		const minSum = [...chosen, s].reduce((a, c) => a + c.min, 0) + gapTotal(chosen.length + 1);
		if (minSum <= availW || chosen.length === 0) chosen.push(s);
	}
	const order = new Map(specs.map((s, i) => [s, i]));
	chosen.sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));

	const widths = chosen.map((s) => s.w);
	const budget = availW - gapTotal(chosen.length);
	let total = widths.reduce((a, b) => a + b, 0);
	let guard = 0;
	// Shrink columns with the most slack above min first so no single column collapses.
	while (total > budget && guard++ < 5000) {
		let best = -1;
		for (let i = 0; i < widths.length; i++) {
			if (widths[i] <= chosen[i].min) continue;
			if (best < 0 || widths[i] - chosen[i].min > widths[best] - chosen[best].min) best = i;
		}
		if (best < 0) break;
		widths[best] -= 1;
		total -= 1;
	}
	guard = 0;
	while (total < budget && guard++ < 5000) {
		let grew = false;
		for (let i = 0; i < widths.length && total < budget; i++) {
			if (chosen[i].flex <= 0 || widths[i] >= (chosen[i].max ?? Infinity)) continue;
			widths[i] += 1;
			total += 1;
			grew = true;
		}
		if (!grew) break;
	}
	return chosen.map((spec, i) => ({ spec, width: widths[i] }));
}

function maxCellWidth(values: string[], floor: number): number {
	return Math.max(floor, ...values.map((v) => plainWidth(v)));
}

interface TableLine {
	text: string;
	band?: boolean;
}

function renderMetricTable(
	rows: MetricRow[],
	innerW: number,
	labelHeader: string,
	barField: 'cost' | 'ratio' | null,
	theme: ThemeLike,
): TableLine[] {
	const labelW = maxCellWidth(rows.map((r) => terminalText(r.label)).concat(labelHeader), 4);
	const specs: ColSpec[] = [
		{ id: 'label', header: labelHeader, w: labelW, min: Math.min(labelW, 10), align: 'left', flex: 0, priority: 0 },
		{ id: 'req', header: '请求', w: 6, min: maxCellWidth(rows.map((r) => String(r.totals.requests)), 2), align: 'right', flex: 1, priority: 5 },
		{ id: 'in', header: '输入', w: 10, min: maxCellWidth(rows.map((r) => tokenText(r.totals, 'input')), 4), align: 'right', flex: 1, priority: 2 },
		{ id: 'out', header: '输出', w: 9, min: maxCellWidth(rows.map((r) => tokenText(r.totals, 'output')), 4), align: 'right', flex: 1, priority: 4 },
		{ id: 'cache', header: '缓存', w: 8, min: maxCellWidth(rows.map((r) => hitRate(r.totals)), 4), align: 'right', flex: 1, priority: 3 },
		{ id: 'cost', header: '费用', w: 10, min: maxCellWidth(rows.map((r) => totalCost(r.totals)), 5), align: 'right', flex: 1, priority: 1 },
	];
	if (barField) {
		specs.push({ id: 'bar', header: '费用趋势', w: 16, min: 10, align: 'left', flex: 2, max: 30, priority: 6 });
	}
	const gapW = innerW >= 58 ? 2 : 1;
	const cols = layoutCols(specs, innerW, gapW);
	const gap = ' '.repeat(gapW);

	const headerLine = cols.map(({ spec, width }) => theme.style('muted strong', fitPlain(spec.header, width, spec.align))).join(gap);
	const out: TableLine[] = [{ text: headerLine }];

	const maxCost = Math.max(0, ...rows.map((r) => r.totals.cost));
	for (const r of rows) {
		const cells = cols.map(({ spec, width }) => {
			switch (spec.id) {
				case 'label': {
					const p = fitPlain(terminalText(r.label), width);
					return r.today ? theme.style('accent strong', p) : r.highlight ? boldOf(theme, p) : p;
				}
				case 'req': return fitPlain(String(r.totals.requests), width, 'right');
				case 'in': return fitPlain(tokenText(r.totals, 'input'), width, 'right');
				case 'out': return fitPlain(tokenText(r.totals, 'output'), width, 'right');
				case 'cache': return padLeftAnsi(styleCache(theme, r.totals), width);
				case 'cost': {
					const c = fitPlain(totalCost(r.totals), width, 'right');
					return styleCost(theme, c);
				}
				default: return barStr(maxCost > 0 && barField === 'cost' ? r.totals.cost / maxCost : 0, width, theme);
			}
		});
		out.push({ text: cells.join(gap), band: r.today });
	}
	return out;
}

function renderModelTable(models: ModelMetric[], knownCost: number, innerW: number, theme: ThemeLike): string[] {
	const specs: ColSpec[] = [
		{ id: 'model', header: '模型', w: 20, min: 14, align: 'left', flex: 3, priority: 0 },
		{ id: 'req', header: '请求', w: 6, min: maxCellWidth(models.map((m) => String(m.totals.requests)), 2), align: 'right', flex: 1, priority: 5 },
		{ id: 'in', header: '输入', w: 10, min: maxCellWidth(models.map((m) => tokenText(m.totals, 'input')), 4), align: 'right', flex: 1, priority: 2 },
		{ id: 'out', header: '输出', w: 9, min: maxCellWidth(models.map((m) => tokenText(m.totals, 'output')), 4), align: 'right', flex: 1, priority: 4 },
		{ id: 'cache', header: '缓存', w: 8, min: maxCellWidth(models.map((m) => hitRate(m.totals)), 4), align: 'right', flex: 1, priority: 3 },
		{ id: 'cost', header: '费用', w: 10, min: maxCellWidth(models.map((m) => totalCost(m.totals)), 5), align: 'right', flex: 1, priority: 1 },
		{ id: 'share', header: '占比', w: 16, min: 14, align: 'left', flex: 0, priority: 6 },
	];
	const gapW = innerW >= 58 ? 2 : 1;
	const cols = layoutCols(specs, innerW, gapW);
	const gap = ' '.repeat(gapW);
	const headerLine = cols.map(({ spec, width }) => theme.style('muted strong', fitPlain(spec.header, width, spec.align))).join(gap);
	const out = [headerLine];

	for (const m of models) {
		const share = knownCost > 0 ? m.totals.cost / knownCost : 0;
		const cells = cols.map(({ spec, width }) => {
			switch (spec.id) {
				case 'model': return fitPlain(terminalText(m.model), width);
				case 'req': return fitPlain(String(m.totals.requests), width, 'right');
				case 'in': return fitPlain(tokenText(m.totals, 'input'), width, 'right');
				case 'out': return fitPlain(tokenText(m.totals, 'output'), width, 'right');
				case 'cache': return padLeftAnsi(styleCache(theme, m.totals), width);
				case 'cost': return styleCost(theme, fitPlain(totalCost(m.totals), width, 'right'));
				default: return shareCell(share, width, theme);
			}
		});
		out.push(cells.join(gap));
	}
	return out;
}

function padLeftAnsi(s: string, width: number): string {
	const w = plainWidth(s);
	return w >= width ? s : ' '.repeat(width - w) + s;
}

function upstreamStatus(o: { requested?: string; reported?: string; source?: string }, theme: ThemeLike): string {
	if (!o.reported) return theme.fg('dim', '未返回');
	if (!o.requested) return theme.fg('dim', '未知');
	if (o.reported === o.requested) return theme.fg('success', '一致');
	return theme.fg('warning', '不一致');
}

function upstreamReportedCell(o: { requested?: string; reported?: string }, width: number, theme: ThemeLike): string {
	if (!o.reported) return theme.fg('dim', fitPlain('未返回', width));
	const plain = fitPlain(terminalText(o.reported), width);
	return o.requested && o.reported !== o.requested ? theme.fg('warning', plain) : plain;
}

function renderUpstreamPairTable(pairs: UpstreamPair[], innerW: number, theme: ThemeLike): TableLine[] {
	const specs: ColSpec[] = [
		{ id: 'req', header: '请求模型', w: 20, min: 10, align: 'left', flex: 3, priority: 1 },
		{ id: 'reported', header: '上游返回', w: 20, min: 10, align: 'left', flex: 3, priority: 0 },
		{ id: 'count', header: '次数', w: 6, min: 4, align: 'right', flex: 1, priority: 2 },
		{ id: 'cost', header: '费用', w: 10, min: 7, align: 'right', flex: 1, priority: 4 },
		{ id: 'status', header: '状态', w: 7, min: 6, align: 'left', flex: 0, priority: 3 },
	];
	const gapW = innerW >= 56 ? 2 : 1;
	const cols = layoutCols(specs, innerW, gapW);
	const gap = ' '.repeat(gapW);
	const headerLine = cols.map(({ spec, width }) => theme.style('muted strong', fitPlain(spec.header, width, spec.align))).join(gap);
	const out: TableLine[] = [{ text: headerLine }];

	for (const p of pairs) {
		const o = { requested: p.requested, reported: p.reported, source: p.source };
		const cells = cols.map(({ spec, width }) => {
			if (spec.id === 'req') return fitPlain(terminalText(p.requested ?? '未知'), width);
			if (spec.id === 'reported') return upstreamReportedCell(o, width, theme);
			if (spec.id === 'count') return fitPlain(String(p.count), width, 'right');
			if (spec.id === 'cost') return styleCost(theme, fitPlain(totalCost(p), width, 'right'));
			return padAnsi(upstreamStatus(o, theme), width);
		});
		out.push({ text: cells.join(gap) });
	}
	return out;
}

function renderUpstreamRecentTable(recent: UpstreamRecent[], innerW: number, theme: ThemeLike): TableLine[] {
	const specs: ColSpec[] = [
		{ id: 'time', header: '时间', w: 11, min: 11, align: 'left', flex: 0, priority: 3 },
		{ id: 'project', header: '项目', w: 14, min: 6, align: 'left', flex: 1, priority: 5 },
		{ id: 'req', header: '请求模型', w: 18, min: 10, align: 'left', flex: 2, priority: 2 },
		{ id: 'reported', header: '上游返回', w: 18, min: 10, align: 'left', flex: 2, priority: 0 },
		{ id: 'cost', header: '费用', w: 10, min: 7, align: 'right', flex: 1, priority: 4 },
		{ id: 'status', header: '结果', w: 7, min: 6, align: 'left', flex: 0, priority: 1 },
	];
	const gapW = innerW >= 58 ? 2 : 1;
	const cols = layoutCols(specs, innerW, gapW);
	const gap = ' '.repeat(gapW);
	const headerLine = cols.map(({ spec, width }) => theme.style('muted strong', fitPlain(spec.header, width, spec.align))).join(gap);
	const out: TableLine[] = [{ text: headerLine }];

	const p2 = (v: number) => String(v).padStart(2, '0');
	for (const r of recent) {
		const d = new Date(r.ts);
		const timeText = `${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
		const cells = cols.map(({ spec, width }) => {
			if (spec.id === 'time') return theme.fg('muted', fitPlain(timeText, width));
			if (spec.id === 'project') return fitPlain(terminalText(r.project ?? '—'), width);
			if (spec.id === 'req') return fitPlain(terminalText(r.requested ?? '未知'), width);
			if (spec.id === 'reported') return upstreamReportedCell(r, width, theme);
			if (spec.id === 'cost') return styleCost(theme, fitPlain(r.cost !== undefined ? fmtCost(r.cost) : '—', width, 'right'));
			return padAnsi(upstreamStatus(r, theme), width);
		});
		out.push({ text: cells.join(gap) });
	}
	return out;
}

// Frame border built as: ╭─ <title> ───...─── <badge> ─╮ (all rows exactly outerW cells).
function topFrameBorder(title: string, badge: string, outerW: number, theme: ThemeLike): string {
	const b = theme.symbols.box;
	const frameFg = (s: string) => theme.fg('border', s);
	let titleText = truncatePlain(title, Math.max(4, outerW - 8));
	let badgeText = badge && plainWidth(badge) <= outerW - plainWidth(titleText) - 12 ? badge : '';
	let titleW = plainWidth(titleText);
	let badgeW = plainWidth(badgeText);
	let fill = outerW - (titleW + (badgeText ? badgeW + 8 : 5));
	while (fill < 3 && badgeText) {
		badgeText = '';
		badgeW = 0;
		fill = outerW - (titleW + 5);
	}
	if (fill < 2) {
		titleText = truncatePlain(titleText, Math.max(2, outerW - 7));
		titleW = plainWidth(titleText);
		fill = Math.max(1, outerW - (titleW + 5));
	}
	const parts = [
		frameFg(b.topLeft + b.horizontal + ' '),
		theme.style('accent strong', titleText),
		frameFg(' ' + b.horizontal.repeat(fill)),
	];
	if (badgeText) parts.push(frameFg(' '), theme.fg('muted', badgeText), frameFg(' ' + b.horizontal));
	parts.push(frameFg(b.topRight));
	return parts.join('');
}

function labeledDivider(title: string, meta: string, outerW: number, theme: ThemeLike): string {
	const b = theme.symbols.box;
	const muted = (s: string) => theme.fg('borderMuted', s);
	const titleText = truncatePlain(title, Math.max(4, outerW - 10));
	const titleW = plainWidth(titleText);
	const showMeta = meta !== '' && plainWidth(meta) <= outerW - titleW - 12;
	const metaText = showMeta ? meta : '';
	const metaW = plainWidth(metaText);
	const fill = Math.max(1, outerW - (titleW + (metaText ? metaW + 8 : 5)));
	const parts = [
		muted(b.teeRight + b.horizontal + ' '),
		theme.style('accent strong', titleText),
		muted(' ' + b.horizontal.repeat(fill)),
	];
	if (metaText) parts.push(muted(' '), theme.fg('dim', metaText), muted(' ' + b.horizontal));
	parts.push(muted(b.teeLeft));
	return parts.join('');
}

function bottomFrameBorder(hint: string, outerW: number, theme: ThemeLike): string {
	const b = theme.symbols.box;
	const frameFg = (s: string) => theme.fg('border', s);
	const hintW = plainWidth(hint);
	if (hint && hintW <= outerW - 7) {
		const fill = outerW - (hintW + 5); // ╰─(3) + hint + ' '(1) + ─*fill + ╯(1)
		return frameFg(`${b.bottomLeft}${b.horizontal} `) + theme.fg('muted', hint) + frameFg(' ' + b.horizontal.repeat(fill) + b.bottomRight);
	}
	return frameFg(`${b.bottomLeft}${b.horizontal.repeat(outerW - 2)}${b.bottomRight}`);
}

function renderCard(model: ReportModel, width: number, theme: ThemeLike): string[] {
	if (width <= 0) return [];
	if (width < 31) {
		const lines = [model.subtitle, ...renderPlainFallback(model).split('\n')];
		return lines.flatMap(line => wrapPlain(line, width));
	}
	const outerW = Math.min(width - 1, 108);
	const innerW = outerW - 6; // 2-space padding on each side inside the frame
	const b = theme.symbols.box;
	const railFg = (s: string) => theme.fg('border', s);

	const rows: string[] = [];
	const pushBody = (line: string | TableLine) => {
		const content = typeof line === 'string' ? line : line.text;
		const padded = padAnsi(content, innerW);
		const inner = theme.bg(typeof line !== 'string' && line.band ? 'selectedBg' : 'customMessageBg', '  ' + padded + '  ');
		rows.push(railFg(b.vertical) + inner + railFg(b.vertical));
	};
	const pushBlank = () => rows.push(railFg(b.vertical) + theme.bg('customMessageBg', ' '.repeat(outerW - 2)) + railFg(b.vertical));

	rows.push(topFrameBorder('Token 用量', model.subtitle, outerW, theme));

	const pushTableSection = (title: string | null, meta: string, lines: TableLine[]) => {
		if (title) rows.push(labeledDivider(title, meta, outerW, theme));
		for (const l of lines) pushBody(l);
	};
	const toLines = (texts: string[]): TableLine[] => texts.map((text) => ({ text }));

	if (model.kind === 'analysis') {
		pushTableSection(null, '', renderMetricTable(model.summary, innerW, '范围', null, theme));
		for (const note of model.notes) for (const line of wrapPlain(note, innerW)) pushBody(line);
		for (const section of model.sections) {
			pushTableSection(section.title, '', renderMetricTable(section.rows, innerW, section.header, null, theme));
			if (!section.rows.length) pushBody(theme.fg('dim', '暂无记录'));
		}
	} else if (model.kind === 'overview' || model.kind === 'model') {
		pushTableSection(null, '', renderMetricTable(model.summary, innerW, '范围', null, theme));
		if (model.days && model.days.length > 0) {
			const peak = model.days.reduce((a, r) => (r.totals.cost > a.totals.cost ? r : a), model.days[0]);
			pushTableSection('近 14 天趋势', `峰值 ${peak.label.slice(5)} · ${totalCost(peak.totals)}`, renderMetricTable(model.days, innerW, '日期', 'cost', theme));
		}
		const modelTitle = model.kind === 'model' ? '近 30 天模型' : '近 30 天 Top 模型';
		pushTableSection(modelTitle, `${model.kind === 'model' ? `共 ${model.models.length} 个模型` : '按费用排序'} · 总费用 ${totalCost(model.summary[model.summary.length - 1].totals)}`, toLines(renderModelTable(model.models, model.totalModelCost, innerW, theme)));
	} else if (model.kind === 'today') {
		pushTableSection(null, '', renderMetricTable(model.summary, innerW, '范围', null, theme));
		for (const note of model.notes ?? []) for (const line of wrapPlain(note, innerW)) pushBody(line);
		if (model.models.length > 0) {
			pushTableSection('模型明细', `共 ${model.models.length} 个模型`, toLines(renderModelTable(model.models, model.totalModelCost, innerW, theme)));
		}
		if (model.buckets.length > 0) {
			pushTableSection('时段分布（5 小时）', '', renderMetricTable(model.buckets, innerW, '时段', 'cost', theme));
		}
	} else if (model.kind === 'turn') {
		pushTableSection(null, '', renderMetricTable(model.summary, innerW, '范围', null, theme));
	} else if (model.kind === 'daily') {
		pushTableSection(null, '', renderMetricTable(model.summary, innerW, '范围', null, theme));
		const peak = model.days.length > 0 ? model.days.reduce((a, r) => (r.totals.cost > a.totals.cost ? r : a), model.days[0]) : undefined;
		pushTableSection('每日明细', peak ? `峰值 ${peak.label} · ${totalCost(peak.totals)}` : '', renderMetricTable(model.days, innerW, '日期', 'cost', theme));
	} else if (model.kind === 'upstream') {
		const s = model.upSummary;
		const rateCell = theme.fg(s.rate === '—' ? 'dim' : s.mismatch ? 'warning' : 'success', s.rate);
		const segs = [
			theme.fg('muted', '捕获 ') + boldOf(theme, String(s.count)),
			theme.fg('muted', '覆盖率 ') + (s.coverage ?? '—'),
			theme.fg('muted', '有效返回率 ') + (s.returnRate ?? '—'),
			theme.fg('muted', '一致率 ') + rateCell,
		];
		const counts = [
			'关联 ' + (s.coverage ? s.covered + '/' + s.requests : '—'),
			'可比较 ' + (s.matched + s.mismatch),
			'不一致 ' + theme.fg(s.mismatch ? 'warning' : 'dim', String(s.mismatch)),
			'未返回 ' + theme.fg('dim', String(s.missing)),
			'请求未知 ' + (s.unidentified ?? '—'),
		];
		for (const group of [segs, counts]) {
			let line = '';
			for (const cell of group) {
				if (line && plainWidth(line) + 3 + plainWidth(cell) > innerW) {
					pushBody(line);
					line = '';
				}
				line += (line ? '   ' : '') + cell;
			}
			pushBody(line);
		}
		for (const note of model.notes ?? []) for (const line of wrapPlain(note, innerW)) pushBody(line);
		const pairs = model.filtered ?? s.pairs;
		pushTableSection('映射分布', `共 ${pairs.length} 种映射`, renderUpstreamPairTable(pairs, innerW, theme));
		pushTableSection('最近捕获记录', `最新在前 · ${model.recent.length} 条`, renderUpstreamRecentTable(model.recent, innerW, theme));
	}

	if (model.kind === 'overview' && model.upstream && model.upstream.count > 0) {
		const s = model.upstream;
		rows.push(labeledDivider('上游模型', s.count + ' 次 · /ccusage upstream', outerW, theme));
		for (const line of wrapPlain(`覆盖率 ${s.coverage ?? '—'} · 有效返回率 ${s.returnRate ?? '—'} · 一致率 ${s.rate}`, innerW)) pushBody(line);
		for (const line of renderUpstreamPairTable(s.pairs.slice(0, 4), innerW, theme)) pushBody(line);
	}

	pushBlank();
	const footnote = model.kind === 'upstream'
		? '覆盖率=关联/请求 · 有效返回率=已返回/捕获 · 一致率=一致/可比较 · 费用按来源和响应 ID 关联'
		: '输入=非缓存输入 · 命中率=cacheRead/总输入 · API 等效估算';
	for (const wrapped of wrapPlain(footnote, innerW)) {
		pushBody(theme.fg('dim', wrapped));
	}
	rows.push(bottomFrameBorder('/ccusage help · turn · today · daily N · model · upstream', outerW, theme));
	return rows;
}

function renderPlainFallback(model: ReportModel): string {
	const lines: string[] = [];
	if (model.kind === 'upstream') {
		const s = model.upSummary;
		lines.push(`上游捕获 ${s.count} 次  覆盖率 ${s.coverage}  有效返回率 ${s.returnRate}  一致率 ${s.rate}`);
		lines.push(`关联 ${s.covered}/${s.requests}  可比较 ${s.matched + s.mismatch}  不一致 ${s.mismatch}  未返回 ${s.missing}  请求未知 ${s.unidentified}`);
		lines.push(...model.notes ?? []);
		for (const p of model.filtered ?? model.upSummary.pairs) lines.push(`${terminalText(p.requested ?? '未知')} -> ${terminalText(p.reported ?? '未返回')}  次数 ${p.count}  ${totalCost(p)}`);
		lines.push('');
		for (const r of model.recent) lines.push(`${localDayKey(r.ts)} ${new Date(r.ts).toTimeString().slice(0, 5)}  ${terminalText(r.project ?? '—')}  ${terminalText(r.requested ?? '未知')} -> ${terminalText(r.reported ?? '未返回')}  ${r.cost !== undefined ? fmtCost(r.cost) : '—'}`);
		return lines.join('\n');
	}
	const row = (r: MetricRow) => `${terminalText(r.label)}  请求 ${r.totals.requests}  输入 ${tokenText(r.totals, 'input')}  输出 ${tokenText(r.totals, 'output')}  缓存 ${hitRate(r.totals)}  ${totalCost(r.totals)}`;
	for (const r of model.summary) lines.push(row(r));
	if (model.kind === 'analysis') {
		lines.push(...model.notes);
		for (const section of model.sections) {
			lines.push(section.title);
			for (const r of section.rows) lines.push(row(r));
			if (!section.rows.length) lines.push('暂无记录');
		}
	}
	if (model.kind === 'overview' && model.upstream) {
		const s = model.upstream;
		lines.push(`上游覆盖率 ${s.coverage}  有效返回率 ${s.returnRate}  一致率 ${s.rate}`);
	}
	if (model.kind === 'overview' || model.kind === 'model' || model.kind === 'daily') {
		if (model.days) {
			lines.push('');
			for (const r of model.days) lines.push(row(r));
		}
		if ('models' in model && model.models) {
			lines.push('');
			for (const m of model.models) lines.push(`${terminalText(m.model)}  请求 ${m.totals.requests}  输入 ${tokenText(m.totals, 'input')}  输出 ${tokenText(m.totals, 'output')}  缓存 ${hitRate(m.totals)}  ${totalCost(m.totals)}`);
		}
	} else if (model.kind === 'today') {
		lines.push(...model.notes ?? []);
		for (const m of model.models) lines.push(`${terminalText(m.model)}  请求 ${m.totals.requests}  ${totalCost(m.totals)}`);
		for (const r of model.buckets) lines.push(row(r));
	}
	return lines.join('\n');
}

interface FileCache extends SessionData {
	turns?: TurnIndex;
	stat: fs.Stats;
	offset: number;
	head: Buffer;
	anchor: Buffer;
	// A valid final record without a newline is visible but not committed yet.
	tail: SessionData;
}

async function updateFile(file: string, previous: FileCache | undefined, buffer: Buffer, parent?: Origin): Promise<FileCache> {
	const handle = await fs.promises.open(file, 'r');
	try {
		const stat = await handle.stat();
		let base = previous;
		if (base && (stat.dev !== base.stat.dev || stat.ino !== base.stat.ino || stat.birthtimeMs !== base.stat.birthtimeMs || stat.size <= base.stat.size)) base = undefined;
		// A growing file may also be a rewrite. Validate the header and last
		// committed bytes; never treat a pending partial line as committed.
		if (base && base.offset) {
			const len = base.head.length;
			const { bytesRead } = await handle.read(buffer, 0, len, 0);
			if (bytesRead !== len || !base.head.equals(buffer.subarray(0, len))) base = undefined;
		}
		if (base && base.offset > base.head.length) {
			const len = base.anchor.length;
			const { bytesRead } = await handle.read(buffer, 0, len, base.offset - len);
			if (bytesRead !== len || !base.anchor.equals(buffer.subarray(0, len))) base = undefined;
		}
		let offset = base?.offset ?? 0;
		let pos = offset;
		let anchor = base?.anchor ?? Buffer.alloc(0);
		let head = base?.head ?? Buffer.alloc(0);
		const origin = parent ?? base?.origin ?? makeOrigin(file);
		const added: SessionData = { rows: [], obs: [], origin };
		const turns: TurnIndex | undefined = parent ? undefined : {
			count: base?.turns?.count ?? 0, current: base?.turns?.current, byId: new Map(),
		};
		const tail: SessionData = { rows: [], obs: [], origin };
		const parts: Buffer[] = [];
		while (pos < stat.size) {
			const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, stat.size - pos), pos);
			if (!bytesRead) throw new Error('Session truncated while reading');
			const chunk = buffer.subarray(0, bytesRead);
			if (pos < 4096) head = Buffer.concat([head, chunk.subarray(0, 4096 - pos)]);
			let start = 0;
			for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, start)) {
				let line: string;
				if (parts.length) {
					parts.push(chunk.subarray(start, end));
					line = Buffer.concat(parts).toString('utf8');
					parts.length = 0;
				} else line = chunk.toString('utf8', start, end);
				parseSessionLine(added, line, file, turns, base?.turns);
				start = end + 1;
			}
			if (start) {
				offset = pos + start;
				anchor = Buffer.from(chunk.subarray(Math.max(0, start - 128), start));
			}
			if (start < bytesRead) parts.push(Buffer.from(chunk.subarray(start)));
			pos += bytesRead;
		}
		if (turns && base?.turns) {
			for (const [id, ref] of turns.byId) base.turns.byId.set(id, ref);
			turns.byId = base.turns.byId;
		}
		if (parts.length) parseSessionLine(tail, Buffer.concat(parts).toString('utf8'), file,
			turns && { ...turns, byId: new Map() }, turns);
		if (head.length > offset) head = head.subarray(0, offset);
		// Publish only after the entire read succeeds, never a partial append.
		const data = base ?? added;
		if (base) {
			for (const r of added.rows) base.rows.push(r);
			for (const o of added.obs) base.obs.push(o);
		}
		if (base && added.children) for (const [child, ref] of added.children) {
			if (!base.children?.has(child)) (base.children ??= new Map()).set(child, ref);
		}
		return { incomplete: data.incomplete || added.incomplete, rows: data.rows, obs: data.obs, children: data.children, turns, origin, stat, offset, head, anchor, tail };
	} finally {
		await handle.close();
	}
}

// Only descend through sibling <agent>.jsonl / <agent>/ pairs. Artifact
// directories can contain unrelated files and are not independent sessions.
async function hasRecentChild(folder: string, since: number): Promise<boolean> {
	const contents = await fs.promises.readdir(folder, { withFileTypes: true });
	const nested = new Set(contents.filter(d => d.isDirectory()).map(d => d.name));
	for (const item of contents) {
		if (!item.isFile() || !item.name.endsWith('.jsonl')) continue;
		const file = path.join(folder, item.name);
		if ((await fs.promises.stat(file)).mtimeMs >= since) return true;
		const stem = item.name.slice(0, -6);
		if (nested.has(stem) && await hasRecentChild(path.join(folder, stem), since)) return true;
	}
	return false;
}

// Each scan keeps its own cache generation, so an old in-flight read cannot
// repopulate the cache after a manual refresh or session rewrite.
class LogCache extends Map<string, FileCache> {
	readonly childReads = new Map<string, Promise<FileCache | undefined>>();
	private sourceBytes = 0;

	override delete(file: string): boolean {
		const hit = this.get(file);
		if (!hit) return false;
		this.sourceBytes -= hit.stat.size;
		return super.delete(file);
	}

	// Bound retained history, not query results. Prefer recent logs over scan
	// order so opening a wide report cannot evict the entire active working set.
	remember(file: string, hit: FileCache): void {
		const limit = 64 * 1024 * 1024;
		this.delete(file);
		if (hit.stat.size > limit) return;
		this.set(file, hit);
		this.sourceBytes += hit.stat.size;
		while (this.size > 128 || this.sourceBytes > limit) {
			let oldest = file, time = hit.stat.mtimeMs;
			for (const [key, entry] of this) {
				if (entry.stat.mtimeMs < time) { oldest = key; time = entry.stat.mtimeMs; }
			}
			this.delete(oldest);
		}
	}
}

function isReportModel(v: unknown): v is ReportModel {
	if (typeof v !== 'object' || v === null || !('kind' in v) || !('subtitle' in v)) return false;
	const kind = v.kind;
	if (typeof kind !== 'string' || !['overview', 'model', 'today', 'daily', 'upstream', 'turn', 'analysis'].includes(kind)) return false;
	if (typeof v.subtitle !== 'string') return false;
	if (kind === 'upstream') return 'upSummary' in v && typeof v.upSummary === 'object' && v.upSummary !== null && 'recent' in v && Array.isArray(v.recent);
	if (!('summary' in v) || !Array.isArray(v.summary)) return false;
	if (kind === 'today') return 'models' in v && Array.isArray(v.models) && 'buckets' in v && Array.isArray(v.buckets) && 'totalModelCost' in v && typeof v.totalModelCost === 'number';
	if (kind === 'analysis') return 'sections' in v && Array.isArray(v.sections) && 'notes' in v && Array.isArray(v.notes);
	if (kind === 'turn') return true;
	if (kind === 'daily') return 'days' in v && Array.isArray(v.days);
	return 'models' in v && Array.isArray(v.models) && 'totalModelCost' in v && typeof v.totalModelCost === 'number';
}

type SessionContext = Pick<ExtensionContext, 'sessionManager' | 'cwd'>;
interface BranchSnapshot extends SessionData {
	currentTurnId?: string;
	turn: Totals;
	turns: number;
	latest?: ObsRow;
}

interface WidgetSnapshot {
	turn: Totals;
	session: Totals;
	today: Totals;
	up?: ObsRow;
}

type CalendarQuery =
	| { mode: 'today' | 'week' }
	| { mode: 'month'; month?: string }
	| { mode: 'monthly'; months: number };

type RollingQuery =
	| { mode: 'project'; days: number; current: boolean }
	| { mode: 'daily' | 'cache' | 'sessions' | 'provider'; days: number };

type HistoryQuery = CalendarQuery | RollingQuery | { mode: 'overview' | 'model' };

type ReportQuery = HistoryQuery
	| { mode: 'turn' }
	| { mode: 'session' }
	| { mode: 'upstream'; scope: 'session' | 'today' | 'history'; filter?: 'mismatch' | 'missing'; limit: number };

// Convert validated command arguments once; queries never interpret command strings.
function reportQuery(mode: ReportQuery['mode'], arg: string | undefined, options: string[]): ReportQuery {
	switch (mode) {
		case 'upstream':
			return {
				mode,
				scope: options.includes('session') ? 'session' : options.includes('today') ? 'today' : 'history',
				filter: options.find(s => s === 'mismatch' || s === 'missing'),
				limit: Math.min(Number(options.find(s => /^\d+$/.test(s)) ?? 15), 200),
			};
		case 'month': return { mode, month: arg };
		case 'monthly': return { mode, months: Math.min(Number(arg ?? 6), 36) };
		case 'project': return { mode, current: arg === 'current', days: Math.min(Number(arg) || 30, 365) };
		case 'daily': case 'cache': case 'sessions': case 'provider':
			return { mode, days: Math.min(Number(arg ?? 30), 365) };
		case 'session': return { mode };
		case 'turn': return { mode };
		default: return { mode };
	}
}

interface BranchCursor {
	file: string;
	index: number;
	id: string;
	data: SessionData;
	turn?: number;
	priorChildren?: Set<string>;
	turns: number;
	current?: TurnRef;
	live?: LiveTotals;
}

class LiveTotals {
	private readonly session = new RowIndex();
	private readonly totals = emptyTotals();
	private readonly rows: UsageRow[] = [];
	private processed = 0;
	private turnStart?: number;
	private turnIndex = new RowIndex();
	private turn = emptyTotals();
	private day?: { disk: SessionData; since: number; until: number; index: RowIndex; totals: Totals };

	// A new disk snapshot (including a day change) invalidates only the daily sum.
	// On a collision rebuild in branch-first order: a skipped disk duplicate may
	// itself have hidden another row, so subtracting just its cost isn't enough.
	private daily(disk: SessionData, now: Date, added: number): Totals {
		if (this.day?.disk === disk) {
			const { since, until, index, totals } = this.day;
			let conflict = false;
			for (let i = added; i < this.rows.length; i++) {
				const r = this.rows[i];
				if (r.ts < since || r.ts >= until || inheritedRow(r, disk)) continue;
				if (!index.accept(r)) { conflict = true; break; }
				addUsage(totals, r);
			}
			if (!conflict) return totals;
		}
		const since = startOfLocalDay(now), until = startOfLocalDay(now, 1);
		const index = new RowIndex(), totals = emptyTotals();
		for (const rows of [this.rows, disk.rows]) for (const r of rows) {
			if (r.ts >= since && r.ts < until && !inheritedRow(r, disk) && index.accept(r)) addUsage(totals, r);
		}
		this.day = { disk, since, until, index, totals };
		return totals;
	}

	update({ data, turn, turns, current }: BranchCursor, disk: SessionData | undefined, now: Date) {
		if (this.turnStart !== turn) {
			this.turnStart = turn;
			this.turn = emptyTotals();
			this.turnIndex = new RowIndex();
		}
		const added = this.rows.length;
		for (; this.processed < data.rows.length; this.processed++) {
			const r = data.rows[this.processed];
			if (r.ts < 0) continue;
			const key = responseKey(r);
			if (turn !== undefined && this.processed >= turn && this.turnIndex.accept(r, key)) addUsage(this.turn, r);
			if (!this.session.accept(r, key)) continue;
			this.rows.push(r);
			addUsage(this.totals, r);
		}
		// Only the synchronous alert check consumes these rows. A mounted widget
		// must instead retain immutable totals until the next successful refresh.
		const branch: BranchSnapshot = { rows: this.rows, obs: data.obs, turn: snapshotTotals(this.turn), turns,
			currentTurnId: current?.turnId, latest: data.obs.at(-1), origin: data.origin };
		if (!disk) this.day = undefined;
		const snap = disk && { turn: branch.turn, session: { ...this.totals }, today: snapshotTotals(this.daily(disk, now, added)), up: branch.latest };
		return { branch, snap };
	}
}

// Collection owns file caches, in-flight reads and the incremental branch cursor.
function createUsageStore(agentDir: string) {
	let logs = new LogCache();
	let todayCache: { root: string; midnight: number; scanned: number; data: SessionData } | undefined;
	let pending: { root: string; since: number; promise: Promise<SessionData> } | undefined;
	let cursor: BranchCursor | undefined;

	function invalidateLogs() {
		logs = new LogCache();
		pending = undefined;
		todayCache = undefined;
		cursor = undefined;
	}

	async function includeChildren(cache: LogCache, data: SessionData, files: Set<string>, options: {
		seen?: Set<string>; roots?: Map<string, Origin>; childTurns?: Map<string, TurnRef | undefined>; since?: number;
	}): Promise<void> {
		const { seen, roots, childTurns, since = 0 } = options;
		const { childReads } = cache;
		for (const file of files) {
			seen?.add(file);
			const owner = roots?.get(file) ?? data.origin;
			let reading = childReads.get(file);
			if (!reading) {
				reading = fs.promises.stat(file).then(async st => {
					const hit = cache.get(file);
					if (hit && hit.stat.ino === st.ino && hit.stat.size === st.size && hit.stat.mtimeMs === st.mtimeMs && hit.stat.ctimeMs === st.ctimeMs) return hit;
					const updated = await updateFile(file, hit, Buffer.allocUnsafe(256 * 1024), owner);
					cache.remember(file, updated);
					return updated;
				}).catch(error => {
					cache.delete(file);
					if (error.code !== 'ENOENT') data.incomplete = true;
					return undefined;
				}).finally(() => childReads.delete(file));
				childReads.set(file, reading);
			}
			const child = await reading;
			if (!child) {
				data.missingChildren = true;
				continue;
			}
			if (child.incomplete) data.incomplete = true;
			for (const part of [child, child.tail]) {
				const turn = childTurns?.get(file);
				for (const r of part.rows) if (r.ts >= since) data.rows.push(turn ? { ...r, ...turn } : r);
				for (const o of part.obs) if (o.ts >= since) data.obs.push(o);
				if (part.children) for (const nested of part.children.keys()) {
					files.add(nested);
					if (owner) roots?.set(nested, owner);
					if (turn) childTurns?.set(nested, turn);
				}
			}
		}
	}

	function branchCursor(ctx: SessionContext): BranchCursor {
		const file = ctx.sessionManager.getSessionFile();
		const source = file ? path.resolve(file) : '';
		const entries = ctx.sessionManager.getBranch();
		// Entries are immutable. Tree changes invalidate the cursor even if lengths agree.
		if (!cursor || cursor.file !== source || !cursor.id || entries[cursor.index - 1]?.id !== cursor.id) {
			const origin = makeOrigin(source, ctx.sessionManager.getCwd?.() || ctx.cwd, ctx.sessionManager.getSessionId?.());
			const header = ctx.sessionManager.getHeader?.();
			if (header) readAncestry(origin, header);
			cursor = { file: source, index: 0, id: '', turns: 0, data: { rows: [], obs: [], origin } };
		}
		for (let i = cursor.index; i < entries.length; i++) {
			if (startsTurn(entries[i])) {
				cursor.turns++;
				cursor.turn = cursor.data.rows.length;
				cursor.current = { turn: cursor.turns, turnId: entries[i].id };
				cursor.priorChildren = cursor.data.children && new Set(cursor.data.children.keys());
			}
			collectEntry(cursor.data, entries[i], source, cursor.current);
		}
		cursor.index = entries.length;
		cursor.id = entries.at(-1)?.id ?? '';
		return cursor;
	}

	async function liveUsage(ctx: SessionContext, disk: SessionData | undefined, now: Date) {
		const state = branchCursor(ctx);
		if (!state.data.children) return (state.live ??= new LiveTotals()).update(state, disk, now);
		// Child transcripts can grow or be rewritten without a parent event.
		state.live = undefined;
		const branch = await resolveBranch(state, false);
		const snap = disk && widgetSnapshot(branch, disk, now);
		return { branch, snap };
	}

	function branchData(ctx: SessionContext, analyzeTurns = false): Promise<BranchSnapshot> {
		return resolveBranch(branchCursor(ctx), analyzeTurns);
	}

	async function resolveBranch(state: BranchCursor, analyzeTurns: boolean): Promise<BranchSnapshot> {
		const { data, turn, turns, priorChildren, current: activeTurn } = state;
		const cache = logs;
		const childTurns = analyzeTurns && data.children ? new Map(data.children) : undefined;
		const latest = data.obs.at(-1);
		const current = new Set(data.children?.keys());
		if (priorChildren) for (const file of priorChildren) current.delete(file);
		const extra: SessionData = { rows: [], obs: [], origin: data.origin };
		const active = turn === undefined ? [] : data.rows.slice(turn);
		const branch = mergeData(data, extra, 0);
		if (current.size) await includeChildren(cache, extra, current, { childTurns });
		const totals = turn === undefined ? emptyTotals() : sumRows(mergeData({ rows: active, obs: [] }, extra, 0).rows);
		if (priorChildren) await includeChildren(cache, extra, new Set(priorChildren), { childTurns });
		return { ...(extra.rows.length || extra.obs.length ? mergeData(branch, extra, 0) : branch), turn: totals, turns, currentTurnId: activeTurn?.turnId, latest, origin: data.origin, incomplete: extra.incomplete, missingChildren: extra.missingChildren };
	}

	const sessionsRoot = path.resolve(agentDir, 'sessions');

	// A file opened by --resume need not belong to any session store.
	function scanScope(ctx: SessionContext) {
		const manager = ctx.sessionManager as SessionContext['sessionManager'] & { getSessionStorageDirs?(): readonly string[] };
		const folders = new Set<string>();
		for (const dir of manager.getSessionStorageDirs?.() ?? []) {
			if (dir && path.dirname(path.resolve(dir)) !== sessionsRoot) folders.add(path.resolve(dir));
		}
		const active = manager.getSessionFile();
		const file = active && path.resolve(active);
		const external = file && path.dirname(path.dirname(file)) !== sessionsRoot && !folders.has(path.dirname(file)) ? file : undefined;
		return { folders, external, key: JSON.stringify([external, ...folders]) };
	}

	async function scan(cache: LogCache, scope: ReturnType<typeof scanScope>, since: number): Promise<SessionData> {
		const data: SessionData = { rows: [], obs: [] };
		const seen = new Set<string>();
		const roots = new Map<string, Origin>();
		const childTurns = new Map<string, TurnRef | undefined>();
		const sessions = new Map<string, Origin>();
		let buffer: Buffer | undefined;
		const { folders, external } = scope;
		try {
			for (const dir of await fs.promises.readdir(sessionsRoot, { withFileTypes: true })) {
				if (dir.isDirectory()) folders.add(path.join(sessionsRoot, dir.name));
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') data.incomplete = true;
		}
		async function collectFile(file: string, hasChildren: boolean, optional = false) {
			let hit = cache.get(file);
			try {
				const st = await fs.promises.stat(file);
				if (!st.isFile()) return;
				seen.add(file);
				if (st.mtimeMs < since) {
					if (!hasChildren || !file.endsWith('.jsonl') || !await hasRecentChild(file.slice(0, -6), since)) return;
				}
				if (!hit || hit.stat.mtimeMs !== st.mtimeMs || hit.stat.ctimeMs !== st.ctimeMs || hit.stat.size !== st.size || hit.stat.ino !== st.ino) {
					hit = await updateFile(file, hit, buffer ??= Buffer.allocUnsafe(256 * 1024));
					cache.remember(file, hit);
				}
			} catch (error) {
				if (!optional || (error as NodeJS.ErrnoException).code !== 'ENOENT') data.incomplete = true;
				return;
			}
			if (hit.incomplete) data.incomplete = true;
			if (hit.origin) {
				sessions.set(file, hit.origin);
				sessions.set(hit.origin.session, hit.origin);
			}
			for (const records of [hit, hit.tail]) {
				if (records.children && records.origin) for (const [child, ref] of records.children) {
					roots.set(child, records.origin);
					childTurns.set(child, ref);
				}
				for (const r of records.rows) if (r.ts >= since) data.rows.push(r);
				for (const o of records.obs) if (o.ts >= since) data.obs.push(o);
			}
		}
		for (const folder of folders) {
			let files: fs.Dirent[];
			try { files = await fs.promises.readdir(folder, { withFileTypes: true }); }
			catch (error) {
				if ((error as NodeJS.ErrnoException).code !== 'ENOENT') data.incomplete = true;
				continue;
			}
			const subdirs = new Set(files.filter(item => item.isDirectory()).map(item => item.name));
			for (const { name } of files) {
				if (name.endsWith('.jsonl')) await collectFile(path.join(folder, name), subdirs.has(name.slice(0, -6)));
			}
		}
		if (external) await collectFile(external, true, true);
		if (roots.size) await includeChildren(cache, data, new Set(roots.keys()), { seen, roots, childTurns, since });
		data.lineage = { sessions };
		for (const file of cache.keys()) if (!seen.has(file)) cache.delete(file);
		return data;
	}

	function readData(ctx: SessionContext, since: number, scope = scanScope(ctx)): Promise<SessionData> {
		const root = scope.key;
		if (pending?.root === root && pending.since === since) return pending.promise;
		// Serialize different windows so only one scan mutates file offsets at a time.
		const cache = logs;
		const promise = (pending?.promise ?? Promise.resolve()).then(() => scan(cache, scope, since)).finally(() => {
			if (pending?.promise === promise) pending = undefined;
		});
		pending = { root, since, promise };
		return promise;
	}

	async function readToday(ctx: SessionContext, now: Date, force: boolean): Promise<SessionData> {
		const scope = scanScope(ctx);
		const root = scope.key;
		const midnight = startOfLocalDay(now);
		if (!force && todayCache?.root === root && todayCache.midnight === midnight && +now >= todayCache.scanned && +now - todayCache.scanned < 15_000) {
			return todayCache.data;
		}
		const cache = logs;
		const data = await readData(ctx, midnight, scope);
		if (cache === logs) todayCache = { root, midnight, scanned: now.getTime(), data };
		return data;
	}

	return { branchData, liveUsage, readData, readToday, invalidateLogs, resetBranch() { cursor = undefined; todayCache = undefined; } };
}

// All ranges are local-time, half-open. The comparison may require a wider
// disk scan, but never widens the rows presented as the current period.
interface TimeRange { since: number; until: number }
interface ReportPeriod extends TimeRange {
	previous?: TimeRange;
	commonDays?: number;
}

function historyPeriod(query: HistoryQuery, now: Date): ReportPeriod {
	const tomorrow = startOfLocalDay(now, 1);
	const throughNow = now.getTime() + 1;
	switch (query.mode) {
		case 'today': case 'week': {
			const week = query.mode === 'week';
			const offset = week ? -((now.getDay() + 6) % 7) : 0;
			const days = week ? 7 : 1;
			const cutoff = new Date(now);
			cutoff.setDate(now.getDate() - days);
			return {
				since: startOfLocalDay(now, offset), until: throughNow,
				previous: { since: startOfLocalDay(now, offset - days), until: cutoff.getTime() + 1 },
			};
		}
		case 'month': {
			const month = query.month ? new Date(query.month + '-01T00:00:00') : monthStart(now);
			const since = month.getTime();
			const next = monthStart(month, 1).getTime();
			if (next < tomorrow) return { since, until: next };
			const cutoff = new Date(now);
			cutoff.setMonth(now.getMonth() - 1);
			// March 31 has no counterpart in February. Compare complete shared days only.
			const shorter = cutoff.getTime() >= since;
			return {
				since, until: throughNow,
				previous: { since: monthStart(month, -1).getTime(), until: shorter ? since : cutoff.getTime() + 1 },
				commonDays: shorter ? new Date(since - 1).getDate() : undefined,
			};
		}
		case 'monthly': return { since: monthStart(now, 1 - query.months).getTime(), until: tomorrow };
		default: return { since: startOfLocalDay(now, 1 - ('days' in query ? query.days : 30)), until: tomorrow };
	}
}

function comparePeriod(period: ReportPeriod, now: Date, mode: HistoryQuery['mode'], rows: UsageRow[], totals: Totals, previous?: Totals) {
	const summary: MetricRow[] = [];
	const notes: string[] = [];
	if (previous) {
		let current = totals;
		if (period.commonDays) {
			const commonEnd = startOfLocalDay(new Date(period.since), period.commonDays);
			current = emptyTotals();
			for (const row of rows) if (row.ts < commonEnd) addUsage(current, row);
			summary.push({ label: '本月同期', totals: current });
			notes.push('同期只比较前 ' + period.commonDays + ' 个完整自然日');
		} else notes.push('同期截止 ' + String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0'));
		summary.push({ label: mode === 'today' ? '昨日同期' : mode === 'week' ? '上周同期' : '上月同期', totals: previous });
		notes.push(comparison(current, previous));
	}
	return { summary, notes };
}

function totalInput(t: Pick<Totals, 'input' | 'cacheRead' | 'cacheWrite'>): number {
	return t.input + t.cacheRead + t.cacheWrite;
}

function efficiency(rows: UsageRow[], total: Totals, branchTurns?: number) {
	const groups = new Map<string, Totals>();
	const turns = new Map<string, number>();
	const attributed = emptyTotals();
	let peak = 0;
	for (const r of rows) {
		const zero = !r.usage.tokensMissing && !totalInput(r.usage) && !r.usage.output && !r.usage.cost;
		const kind = zero ? '零用量' : r.child || r.requests !== undefined ? '子任务' : r.auxiliary ? '辅助调用' : '主模型';
		let group = groups.get(kind);
		if (!group) groups.set(kind, group = emptyTotals());
		addUsage(group, r);
		if (!r.turn) continue;
		addUsage(attributed, r);
		const key = (r.origin?.file ?? '') + '\0' + turnKey(r);
		const requests = (turns.get(key) ?? 0) + (r.requests ?? 1);
		turns.set(key, requests);
		peak = Math.max(peak, requests);
	}
	const n = branchTurns ?? turns.size;
	const ratio = (value: number, base: number) => base > 0 ? (value / base).toFixed(2) : '—';
	const avg = n && !attributed.unknownCosts ? fmtCost(attributed.cost / n) : '—';
	const share = total.cost > 0 && !total.unknownCosts ? ((groups.get('子任务')?.cost ?? 0) * 100 / total.cost).toFixed(1) + '%' : '—';
	const notes = [
		(branchTurns === undefined ? '有记录的轮次 ' : '用户轮次 ') + n + ' · 轮均请求 ' + ratio(attributed.requests, n) + ' · 轮均费用 ' + avg,
		'单轮最高请求数 ' + (n ? peak : '—') + ' · 未归属请求 ' + (total.requests - attributed.requests),
		'请求平均输入 ' + (total.unknownCacheReads ? '—' : ratio(totalInput(total), total.requests)) + ' · 输入输出比 ' + (total.unknownCacheReads ? '—' : ratio(totalInput(total), total.output)),
		'子任务费用占比 ' + share + ' · 缓存写读比 ' + (total.unknownCacheReads ? '—' : ratio(total.cacheWrite, total.cacheRead)),
		'输入含缓存读写 · 高消耗不等于低效率',
	];
	return { notes, groups: Array.from(groups, ([label, totals]) => ({ label, totals })) };
}

function contextNotes(ctx: ExtensionContext, branch: BranchSnapshot): string[] {
	const live = ctx.getContextUsage?.();
	const valid = live && Number.isFinite(live.tokens) && live.tokens >= 0 && Number.isFinite(live.contextWindow) && live.contextWindow > 0;
	const notes = ['当前上下文估计 ' + (valid ? `${live.tokens} / ${live.contextWindow}（${(100 * live.tokens / live.contextWindow).toFixed(1)}%）` : '—')];
	const entries = ctx.sessionManager.getBranch();
	const nodes: number[] = [];
	for (let i = 0; i < entries.length; i++) if (entries[i].type === 'compaction') nodes.push(i);
	notes.push('压缩节点 ' + nodes.length + (nodes.length ? ' · 相邻主请求的总输入 / 命中率（最近 5 次）' : ''));
	if (!nodes.length) return notes;
	const main = new Map<string, UsageRow>();
	for (const r of branch.rows) if (!r.auxiliary && !r.child && r.entryId) main.set(r.entryId, r);
	const neighbor = (index: number, step: number) => {
		for (let i = index + step; i >= 0 && i < entries.length; i += step) {
			const e = entries[i];
			if (e.type === 'compaction') break;
			if (e.type === 'message' && e.message.role === 'assistant') return main.get((branch.origin?.file ?? '') + '\0' + e.id);
		}
	};
	const usage = (r?: UsageRow) => {
		if (!r || r.usage.cacheReadMissing) return '—';
		const input = totalInput(r.usage);
		return input + ' / ' + (input ? (100 * r.usage.cacheRead / input).toFixed(1) + '%' : '—');
	};
	const tokens = (n?: number) => n !== undefined && Number.isFinite(n) && n >= 0 ? String(n) : '—';
	for (const index of nodes.slice(-5)) {
		const entry = entries[index];
		if (entry.type !== 'compaction') continue;
		const prev = neighbor(index, -1), next = neighbor(index, 1);
		const time = Date.parse(entry.timestamp);
		notes.push('压缩 ' + (Number.isFinite(time) ? recordTime(time) : '—') + ' · 上下文估计 ' + tokens(entry.tokensBefore) + ' → ' + tokens(entry.tokensAfter));
		const changed = prev && next && (prev.provider !== next.provider || prev.model !== next.model);
		notes.push('相邻请求 ' + usage(prev) + ' → ' + usage(next) + (changed ? ' · 模型或服务商不同' : ''));
	}
	return notes;
}

function efficiencyReport(ctx: ExtensionContext, branch: BranchSnapshot): Analysis {
	const totals = sumRows(branch.rows);
	const { notes, groups } = efficiency(branch.rows, totals, branch.turns);
	if (branch.incomplete) notes.push('部分日志无法读取 · 统计不完整');
	if (branch.missingChildren) notes.push('子任务日志缺失 · 仅统计已记录用量');
	return { kind: 'analysis', subtitle: '效率与上下文 · 当前分支', summary: [{ label: '会话', totals }],
		notes: [...notes, ...contextNotes(ctx, branch)], sections: [{ title: '请求来源', header: '类型', rows: groups }] };
}

function sessionReport(branch: BranchSnapshot): Analysis {
	const totals = sumRows(branch.rows);
	const n = branch.turns;
	const perTurn = Array.from({ length: n }, (_, i) => ({ label: '第 ' + (i + 1) + ' 轮', totals: emptyTotals() }));
	const attributed = emptyTotals();
	for (const r of branch.rows) if (r.turn && r.turn <= n) {
		addUsage(perTurn[r.turn - 1].totals, r);
		addUsage(attributed, r);
	}
	perTurn.sort((a, b) => b.totals.cost - a.totals.cost);
	const avg = n ? totalCost({ ...attributed, cost: attributed.cost / n }) : '—';
	const peak = perTurn[0];
	const notes = [
		`用户轮次 ${n} · 每轮请求 ${n ? (attributed.requests / n).toFixed(1) : '—'} · 每轮费用 ${avg}`,
		`缓存读取 ${tokenText(totals, 'cacheRead')} · 写入 ${tokenText(totals, 'cacheWrite')}`,
		'单轮峰值 ' + (peak && !attributed.unknownCosts ? peak.label + ' · ' + totalCost(peak.totals) : '—'),
	];
	if (totals.requests !== attributed.requests) notes.push('未归入轮次的请求 ' + (totals.requests - attributed.requests));
	return { kind: 'analysis', subtitle: '当前会话 · 当前分支', summary: [{ label: '会话', totals }, { label: '本轮', totals: branch.turn }], notes,
		sections: [{ title: '高消耗轮次 · 前 10', header: '轮次', rows: perTurn.slice(0, 10) }] };
}

function calendarReport(
	query: CalendarQuery,
	now: Date, period: ReportPeriod, rows: UsageRow[], incomplete: boolean, previous?: Totals,
): ReportModel {
	const { since, until } = period;
	const totals = sumRows(rows);
	const { summary, notes } = comparePeriod(period, now, query.mode, rows, totals, previous);
	if (incomplete) notes.push('日志不完整 · 仅统计已记录用量');
	if (query.mode === 'today') {
		const slots = groupTotals(rows, r => Math.floor(new Date(r.ts).getHours() / 5) * 5);
		const buckets = Array.from(slots, ([hour, totals]) => {
			const end = Math.min(hour + 5, 24);
			const label = String(hour).padStart(2, '0') + ':00-' + String(end).padStart(2, '0') + ':00';
			return { label, totals };
		}).sort((a, b) => a.label.localeCompare(b.label));
		return {
			kind: 'today', subtitle: localDayKey(since),
			summary: [{ label: '今日合计', totals, highlight: true }, ...summary], notes,
			models: modelTotals(rows), buckets, totalModelCost: totals.cost,
		};
	}
	const month = new Date(since);
	const end = new Date(until - 1);
	const monthly = query.mode === 'monthly';
	const label = monthly ? '近 ' + query.months + ' 个月' : query.mode === 'week' ? '本周' : monthKey(month);
	let periods: MetricRow[];
	if (monthly) {
		periods = monthlyTotals(rows, now, query.months);
	} else {
		periods = dailyTotals(rows, end, query.mode === 'week' ? (now.getDay() + 6) % 7 + 1 : end.getDate());
		periods[0].today = !!period.previous;
	}
	if (query.mode === 'month') {
		const historical = !period.previous;
		const { length, elapsed } = historical ? { length: end.getDate(), elapsed: end.getDate() } : monthProgress(now);
		const reliable = elapsed > 0 && !totals.unknownCosts && !incomplete;
		const daily = reliable ? totals.cost / elapsed : undefined;
		notes.push('日均费用 ' + (daily === undefined ? '—' : fmtCost(daily)) + (historical ? '' : ' · 预计全月 ' + (daily === undefined ? '—' : fmtCost(daily * length))));
	}
	return { kind: 'analysis', subtitle: label + ' · 自然周期', summary: [{ label, totals }, ...summary],
		notes: [localDayKey(since) + ' 至 ' + localDayKey(until - 1), ...notes],
		sections: [{ title: monthly ? '每月明细' : '每日明细', header: monthly ? '月份' : '日期', rows: periods }] };
}

function rollingReport(query: RollingQuery, now: Date, rows: UsageRow[], origin?: Origin): ReportModel {
	const { mode, days } = query;
	if (mode === 'cache') {
		const totals = sumRows(rows);
		const models = ranked(rows, r => (r.provider ? r.provider + ' / ' : '') + r.model);
		const trend = dailyTotals(rows, now, Math.min(days, 14));
		return { kind: 'analysis', subtitle: '缓存效益 · 近 ' + days + ' 天', summary: [{ label: '合计', totals }],
			notes: cacheNotes(rows, totals), sections: [
				{ title: '各模型命中率', header: '模型', rows: models },
				{ title: '命中率趋势 · 近 ' + trend.length + ' 天', header: '日期', rows: trend },
			] };
	}
	if (mode === 'provider') {
		const providers = ranked(rows, r => r.provider || '未知');
		const models = ranked(rows, r => (r.provider || '未知') + ' / ' + r.model);
		return { kind: 'analysis', subtitle: '服务商 · 近 ' + days + ' 天', summary: [{ label: '合计', totals: sumRows(rows) }], notes: [],
			sections: [{ title: '服务商费用排名', header: '服务商', rows: providers }, { title: '同名模型按服务商拆分', header: '服务商 / 模型', rows: models }] };
	}
	if (mode === 'sessions') {
		const { top, count } = rankedSessions(rows, 20);
		return { kind: 'analysis', subtitle: '会话排名 · 近 ' + days + ' 天', summary: [{ label: '合计', totals: sumRows(rows) }], notes: [],
			sections: [{ title: '高消耗会话 · 前 20 / 共 ' + count, header: '会话 · 项目', rows: top }] };
	}
	if (mode === 'project') {
		const { current } = query;
		const selected = current ? rows.filter(r => r.origin?.project === origin?.project || r.origin?.file === origin?.file) : rows;
		const projects = rankedProjects(selected);
		return { kind: 'analysis', subtitle: (current ? '当前项目' : '项目排名') + ' · 近 ' + days + ' 天',
			summary: [{ label: '合计', totals: sumRows(selected) }], notes: [],
			sections: [{ title: '按费用排序', header: '项目', rows: projects }] };
	}
	return {
		kind: 'daily', subtitle: '近 ' + days + ' 天',
		summary: [{ label: '近' + days + '天合计', totals: sumRows(rows), highlight: true }],
		days: dailyTotals(rows, now, days),
	};
}

function overviewReport(mode: 'overview' | 'model', now: Date, { rows, obs }: SessionData): ReportModel {
	const todayStart = startOfLocalDay(now);
	const yesterday = startOfLocalDay(now, -1);
	const week = startOfLocalDay(now, -6);
	const today = emptyTotals();
	const prior = emptyTotals();
	const weekly = emptyTotals();
	const total = emptyTotals();
	for (const row of rows) {
		addUsage(total, row);
		if (row.ts >= week) addUsage(weekly, row);
		if (row.ts >= todayStart) addUsage(today, row);
		else if (row.ts >= yesterday) addUsage(prior, row);
	}
	const summary: MetricRow[] = [
		{ label: '今日', totals: today, highlight: true, today: true },
		{ label: '昨日', totals: prior },
		{ label: '近 7 天', totals: weekly },
		{ label: '近 30 天', totals: total, highlight: true },
	];
	const sortedModels = modelTotals(rows);
	const totalModelCost = total.cost;
	if (mode === 'model') {
		return { kind: 'model', subtitle: '模型分析', summary, models: sortedModels, totalModelCost };
	}
	const dayRows = dailyTotals(rows, now, 14);
	const upstream = buildUpstreamSummary(linkCaptures(rows, obs), rows);
	return { kind: 'overview', subtitle: '总览 · 近 30 天', summary, days: dayRows, models: sortedModels.slice(0, 10), totalModelCost, ...(upstream.count > 0 ? { upstream } : {}) };
}

function widgetSnapshot(branch: BranchSnapshot, disk: SessionData, now: Date): WidgetSnapshot {
	const today = mergeData(branch, disk, startOfLocalDay(now), startOfLocalDay(now, 1));
	return { turn: branch.turn, session: sumRows(branch.rows), today: sumRows(today.rows), up: branch.latest };
}

// A branch-only query never scans the history directory. For other queries,
// read the widest window once and deduplicate the two periods independently.
async function queryReport(
	store: ReturnType<typeof createUsageStore>, ctx: SessionContext, query: ReportQuery, now: Date,
): Promise<{ report: ReportModel; incomplete?: boolean }> {
	const branch = await store.branchData(ctx, query.mode === 'session');
	if (query.mode === 'turn') {
		return { incomplete: incompleteLogs(branch), report: { kind: 'turn', subtitle: '当前分支 · 最近一轮', summary: [{ label: '本轮', totals: branch.turn, highlight: true }] } };
	}
	if (query.mode === 'session') return { incomplete: incompleteLogs(branch), report: sessionReport(branch) };
	if (query.mode === 'upstream' && query.scope === 'session') {
		return { incomplete: incompleteLogs(branch), report: upstreamReport(branch, '当前分支', query.filter, query.limit) };
	}
	const period = query.mode === 'upstream'
		? historyPeriod({ mode: 'daily', days: query.scope === 'today' ? 1 : 30 }, now)
		: historyPeriod(query, now);
	const disk = await store.readData(ctx, period.previous?.since ?? period.since);
	const data = mergeData(branch, disk, period.since, period.until);
	let report: ReportModel;
	switch (query.mode) {
		case 'upstream':
			report = upstreamReport(data, query.scope === 'today' ? '今日' : '近 30 天', query.filter, query.limit);
			break;
		case 'today': case 'week': case 'month': case 'monthly': {
			const range = period.previous;
			const previous = range && !incompleteLogs(data) ? sumRows(mergeData(branch, disk, range.since, range.until).rows) : undefined;
			report = calendarReport(query, now, period, data.rows, incompleteLogs(data), previous);
			break;
		}
		case 'model': case 'overview':
			report = overviewReport(query.mode, now, data);
			break;
		default:
			report = rollingReport(query, now, data.rows, branch.origin);
	}
	return { report, incomplete: incompleteLogs(data) };
}

function buildWidgetCard(snap: WidgetSnapshot, widgetMode: WidgetMode, width: number, theme: ThemeLike): string[] {
	if (width <= 0) return [];
	const outerW = width - 1;
	const innerW = outerW - 6;
	const b = theme.symbols.box;
	const railFg = (s: string) => theme.fg('borderMuted', s);
	const frameFg = (s: string) => theme.fg('border', s);

	let badgePlain = '';
	let badgeStyled = '';
	if (snap.up) {
		if (snap.up.reported && snap.up.requested && snap.up.reported !== snap.up.requested) {
			badgePlain = `上游 ${terminalText(snap.up.requested)}→${terminalText(snap.up.reported)}`;
			badgeStyled = theme.fg('warning', badgePlain);
		} else if (snap.up.reported) {
			badgePlain = `上游 ${terminalText(snap.up.reported)}`;
			badgeStyled = theme.fg(snap.up.requested ? 'success' : 'dim', badgePlain);
		} else {
			badgePlain = '上游 未返回';
			badgeStyled = theme.fg('dim', badgePlain);
		}
	}

	const detailed = widgetMode === 'detailed';
	const metrics: [string, Totals][] = [['会话', snap.session], ['今日', snap.today]];
	if (detailed || widgetMode === 'compact') metrics.unshift(['本轮', snap.turn]);
	if (widgetMode === 'compact') {
		const parts = metrics.map(([label, v]) => label + ' ' + styleCost(theme, totalCost(v)));
		const gap = theme.fg('dim', ' │ ');
		const join = plainWidth(parts.join(gap)) <= width ? gap : ' ';
		let line = '';
		for (const part of [...parts, '缓存 ' + styleCache(theme, snap.session), badgeStyled]) {
			if (!part) continue;
			const next = line ? line + join + part : part;
			if (plainWidth(next) <= width) line = next;
		}
		return [line || truncatePlain('本轮 ' + totalCost(snap.turn), width)];
	}

	const costs = metrics.map(([, v]) => totalCost(v));
	const costWidth = maxCellWidth(costs, 1);
	if (innerW < 5 + costWidth) {
		return metrics.map(([label], i) => {
			const cost = costs[i];
			if (plainWidth(cost) > width) return truncatePlain(label, width);
			return fitPlain(label, width - plainWidth(cost)) + styleCost(theme, cost);
		});
	}
	const title = 'Token 用量';
	const available = outerW - plainWidth(title) - 10;
	if (plainWidth(badgePlain) > available) {
		const mismatch = snap.up?.requested && snap.up.reported && snap.up.requested !== snap.up.reported;
		badgePlain = mismatch ? '上游不一致' : '';
		badgeStyled = theme.fg('warning', badgePlain);
	}
	const showBadge = badgePlain && plainWidth(badgePlain) <= available;
	const fill = outerW - plainWidth(title) - (showBadge ? plainWidth(badgePlain) + 8 : 5);
	const topLine = fill >= 1 ? frameFg(b.topLeft + b.horizontal + ' ') + theme.style('accent strong', title)
		+ frameFg(' ' + b.horizontal.repeat(fill)) + (showBadge ? ' ' + badgeStyled + frameFg(' ' + b.horizontal) : '') + frameFg(b.topRight)
		: topFrameBorder(title, '', outerW, theme);

	// Select whole columns for all rows together. Never clip a currency value to fit a token column.
	const columns = [
		...(detailed ? [{ rank: 1, values: metrics.map(([, v]) => v.requests + ' 请求') }] : []),
		{ rank: 3, values: metrics.map(([, v]) => '↑ ' + tokenText(v, 'input')) },
		{ rank: 4, values: metrics.map(([, v]) => '↓ ' + tokenText(v, 'output')) },
		{ rank: 2, values: metrics.map(([, v]) => theme.fg('muted', '缓存 ') + styleCache(theme, v)) },
		{ rank: 0, values: costs.map(cost => styleCost(theme, cost)) },
	].map(col => ({ ...col, width: maxCellWidth(col.values, 1) }));
	let remaining = innerW - 4;
	for (const col of [...columns].sort((a, b) => a.rank - b.rank)) {
		if (remaining > col.width) remaining -= col.width + 1;
		else col.width = 0;
	}
	const visible = columns.filter(col => col.width);
	const gap = ' '.repeat(1 + Math.floor(remaining / visible.length));
	const rows = metrics.map(([label], i) => {
		const cells = visible.map(col => padLeftAnsi(col.values[i], col.width));
		const text = theme.style('accent strong', label) + gap + cells.join(gap);
		return railFg(b.vertical) + '  ' + padAnsi(text, innerW) + '  ' + railFg(b.vertical);
	});
	return [topLine, ...rows, bottomFrameBorder('', outerW, theme)];
}

function monthlyTotals(rows: UsageRow[], now: Date, months: number): MetricRow[] {
	const periods = Array.from({ length: months }, (_, i) => ({ label: monthKey(monthStart(now, -i)), totals: emptyTotals() }));
	for (const row of rows) {
		const d = new Date(row.ts);
		const i = 12 * (now.getFullYear() - d.getFullYear()) + now.getMonth() - d.getMonth();
		addUsage(periods[i].totals, row);
	}
	return periods;
}

function rankedSessions(rows: UsageRow[], limit?: number, interactive = false): { top: DashboardMetric[]; count: number } {
	const origins = new Map<string, Origin>();
	const sessions = ranked(rows, r => {
		if (r.origin) origins.set(r.origin.file, r.origin);
		return r.origin?.file ?? '';
	});
	const top: DashboardMetric[] = limit === undefined ? sessions : sessions.slice(0, limit);
	for (const row of top) {
		const origin = origins.get(row.label);
		if (interactive) row.key = row.label;
		row.label = origin ? terminalText(origin.session).slice(-10) + ' · ' + projectLabel(origin.project) : '未知';
	}
	return { top, count: sessions.length };
}

function rankedProjects(selected: UsageRow[], interactive = false): DashboardMetric[] {
	const projects: DashboardMetric[] = ranked(selected, r => r.origin?.project ?? '未知');
	const names = new Map<string, number>();
	for (const p of projects) {
		const name = projectLabel(p.label);
		names.set(name, (names.get(name) ?? 0) + 1);
		if (interactive) p.key = p.label;
	}
	for (const p of projects) {
		const name = projectLabel(p.label);
		p.label = names.get(name) === 1 ? name : terminalText(p.label);
	}
	return projects;
}

const dashboardPages = ['总览', '项目', '会话', '模型', '服务商', '缓存', '上游', '趋势'] as const;
type DashboardPage = typeof dashboardPages[number];
const dashboardPeriods = ['今日', '昨日', '本周', '近 7 天', '本月', '近 30 天', '上月', '自定义'] as const;
type DashboardPeriod = typeof dashboardPeriods[number];
type DashboardMetric = MetricRow & { key?: string; record?: UsageRow };
type DashboardItem = DashboardMetric | { label: string; pair: UpstreamPair; capture?: ObsRow; record?: UsageRow };
interface DrillLevel {
	name: '项目内会话' | '用户轮次' | '请求明细' | '服务商模型' | '上游记录';
	parent: DashboardItem;
	rows: UsageRow[];
	items: DashboardItem[];
	notes?: string[];
}

function turnKey(row: UsageRow): string {
	return row.turnId ? 'id:' + row.turnId : String(row.turn ?? 0);
}

function turnItems(rows: UsageRow[]): DashboardMetric[] {
	const numbers = new Map<string, number>();
	for (const row of rows) {
		const key = turnKey(row);
		if (!numbers.has(key)) numbers.set(key, row.turn ?? 0);
	}
	// An active branch and a historical sibling can have the same ordinal.
	const used = new Set<number>();
	const repeated = new Set<number>();
	for (const n of numbers.values()) {
		if (used.has(n)) repeated.add(n);
		used.add(n);
	}
	return Array.from(groupTotals(rows, turnKey), ([key, totals]) => {
		const n = numbers.get(key)!;
		const suffix = repeated.has(n) ? ' · ' + key.slice(3) : '';
		return { key, totals, n, label: n ? '第 ' + n + ' 轮' + suffix : '未归属用量' };
	}).sort((a, b) => b.n - a.n);
}

function recordTime(ts: number): string {
	return localDayKey(ts) + ' ' + new Date(ts).toTimeString().slice(0, 8);
}

function usageKind(row: UsageRow): string {
	if (row.requests !== undefined) return '同步汇总';
	if (row.auxiliary) return '辅助调用';
	return row.child ? '异步子任务' : '主模型';
}

function requestItems(rows: UsageRow[]): DashboardMetric[] {
	return rows.map(record => {
		const totals = emptyTotals();
		addUsage(totals, record);
		return { label: usageKind(record) + ' · ' + record.model + ' · ' + recordTime(record.ts), totals, record };
	}).sort((a, b) => b.record.ts - a.record.ts);
}

function captureLevel(data: DashboardData, parent: DashboardItem & { pair: UpstreamPair }): DrillLevel {

	const rows: UsageRow[] = [];
	const items: DashboardItem[] = [];
	const key = upstreamKey(parent.pair);
	for (const capture of data.obs) {
		if (upstreamKey(capture) !== key) continue;
		const record = capture.record;
		if (record) rows.push(record);
		const label = (record ? '已关联' : '未关联') + ' · ' + recordTime(capture.ts) + ' · ' + capture.responseId;
		items.push({ label, capture, record, pair: { ...capture, count: 1, cost: record?.usage.cost ?? 0,
			unknownCosts: record?.usage.cost === undefined ? 1 : 0 } });
	}
	return { name: '上游记录', parent, rows, items, notes: ['关联请求 ' + rows.length + ' · 未关联 ' + (items.length - rows.length)] };
}

function drillInto(data: DashboardData, page: DashboardPage, level: DrillLevel | undefined, parent: DashboardItem): DrillLevel | undefined {
	if ('pair' in parent) return parent.capture ? undefined : captureLevel(data, parent);
	const source = level?.rows ?? data.rows;
	switch (level?.name ?? page) {
		case '总览': case '项目': {
			const rows = source.filter(r => (r.origin?.project ?? '未知') === parent.key);
			return { name: '项目内会话', parent, rows, items: rankedSessions(rows, undefined, true).top };
		}
		case '项目内会话': case '会话': {
			const rows = source.filter(r => (r.origin?.file ?? '') === parent.key);
			return { name: '用户轮次', parent, rows, items: turnItems(rows) };
		}
		case '用户轮次': {
			const rows = source.filter(r => turnKey(r) === parent.key);
			return { name: '请求明细', parent, rows, items: requestItems(rows) };
		}
		case '服务商': {
			const rows = source.filter(r => (r.provider || '未知') === parent.key);
			const items = modelTotals(rows).map(({ model, totals }) => ({ label: model, key: model, totals }));
			return { name: '服务商模型', parent, rows, items, notes: cacheNotes(rows, parent.totals) };
		}
	}
}

function recordDetails(row: UsageRow): string[] {
	const type = usageKind(row);
	const details = [type + ' · ' + recordTime(row.ts), '服务商  ' + (row.provider || '未知'), '模型  ' + row.model];
	if (row.origin) details.push('项目  ' + projectLabel(row.origin.project), '会话  ' + row.origin.session);
	details.push(row.turn ? '发起轮次  第 ' + row.turn + ' 轮' : '未归属用量 · 无可靠的发起轮次');
	if (row.requests !== undefined) details.push('仅有同步汇总，无法展开单次请求');
	else if (row.responseId) details.push('响应 ID  ' + row.responseId);
	return details;
}

function drillDetails(item: DashboardItem, level: DrillLevel | undefined): string[] {
	if (item.record) {
		const row = item.record;
		const metrics = 'pair' in item ? sumRows([row]) : item.totals;
		const details = recordDetails(row);
		if ('pair' in item) details.unshift('请求模型  ' + (item.pair.requested || '未知'), '返回模型  ' + (item.pair.reported || '未返回'));
		return [...details, ...itemDetails({ label: '用量', totals: metrics }), ...cacheNotes([row], metrics)];
	}
	if ('pair' in item && item.capture) return ['未关联 · 范围内无对应请求', '捕获时间  ' + recordTime(item.capture.ts),
		'响应 ID  ' + item.capture.responseId, ...itemDetails(item)];
	const lines = itemDetails(item);
	if (level?.name === '服务商模型' && 'totals' in item) {
		const rows = level.rows.filter(r => r.model === item.key);
		lines.push('服务商  ' + level.parent.label, ...cacheNotes(rows, item.totals));
	}
	return lines;
}
interface DashboardData {
	obs: LinkedCapture[];
	missingChildren: boolean;
	range: TimeRange;
	totals: Totals;
	upstream: UpstreamSummary;
	rows: UsageRow[];
	trend: MetricRow[];
	monthly: boolean;
	incomplete: boolean;
}

function customRange(input: string, now: Date): TimeRange | undefined {
	const dates = /^([1-9]\d{3}-\d{2}-\d{2})\s+([1-9]\d{3}-\d{2}-\d{2})$/.exec(input.trim());
	if (!dates) return;
	const start = new Date(dates[1] + 'T00:00:00');
	const end = new Date(dates[2] + 'T00:00:00');
	if (localDayKey(+start) !== dates[1] || localDayKey(+end) !== dates[2] || start > end || end > now) return;
	return { since: +start, until: startOfLocalDay(end, 1) };
}

function dashboardRange(period: Exclude<DashboardPeriod, '自定义'>, now: Date): TimeRange {
	switch (period) {
		case '今日': return historyPeriod({ mode: 'today' }, now);
		case '昨日': return { since: startOfLocalDay(now, -1), until: startOfLocalDay(now) };
		case '本周': return historyPeriod({ mode: 'week' }, now);
		case '本月': return historyPeriod({ mode: 'month' }, now);
		case '上月': return historyPeriod({ mode: 'month', month: monthKey(monthStart(now, -1)) }, now);
		default: return historyPeriod({ mode: 'daily', days: period === '近 7 天' ? 7 : 30 }, now);
	}
}

// One deduplicated snapshot per range. Page switches, search and sorting are local.
async function rangeSnapshot(store: ReturnType<typeof createUsageStore>, ctx: SessionContext, range: TimeRange): Promise<DashboardData> {
	const branch = await store.branchData(ctx, true);
	const disk = await store.readData(ctx, range.since);
	const { rows, obs: captures, incomplete, missingChildren } = mergeData(branch, disk, range.since, range.until);
	const obs = linkCaptures(rows, captures);
	const start = new Date(range.since);
	const end = new Date(range.until - 1);
	// Count calendar dates, not 24-hour blocks, across DST transitions.
	const days = 1 + (Date.UTC(end.getFullYear(), end.getMonth(), end.getDate()) - Date.UTC(start.getFullYear(), start.getMonth(), start.getDate())) / 86400000;
	const monthly = days > 366;
	const trend = monthly ? monthlyTotals(rows, end, (end.getFullYear() - start.getFullYear()) * 12 + end.getMonth() - start.getMonth() + 1)
		: dailyTotals(rows, end, days);
	return { range, rows, obs, totals: sumRows(rows), upstream: buildUpstreamSummary(obs, rows), trend, monthly,
		incomplete: !!incomplete, missingChildren: !!missingChildren };
}

function dashboardItems(data: DashboardData, page: DashboardPage): DashboardItem[] {
	const { rows } = data;
	switch (page) {
		case '总览': case '项目': return rankedProjects(rows, true);
		case '会话': return rankedSessions(rows, undefined, true).top;
		case '模型': return modelTotals(rows).map(({ model, totals }) => ({ label: model, totals }));
		case '服务商': {
			const providers: DashboardMetric[] = ranked(rows, r => r.provider || '未知');
			for (const provider of providers) provider.key = provider.label;
			return providers;
		}
		case '缓存': return ranked(rows, r => (r.provider ? r.provider + ' / ' : '') + r.model);
		case '上游': return data.upstream.pairs.map(pair => ({ label: (pair.requested || '未知') + ' → ' + (pair.reported || '未返回'), pair }));
		case '趋势': return data.totals.requests ? data.trend : [];
	}
}

function dashboardTrend(series: MetricRow[], width: number, theme: ThemeLike): string {
	const points = Math.min(series.length, Math.max(1, width));
	const costs = Array.from({ length: points }, () => ({ cost: 0, missing: false }));
	for (let i = 0; i < series.length; i++) {
		const slot = costs[Math.floor(i * points / series.length)];
		const t = series[series.length - 1 - i].totals;
		addCost(slot, t);
		if (t.unknownCosts) slot.missing = true;
	}
	const peak = Math.max(0, ...costs.map(s => s.cost));
	return theme.fg('accent', costs.map(s => s.missing ? '?' : !s.cost ? '·' : '▁▂▃▄▅▆▇█'[Math.ceil(8 * s.cost / peak) - 1]).join(''));
}

const dashboardSorts = ['默认', '费用', '次数', '名称'] as const;
const dashboardHelp = [
	'← →   切换页面，保留时间范围', '↑ ↓   选择一行，PgUp / PgDn 翻页', 'Enter   逐级查看或打开明细', 'D   直接查看当前行汇总', '←   下钻时返回上层，保留筛选和位置',
	'Tab / Shift+Tab   后一个 / 前一个时间范围', 'C   自定义起止日期（包含首尾两天）',
	'/   搜索当前列表，Enter 应用，Esc 取消', 'S   切换默认、费用、次数、名称排序',
	'E   查看本层效率（不受列表搜索影响）',
	'B   查看本月分服务商预算（独立于所选日期）',
	'R   重新读取日志；刷新或换日期回到顶层', 'Esc   返回、清除搜索或关闭面板',
	'费用为 API 等效估算。— 未知，≥ 已知小计。', '趋势从左到右，? 表示该段费用不完整。',
];

function itemDetails(item: DashboardItem): string[] {
	if ('pair' in item) {
		const p = item.pair;
		return [item.label, '请求模型  ' + (p.requested || '未知'), '返回模型  ' + (p.reported || '未返回'),
			'捕获次数  ' + p.count, '涉及费用  ' + totalCost(p), '来源  ' + (p.source || '—')];
	}
	const t = item.totals;
	return [item.label, '等效费用  ' + totalCost(t), '请求次数  ' + t.requests,
		'非缓存输入  ' + tokenText(t, 'input', true), '输出  ' + tokenText(t, 'output', true), '缓存命中率  ' + hitRate(t),
		'缓存读取  ' + tokenText(t, 'cacheRead', true), '缓存写入  ' + tokenText(t, 'cacheWrite', true), '总输入  ' + tokenText(t, 'totalInput', true),
		'费用未知的请求  ' + (t.unknownCosts ?? 0), 'Token 未知的请求  ' + (t.unknownTokens ?? 0), '缓存读取未知的请求  ' + (t.unknownCacheReads ?? 0)];
}

function dashboardTable(items: DashboardItem[], page: DashboardPage, width: number, theme: ThemeLike, selected: number, peak: number, level?: DrillLevel): string[] {
	const pairs = page === '上游';
	const title = level?.name ?? (page === '总览' ? '项目' : pairs ? '请求 → 返回' : page === '趋势' ? '日期' : page);
	const costW = Math.max(7, ...items.map(i => plainWidth(totalCost('pair' in i ? i.pair : i.totals))));
	const count = width >= 37;
	const tokens = !pairs && width >= 72;
	const cache = !pairs && width >= 49;
	const status = pairs && width >= 48;
	const bar = width >= 88 && !pairs;
	const labelW = Math.max(1, width - 4 - costW - (count ? 10 : 0) - (tokens ? 22 : 0) - (cache || status ? 10 : 0) - (bar ? 16 : 0));
	const right = (text: string, size: number) => '  ' + fitPlain(text, size, 'right');
	const header = '  ' + fitPlain(title, labelW) + (count ? right(pairs ? '捕获' : '请求', 8) : '')
		+ (tokens ? right('输入', 9) + right('输出', 9) : '') + (cache ? right('命中率', 8) : '')
		+ (status ? right('状态', 8) : '') + right('费用', costW) + (bar ? '  相对费用' : '');
	const lines = [theme.style('muted strong', header)];
	for (const [i, item] of items.entries()) {
		const active = i === selected;
		const prefix = (active ? '› ' : '  ') + fitPlain(item.label, labelW);
		let line = active ? theme.style('accent strong', prefix) : prefix;
		if ('pair' in item) {
			const p = item.pair;
			if (count) line += right(String(p.count), 8);
			if (status) line += '  ' + padLeftAnsi(upstreamStatus(p, theme), 8);
			line += styleCost(theme, right(totalCost(p), costW));
		} else {
			const t = item.totals;
			if (count) line += right(String(t.requests), 8);
			if (tokens) line += right(tokenText(t, 'input'), 9) + right(tokenText(t, 'output'), 9);
			if (cache) line += '  ' + padLeftAnsi(styleCache(theme, t), 8);
			line += styleCost(theme, right(totalCost(t), costW));
			if (bar) line += '  ' + (totalCost(t) === '—' ? theme.fg('dim', '—') : barStr(peak ? t.cost / peak : 0, 14, theme));
		}
		lines.push(line);
	}
	return lines;
}

function dashboardKey(raw: string): string {
	const code = /^\x1b\[(\d+)(?:;1(?::1)?)?u$/.exec(raw);
	if (code && +code[1] <= 0x10ffff) raw = String.fromCodePoint(+code[1]);
	if (/^\x1b(?:O|\[)(?:1;1)?[ABCD]$/.test(raw)) return ({ A: 'up', B: 'down', C: 'right', D: 'left' } as const)[raw.at(-1) as 'A' | 'B' | 'C' | 'D'];
	switch (raw) {
		case '\r': case '\n': return 'enter';
		case '\x1b': case '\x03': return 'escape';
		case '\x7f': case '\b': return 'backspace';
		case '\t': return 'tab';
		case '\x1b[Z': case '\x1b[9;2u': return 'backtab';
		case '\x1b[5~': return 'pgup';
		case '\x1b[6~': return 'pgdown';
		default: return raw;
	}
}

async function openDashboard(ctx: ExtensionContext, store: ReturnType<typeof createUsageStore>, invalidateLogs: () => void, budgets: Budgets) {
	await ctx.ui.custom<void>((ui, theme, _keys, done) => {
		let data: DashboardData | undefined;
		let level: DrillLevel | undefined;
		let details: string[] = [];
		let detailTitle = '';
		let page: DashboardPage = '总览';
		let period: DashboardPeriod = '近 7 天';
		let custom: TimeRange | undefined;
		let mode: 'list' | 'search' | 'dates' | 'detail' | 'budget' | 'help' = 'list';
		let sequence = 0, selected = 0, offset = 0, capacity = 1, sort = 0, scroll = 0, maxScroll = 0;
		let filter = '', input = '', error = '';
		let items: DashboardItem[] = [], visible: DashboardItem[] = [];
		let peak = 0;
		let notes: string[] = [];

		function updateList() {
			const term = filter.toLowerCase();
			visible = term ? items.filter(item => item.label.toLowerCase().includes(term)) : sort ? items.slice() : items;
			if (sort === 1) visible.sort((a, b) => ('pair' in b ? b.pair : b.totals).cost - ('pair' in a ? a.pair : a.totals).cost);
			if (sort === 2) visible.sort((a, b) => ('pair' in b ? b.pair.count : b.totals.requests) - ('pair' in a ? a.pair.count : a.totals.requests));
			if (sort === 3) visible.sort((a, b) => a.label.localeCompare(b.label));
			selected = offset = 0;
		}

		function changePage(next: DashboardPage) {
			if (next !== page) {
				filter = '';
				sort = 0;
			}
			page = next;
			if (!data) return;
			const up = data.upstream;
			notes = page === '缓存' ? cacheNotes(data.rows, data.totals)
				: page === '上游' ? [`捕获 ${up.count}   覆盖率 ${up.coverage}   有效返回率 ${up.returnRate}   一致率 ${up.rate}`,
					`一致 ${up.matched}   不一致 ${up.mismatch}   未返回 ${up.missing}   请求未知 ${up.unidentified}`] : [];
			setItems(dashboardItems(data, page));
		}

		function setItems(next: DashboardItem[]) {
			items = next;
			peak = 0;
			for (const item of items) {
				item.label = terminalText(item.label);
				if ('totals' in item) peak = Math.max(peak, item.totals.cost);
			}
			updateList();
		}

		// Preserve the actual ordered rows and viewport. Esc never re-queries a changing log.
		function snapshot() {
			return { level, items, visible, filter, sort, selected, offset, notes, peak };
		}
		const parents: ReturnType<typeof snapshot>[] = [];
		function back() {
			const parent = parents.pop();
			if (parent) ({ level, items, visible, filter, sort, selected, offset, notes, peak } = parent);
		}

		function openItem(data: DashboardData, detailOnly: boolean) {
			const item = visible[selected];
			if (!item) return;
			const next = detailOnly ? undefined : drillInto(data, page, level, item);
			if (!next) {
				mode = 'detail';
				scroll = 0;
				details = drillDetails(item, level);
				detailTitle = (level?.name ?? page) + ' · 详情';
				return;
			}
			parents.push(snapshot());
			level = next;
			filter = '';
			sort = 0;
			notes = next.notes ?? [];
			setItems(next.items);
		}

		async function showBudget() {
			const ticket = ++sequence;
			mode = 'budget';
			detailTitle = '本月预算';
			details = ['正在读取本月日志…'];
			scroll = 0;
			ui.requestRender();
			try {
				const report = await budgetReport(store, ctx, budgets);
				if (ticket !== sequence || mode !== 'budget') return;
				detailTitle = report.subtitle;
				details = report.notes;
			} catch {
				if (ticket !== sequence || mode !== 'budget') return;
				details = ['无法读取本月日志 · Esc 返回后重试'];
			}
			ui.requestRender();
		}

		async function load() {
			const ticket = ++sequence;
			while (parents.length) back();
			const range = period === '自定义' ? custom! : dashboardRange(period, new Date());
			data = undefined;
			error = '';
			mode = 'list';
			ui.requestRender();
			try {
				const result = await rangeSnapshot(store, ctx, range);
				if (ticket !== sequence) return;
				data = result;
				changePage(page);
			} catch (e) {
				if (ticket !== sequence) return;
				error = '读取失败 · R 重试：' + terminalText(e instanceof Error ? e.message : String(e));
			}
			ui.requestRender();
		}

		function render(width: number): string[] {
			const height = Math.max(1, ui.size().rows - 1);
			const w = Math.min(120, Math.max(0, width - (width >= 44 ? 4 : 0)));
			if (w < 22 || height < 9) return [truncatePlain('请放大终端 · Esc 退出', w)];
			const pad = ' '.repeat(Math.max(0, Math.floor((width - w) / 2)));
			const accent = (text: string) => theme.style('accent strong', text);
			const muted = (text: string) => theme.fg('muted', text);
			const rail = theme.fg('borderMuted', '─'.repeat(w));
			const frame = (lines: string[]) => lines.slice(0, height).map(s => pad + padAnsi(s, w));
			const compact = w < 54 || height < 16;
			const title = w < 44 ? 'CCUsage' : 'CCUsage  /  用量分析中心';
			const dates = data && w >= 68 ? localDayKey(data.range.since) + ' — ' + localDayKey(data.range.until - 1) + '   ' : '';
			const header = accent(title) + muted(fitPlain(dates + '‹ ' + period + ' ›', w - plainWidth(title), 'right'));
			if (!data) return frame([header, rail, error ? theme.fg('warning', error) : muted('正在读取本地日志…'), 'Esc 关闭']);
			const index = dashboardPages.indexOf(page);
			const tabs = w >= 65 ? dashboardPages.map(p => p === page ? accent('[' + p + ']') : muted(' ' + p + ' ')).join('  ')
				: accent('‹ ' + page + ' ›') + muted('   ' + (index + 1) + '/8  ·  Tab 时间');
			const lines = mode === 'budget' ? [accent(title) + muted('  /  本月预算')] : [header, tabs];
			if (!compact) lines.push(rail);
			if (mode !== 'budget' && data.incomplete) lines.push(theme.fg('warning', '部分日志无法读取 · 统计不完整'));
			if (mode !== 'budget' && data.missingChildren) lines.push(theme.fg('warning', '子任务日志缺失 · 仅统计已记录用量'));
			if (mode === 'search' || mode === 'dates') {
				lines.push(accent(mode === 'dates' ? '自定义日期' : '搜索 · ' + (level?.name ?? page)));
				if (mode === 'dates') lines.push(...wrapPlain('YYYY-MM-DD YYYY-MM-DD  含起止两天', w));
				lines.push('› ' + input.slice(-Math.max(1, w - 4)) + accent('▏'));
				if (error) lines.push(theme.fg('warning', error));
				lines.push(muted('Enter 确定   Esc 取消'));
				return frame(lines);
			}
			if (mode === 'detail' || mode === 'budget' || mode === 'help') {
				lines.push(accent(mode === 'help' ? '快捷键' : detailTitle));
				const content = (mode === 'help' ? dashboardHelp : details)
					.flatMap(s => wrapPlain(s, w));
				const room = Math.max(1, height - lines.length - 2);
				maxScroll = Math.max(0, content.length - room);
				scroll = Math.min(scroll, maxScroll);
				lines.push(...content.slice(scroll, scroll + room), rail, muted((maxScroll ? '↑↓ 滚动   ' : '') + 'Esc 返回'));
				return frame(lines);
			}
			const t = data.totals;
			if (level) {
				const p = level.parent;
				const count = 'pair' in p ? p.pair.count + ' 捕获' : p.totals.requests + ' 请求';
				const cost = totalCost('pair' in p ? p.pair : p.totals);
				lines.push(accent('详情 · ' + level.name) + muted('  /  ' + p.label));
				lines.push(accent(cost) + '   ' + count + ('totals' in p ? '   命中 ' + styleCache(theme, p.totals) : ''));
			} else {
				const values = [totalCost(t), String(t.requests), hitRate(t), data.upstream.rate];
				if (!compact) {
					const span = Math.floor(w / 4);
					lines.push(muted(['API 等效费用', '请求次数', '缓存命中率', '上游一致率'].map(s => fitPlain(s, span)).join('')));
					lines.push(values.map((s, i) => padAnsi(i === 2 ? styleCache(theme, t) : s === '—' ? muted(s) : boldOf(theme, s), span)).join(''));
				} else lines.push(accent(values[0]) + '  ' + t.requests + ' 请求  ' + styleCache(theme, t));
				if (w < 68 && height >= 15) lines.push(muted(localDayKey(data.range.since) + ' — ' + localDayKey(data.range.until - 1)));
				if ((page === '总览' || page === '趋势') && height >= 16) {
					lines.push(muted(data.monthly ? '月费用  ' : '日费用  ') + dashboardTrend(data.trend, Math.max(1, w - 10), theme));
				}
			}
			for (const note of notes) {
				const wrapped = wrapPlain(note, w);
				if (lines.length + wrapped.length <= height - 6) lines.push(...wrapped);
			}
			if (!compact) lines.push(rail);
			const name = level ? '本层' : page === '总览' ? '项目排名' : page === '趋势' ? (data.monthly ? '月度趋势' : '每日趋势') : page;
			const pos = (visible.length ? selected + 1 : 0) + '/' + visible.length;
			lines.push(accent(name) + muted('  ' + pos + '  ' + dashboardSorts[sort] + (filter ? '  /' + filter : '')));
			const footer = (level ? [
				'← 返回  ↑↓ 选择  Enter 查看  D 汇总  / 搜索  S 排序  ? 帮助  Esc 返回',
				'← 返回  Enter 查看  / 搜索  ? 帮助', '← 返回  ? 帮助',
			] : [
				'←→ 页面  ↑↓ 选择  Tab 时间  Enter 查看  E 效率  B 预算  / 搜索  S 排序  R 刷新  ? 帮助  Esc 退出',
				'←→ 页面  Tab 时间  Enter 详情  / 搜索  S 排序  R 刷新  ? 帮助  Esc 退出',
				'←→ 页面  Tab 时间  Enter 详情  ? 帮助  Esc 退出',
				'? 帮助  Esc 退出',
			]).find(text => plainWidth(text) <= w) ?? 'Esc';
			capacity = Math.max(1, height - lines.length - 3);
			offset = Math.max(0, Math.min(Math.max(selected - capacity + 1, offset), selected, visible.length - capacity));
			if (visible.length) lines.push(...dashboardTable(visible.slice(offset, offset + capacity), page, w, theme, selected - offset, peak, level));
			else lines.push(muted(filter ? '无匹配记录 · Esc 清除搜索' : page === '上游' ? '暂无上游捕获记录' : '此范围暂无记录'));
			while (lines.length < height - 2) lines.push('');
			lines.push(rail, muted(footer));
			return frame(lines);
		}

		void load();
		return {
			render,
			dispose() { sequence++; },
			handleInput(raw: string) {
				const key = dashboardKey(raw);
				if (key === 'escape') {
					if (mode !== 'list') { mode = 'list'; error = ''; }
					else if (filter) { filter = ''; updateList(); }
					else if (level) back();
					else { sequence++; done(); return; }
				} else if (mode === 'search' || mode === 'dates') {
					error = '';
					if (key === 'enter') {
						if (mode === 'search') {
							filter = input.trim();
							mode = 'list';
							updateList();
						} else {
							const range = customRange(input, new Date());
							if (!range) error = '日期无效、倒序或晚于今天';
							else { custom = range; period = '自定义'; return load(); }
						}
					} else if (key === 'backspace') input = Array.from(input).slice(0, -1).join('');
					else {
						const text = raw.startsWith('\x1b[200~') ? raw.slice(6, -6) : raw.startsWith('\x1b') && key === raw ? '' : key === raw || key.length === 1 ? key : '';
						input = (input + terminalText(text)).slice(0, 128);
					}
				} else if (mode === 'detail' || mode === 'budget' || mode === 'help') {
					if (key === 'up') scroll = Math.max(0, scroll - 1);
					if (key === 'down') scroll = Math.min(maxScroll, scroll + 1);
				} else if (key.toLowerCase() === 'r') {
					invalidateLogs();
					return load();
				} else if (key === 'tab' || key === 'backtab' || key.toLowerCase() === 'c') {
					const i = dashboardPeriods.indexOf(period);
					const next = key.toLowerCase() === 'c' ? '自定义' : dashboardPeriods[(i + (key === 'backtab' ? -1 : 1) + dashboardPeriods.length) % dashboardPeriods.length];
					if (next === '自定义') { if (!data) return; mode = 'dates'; input = ''; }
					else { period = next; return load(); }
				} else if (!data) return;
				else if (key.toLowerCase() === 'b') return showBudget();
				else if (level && key === 'left') back();
				else if (level && key === 'right') openItem(data, false);
				else if (key === 'left' || key === 'right') {
					const i = dashboardPages.indexOf(page);
					changePage(dashboardPages[(i + (key === 'left' ? -1 : 1) + dashboardPages.length) % dashboardPages.length]);
				} else if (key === 'up' || key === 'pgup') selected = Math.max(0, selected - (key === 'up' ? 1 : capacity));
				else if (key === 'down' || key === 'pgdown') selected = Math.max(0, Math.min(visible.length - 1, selected + (key === 'down' ? 1 : capacity)));
				else if (key === 'enter' || key.toLowerCase() === 'd') openItem(data, key !== 'enter');
				else if (key.toLowerCase() === 'e') {
					const rows = level?.rows ?? data.rows;
					const stats = efficiency(rows, level ? sumRows(rows) : data.totals);
					detailTitle = '效率分析 · ' + (level?.parent.label ?? period);
					details = [...stats.notes, ...stats.groups.map(g => g.label + '  ' + g.totals.requests + ' 请求 · ' + totalCost(g.totals))];
					mode = 'detail';
					scroll = 0;
				} else if (key === '?') { mode = 'help'; scroll = 0; }
				else if (key === '/') { mode = 'search'; input = filter; }
				else if (key.toLowerCase() === 's') { sort = (sort + 1) % dashboardSorts.length; updateList(); }
				ui.requestRender();
			},
		};
	}, { overlay: true, fullscreen: true });
}

const exportOptions = [['csv', '电子表格 · 近 N 天或 YYYY-MM'], ['json', '结构化数据 · 近 N 天或 YYYY-MM']];

// Export only aggregate fields. Never serialize a UsageRow, Origin or captured response.
// Only a conventional namespace/model identifier may contain a slash. Local
// paths can be embedded in free-form aliases, not just at the start of a field.
const namespacedModel = /^@?[\p{L}\p{N}_][\p{L}\p{N}_.-]*\/[\p{L}\p{N}_][\p{L}\p{N}_.:+-]*$/u;
const sensitiveName = /bearer\s|\bsk-|gh[pousr]_|github_pat_|\bhf_|(?:token|secret|password|api[_-]?key|authorization|credential)\s*[:=]/i;

function exportName(value?: string): string | null {
	if (!value) return null;
	const name = value.normalize('NFKC');
	if (/[\\\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\p{Bidi_Control}\u200b\ufeff]|%2f|%5c/iu.test(name) ||
		(name.includes('/') && !namespacedModel.test(name)) || sensitiveName.test(name)) return '[redacted]';
	return value;
}

function exportCost(t: Totals | UpstreamPair) {
	return { costUsd: t.unknownCosts ? null : t.cost, knownCostUsd: t.cost, unknownCostCount: t.unknownCosts ?? 0 };
}

function exportMetrics(t: Totals) {
	return { requests: t.requests, inputTokens: t.unknownTokens ? null : t.input, outputTokens: t.unknownTokens ? null : t.output,
		cacheReadTokens: t.unknownCacheReads ? null : t.cacheRead, cacheWriteTokens: t.unknownTokens ? null : t.cacheWrite,
		unknownTokenCount: t.unknownTokens ?? 0, unknownCacheReadCount: t.unknownCacheReads ?? 0,
		knownInputTokens: t.input, knownOutputTokens: t.output, knownCacheReadTokens: t.cacheRead, knownCacheWriteTokens: t.cacheWrite,
		hitRate: cacheRatio(t), ...exportCost(t) };
}

function exportDocument(data: DashboardData) {
	const { range, rows, totals } = data;
	const meta = { startLocal: localDayKey(range.since), endLocal: localDayKey(range.until - 1),
		sinceMs: range.since, untilExclusiveMs: range.until, incomplete: incompleteLogs(data) };
	const records: Record<string, string | number | null>[] = [{ section: 'total', ...exportMetrics(totals) }];
	for (const day of data.trend) records.push({ section: 'daily', date: day.label, ...exportMetrics(day.totals) });
	const projects = new Map<string, { id: string; name: string | null; totals: Totals }>();
	const sessions = new Map<string, { project: string; totals: Totals }>();
	for (const row of rows) {
		const key = row.origin?.project ?? '';
		let project = projects.get(key);
		if (!project) {
			// A fallback session directory can encode the entire working path.
			const name = row.origin?.hasCwd ? exportName(path.win32.basename(key)) : null;
			project = { id: 'P' + (projects.size + 1), name, totals: emptyTotals() };
			projects.set(key, project);
		}
		addUsage(project.totals, row);
		const file = row.origin?.file ?? '';
		let session = sessions.get(file);
		if (!session) {
			session = { project: project.id, totals: emptyTotals() };
			sessions.set(file, session);
		}
		addUsage(session.totals, row);
	}
	for (const p of projects.values()) records.push({ section: 'project', project: p.id, name: p.name, ...exportMetrics(p.totals) });
	let index = 0;
	for (const s of sessions.values()) records.push({ section: 'session', project: s.project, session: 'S' + ++index, ...exportMetrics(s.totals) });
	for (const m of modelTotals(rows)) records.push({ section: 'model', model: exportName(m.model), ...exportMetrics(m.totals) });
	for (const [provider, t] of groupTotals(rows, r => r.provider || '未知')) {
		records.push({ section: 'provider', provider: exportName(provider), ...exportMetrics(t) });
	}
	const cache = new Map<string, UsageRow[]>();
	for (const row of rows) {
		const key = JSON.stringify([row.provider ?? '', row.model]);
		const group = cache.get(key);
		if (group) group.push(row);
		else cache.set(key, [row]);
	}
	for (const group of cache.values()) {
		const { read, write, saved } = cacheCosts(group);
		records.push({ section: 'cache', provider: exportName(group[0].provider), model: exportName(group[0].model), ...exportMetrics(sumRows(group)),
			cacheReadUsd: read ?? null, cacheWriteUsd: write ?? null, estimatedNetUsd: saved ?? null });
	}
	for (const p of data.upstream.pairs) records.push({ section: 'upstream', requested: exportName(p.requested), reported: exportName(p.reported),
		status: !p.reported ? 'missing' : !p.requested ? 'unknown' : p.requested === p.reported ? 'match' : 'mismatch', captures: p.count, ...exportCost(p) });
	return { meta, records };
}

function csvCell(value: unknown): string {
	if (value == null) return '';
	if (typeof value !== 'string') return String(value);
	// Quoting alone does not stop spreadsheet formula evaluation.
	const guard = /^\s*[=+\-@＝＋－＠]|^[\t\r\n]/u.test(value) ? "'" : '';
	return '"' + guard + value.replaceAll('"', '""') + '"';
}

function exportCsv({ meta, records }: ReturnType<typeof exportDocument>): string {
	const fields = new Set<string>();
	for (const record of records) for (const key of Object.keys(record)) fields.add(key);
	const columns = [...fields];
	const prefix = Object.values(meta).map(csvCell).join(',') + ',';
	const lines = [[...Object.keys(meta), ...columns].join(',')];
	for (const record of records) lines.push(prefix + columns.map(key => csvCell(record[key])).join(','));
	return '\ufeff' + lines.join('\r\n') + '\r\n';
}

async function exportUsage(ctx: ExtensionContext, store: ReturnType<typeof createUsageStore>, agentDir: string, args: string[]) {
	const [format, period = '30'] = args;
	const now = new Date();
	const days = /^[1-9]\d{0,2}$/.test(period) && Number(period) <= 365;
	const month = /^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(period) && period <= monthKey(now);
	if (args.length > 2 || (format !== 'csv' && format !== 'json') || (!days && !month)) {
		return ctx.ui.notify('用法：/ccusage export csv|json [1–365 或 YYYY-MM]，不能晚于本月', 'warning');
	}
	if (!ctx.hasUI || !ctx.ui.confirm) return ctx.ui.notify('导出需要交互确认，未写入文件', 'warning');
	const range = historyPeriod(days ? { mode: 'daily', days: Number(period) } : { mode: 'month', month: period }, now);
	const dates = localDayKey(range.since) + '_' + localDayKey(range.until - 1);
	const folder = path.resolve(agentDir, 'exports');
	const file = path.join(folder, 'ccusage-' + dates + '-' + now.getTime() + '.' + format);
	if (!await ctx.ui.confirm('导出 ' + format.toUpperCase() + ' · ' + dates.replace('_', ' 至 '), terminalText(file), { initialIndex: 1 })) return;
	try {
		const data = await rangeSnapshot(store, ctx, range);
		const doc = exportDocument(data);
		const content = format === 'csv' ? exportCsv(doc) : JSON.stringify(doc, null, 2) + '\n';
		await fs.promises.mkdir(folder, { recursive: true, mode: 0o700 });
		const handle = await fs.promises.open(file, 'wx', 0o600);
		try {
			try { await handle.writeFile(content); } finally { await handle.close(); }
		} catch (error) {
			await fs.promises.unlink(file);
			throw error;
		}
		ctx.ui.notify((doc.meta.incomplete ? '日志不完整，仅导出已记录用量：' : '已导出：') + terminalText(file), doc.meta.incomplete ? 'warning' : 'info');
	} catch (error) {
		const { code, syscall } = error as NodeJS.ErrnoException;
		const reason = code === 'EEXIST' && syscall === 'open' ? '文件已存在，未覆盖：' : '导出失败，请检查目录和写入权限：';
		ctx.ui.notify(reason + terminalText(file), 'warning');
	}
}

interface Budget {
	limit?: number;
	subscription?: number;
}

type Budgets = Map<string, Budget>;

function validProvider(name: string): boolean {
	return !!name && !/[\s\x00-\x1f\x7f-\x9f]/.test(name);
}

function parseBudgets(value: unknown) {
	const budgets: Budgets = new Map();
	if (!value || typeof value !== 'object' || Array.isArray(value)) return { budgets, invalid: value !== undefined };
	let invalid = false;
	for (const [provider, item] of Object.entries(value)) {
		if (!validProvider(provider) || !item || typeof item !== 'object' || Array.isArray(item)) {
			invalid = true;
			continue;
		}
		const budget = item as Budget;
		if (budget.limit !== undefined && !positive(budget.limit)) {
			delete budget.limit;
			invalid = true;
		}
		if (budget.subscription !== undefined && recordedPrice(budget.subscription) === undefined) {
			delete budget.subscription;
			invalid = true;
		}
		if (budget.limit === undefined && budget.subscription === undefined) invalid = true;
		else budgets.set(provider, budget);
	}
	return { budgets, invalid };
}

const budgetOptions = [['set', '服务商 月预算 月订阅支出（美元，- 表示未设置）'], ['remove', '服务商 · 移除该服务商配置']];

function updateBudgets(budgets: Budgets, args: string[]): Budgets | undefined {
	const [action, provider, cap, paid] = args;
	if (!validProvider(provider)) return;
	if (action.toLowerCase() === 'remove' && args.length === 2 && budgets.has(provider)) {
		const next = new Map(budgets);
		next.delete(provider);
		return next;
	}
	if (action.toLowerCase() !== 'set' || args.length !== 4 || cap === '-' && paid === '-') return;
	const amount = (raw: string) => raw === '-' ? undefined : /^\d+(?:\.\d+)?$/.test(raw) ? Number(raw) : NaN;
	const limit = amount(cap), subscription = amount(paid);
	if (limit !== undefined && !positive(limit) || subscription !== undefined && recordedPrice(subscription) === undefined) return;
	return new Map(budgets).set(provider, { limit, subscription });
}

function monthProgress(now: Date) {
	const start = startOfLocalDay(now);
	const elapsed = now.getDate() - 1 + (now.getTime() - start) / (startOfLocalDay(now, 1) - start);
	const length = new Date(monthStart(now, 1).getTime() - 1).getDate();
	return { length, elapsed };
}

async function budgetReport(store: ReturnType<typeof createUsageStore>, ctx: SessionContext, budgets: Budgets): Promise<Analysis> {
	const now = new Date();
	const month = monthKey(now);
	const { since, until } = historyPeriod({ mode: 'month' }, now);
	const branch = await store.branchData(ctx);
	const disk = await store.readData(ctx, since);
	const merged = mergeData(branch, disk, since, until);
	const { rows } = merged;
	const incomplete = incompleteLogs(merged);
	const providers = groupTotals(rows, r => r.provider || '');
	for (const name of budgets.keys()) if (!providers.has(name)) providers.set(name, emptyTotals());
	const notes: string[] = [];
	if (incomplete) notes.push('日志不完整 · 只列已记录用量，不计算进度、倍数和预测');
	const { length, elapsed } = monthProgress(now);
	for (const [name, total] of providers) {
		const plan = budgets.get(name);
		const known = !incomplete && !total.unknownCosts;
		const progress = known && plan?.limit ? (total.cost / plan.limit * 100).toFixed(1) + '%' : '—';
		const multiple = known && plan?.subscription ? (total.cost / plan.subscription).toFixed(2) + '×' : '—';
		const forecast = known && elapsed > 0 ? fmtCost(total.cost / elapsed * length) : '—';
		const cap = plan?.limit ? fmtCost(plan.limit) : '未设置';
		const paid = plan?.subscription === undefined ? '未设置' : fmtCost(plan.subscription);
		notes.push((terminalText(name) || '未归属服务商') + ' · API 等效 ' + totalCost(total) + ' · 月末预测 ' + forecast);
		notes.push('月预算 ' + cap + ' · 进度 ' + progress + ' · 订阅支出 ' + paid + ' · 等效价值 ' + multiple);
	}
	if (!providers.size) notes.push('本月暂无用量或配置');
	if (!budgets.size) notes.push('配置：/ccusage budget set 服务商 月预算 月订阅支出（美元，- 表示未设置）');
	notes.push('进度按 API 等效费用计算 · 订阅为手动配置 · 倍数不是节省或剩余额度');
	return { kind: 'analysis', subtitle: month + ' · 月度预算', summary: [{ label: month, totals: sumRows(rows) }], notes, sections: [] };
}

interface AlertRules {
	requests?: number;
	turn?: number;
	daily?: number;
	cache?: { percent: number; consecutive: number };
	upstream?: boolean;
	cooldown?: number;
}

function positive(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function validAlert(rule: string, value: unknown): boolean {
	switch (rule) {
		case 'requests': case 'cooldown': return positive(value) && Number.isSafeInteger(value);
		case 'turn': case 'daily': return positive(value);
		case 'upstream': return typeof value === 'boolean';
		case 'cache':
			return !!value && typeof value === 'object' && 'percent' in value && positive(value.percent) && value.percent <= 100 &&
				'consecutive' in value && positive(value.consecutive) && Number.isSafeInteger(value.consecutive) && value.consecutive >= 2;
		default: return true; // Preserve unrelated settings written by newer versions.
	}
}

function parseAlerts(value: unknown): { alerts: AlertRules; invalid: boolean } {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return { alerts: {}, invalid: value !== undefined };
	const alerts = value as AlertRules;
	let invalid = false;
	for (const [key, item] of Object.entries(alerts)) {
		if (!validAlert(key, item)) {
			delete alerts[key as keyof AlertRules];
			invalid = true;
		}
	}
	return { alerts, invalid };
}

const alertOptions = [
	['requests', '单轮请求数 N'], ['turn', '单轮费用 USD'], ['daily', '今日费用 USD'],
	['cache', '命中率下限百分数 连续次数'], ['upstream', '上游模型变化 on | off'],
	['cooldown', '同类提醒冷却秒数'], ['off', '关闭全部提醒'],
];

function nextAlerts(previous: AlertRules, args: string[]): AlertRules | undefined {
	const [rule, raw, consecutive] = args;
	if (rule === 'off' && args.length === 1) return {};
	if (args.length < 2 || args.length > 3 || !alertOptions.some(([key]) => key === rule) || rule === 'off') return;
	const next = { ...previous };
	if (raw === 'off' && args.length === 2 && rule !== 'cooldown') delete next[rule as keyof AlertRules];
	else if (rule === 'upstream') {
		if (args.length !== 2 || raw !== 'on') return;
		next.upstream = true;
	} else {
		if (!/^\d+(?:\.\d+)?$/.test(raw)) return;
		if (rule === 'cache') {
			if (!/^\d+$/.test(consecutive)) return;
			next.cache = { percent: Number(raw), consecutive: Number(consecutive) };
		} else {
			if (args.length !== 2) return;
			Object.assign(next, { [rule]: Number(raw) });
		}
	}
	return raw === 'off' || validAlert(rule, next[rule as keyof AlertRules]) ? next : undefined;
}

function alertStatus(r: AlertRules): string {
	return ['本地提醒 · /ccusage alerts <规则> <值>，单项或全部用 off 关闭',
		'requests 单轮请求 ' + (r.requests ?? '关闭') + ' · turn 单轮费用 ' + (r.turn ? fmtCost(r.turn) : '关闭'),
		'daily 今日费用 ' + (r.daily ? fmtCost(r.daily) : '关闭') + ' · upstream 上游变化 ' + (r.upstream ? '开启' : '关闭'),
		'cache 低命中 ' + (r.cache ? '连续 ' + r.cache.consecutive + ' 次低于 ' + r.cache.percent + '%' : '关闭') + ' · cooldown 冷却 ' + (r.cooldown ?? 300) + ' 秒',
		'示例：/ccusage alerts cache 60 3 · /ccusage alerts upstream on'].join('\n');
}

function createAlertMonitor() {
	const events = new Map<string, Set<string>>();
	const last = new Map<string, number>();
	return (rules: AlertRules, branch: BranchSnapshot, today: Totals | undefined, now: Date) => {
		const messages: string[] = [];
		const session = branch.origin?.file || branch.origin?.session || '';
		function emit(rule: string, event: string, text: string) {
			let recent = events.get(rule);
			if (!recent) events.set(rule, recent = new Set());
			if (recent.has(event)) return;
			recent.add(event);
			if (recent.size > 4096) recent.delete(recent.values().next().value!);
			const previous = last.get(rule);
			if (previous !== undefined && +now - previous < (rules.cooldown ?? 300) * 1000) return;
			last.set(rule, +now);
			messages.push(text);
		}
		const turn = session + '\0' + (branch.currentTurnId || branch.turns);
		if (rules.requests && branch.turn.requests >= rules.requests) emit('requests', turn, '本轮 ' + branch.turn.requests + ' 请求');
		if (rules.turn && reachedCost(branch.turn, rules.turn)) emit('turn', turn, '本轮费用 ' + totalCost(branch.turn));
		if (rules.daily && today && reachedCost(today, rules.daily)) emit('daily', localDayKey(+now), '今日费用 ' + totalCost(today));
		if (rules.cache || rules.upstream) {
			let current: UsageRow | undefined;
			for (let i = branch.rows.length - 1; i >= 0; i--) {
				const r = branch.rows[i];
				if (!r.child && !r.auxiliary) { current = r; break; }
			}
			if (!current) return messages;
			if (rules.cache) {
				let count = 0, start = '';
				for (let i = branch.rows.length - 1; i >= 0; i--) {
					const r = branch.rows[i];
					if (r.child || r.auxiliary) continue;
					if (r.provider !== current.provider || r.model !== current.model) break;
					const input = totalInput(r.usage);
					if (r.usage.cacheReadMissing || !input || r.usage.cacheRead * 100 >= rules.cache.percent * input) break;
					count++;
					start = responseKey(r) || r.entryId || '';
				}
				if (start && count >= rules.cache.consecutive) emit('cache', session + '\0' + start, '连续 ' + count + ' 次缓存命中率低于 ' + rules.cache.percent + '%');
			}
			if (rules.upstream && current.responseId) {
				const seen = new Map<UsageRow, ObsRow>();
				for (const o of linkCaptures(branch.rows, branch.obs)) if (o.record) seen.set(o.record, o);
				const capture = seen.get(current);
				if (capture?.requested && capture.reported) {
					for (let i = branch.rows.length - 1; i >= 0; i--) {
						const r = branch.rows[i];
						if (r === current || r.auxiliary || r.child || !r.responseId || r.provider !== current.provider) continue;
						const prev = seen.get(r);
						if (!prev?.reported || prev.requested !== capture.requested) continue;
						if (prev.reported !== capture.reported) emit('upstream', session + '\0' + (responseKey(current) ?? current.responseId), '上游变化 ' + prev.reported + ' → ' + capture.reported);
						break;
					}
				}
			}
		}
		return messages;
	};
}

const configOptions = [
	['widget', '卡片位置或模式'], ['alerts', '本地提醒'], ['budget', '服务商预算'],
	['restore', '恢复备份'], ['repair', '修复损坏的设置'], ['reset', '恢复全部默认值'],
];

function readSettingsText(file: string): string | undefined {
	try { return fs.readFileSync(file, 'utf8'); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
		throw error;
	}
}

function parseSettings(text?: string) {
	let raw: Record<string, unknown> = {};
	let invalid = false;
	if (text !== undefined) {
		try {
			const value: unknown = JSON.parse(text);
			if (value && typeof value === 'object' && !Array.isArray(value)) raw = value as Record<string, unknown>;
			else invalid = true;
		} catch { invalid = true; }
	}
	let placement: Placement = 'aboveEditor';
	let mode: WidgetMode = 'standard';
	if (raw.placement === 'aboveEditor' || raw.placement === 'belowEditor' || raw.placement === 'off') placement = raw.placement;
	else if (raw.placement !== undefined) invalid = true;
	if (raw.mode === 'compact' || raw.mode === 'standard' || raw.mode === 'detailed') mode = raw.mode;
	else if (raw.mode !== undefined) invalid = true;
	const { alerts, invalid: badAlerts } = parseAlerts(raw.alerts);
	const { budgets, invalid: badBudgets } = parseBudgets(raw.budgets);
	return { invalid: invalid || badAlerts || badBudgets, raw, placement, mode, alerts, budgets };
}

function stageSettings(file: string, text: string): string {
	const temp = file + '.' + crypto.randomUUID() + '.tmp';
	const fd = fs.openSync(temp, 'wx', 0o600);
	try {
		try { fs.writeFileSync(fd, text); } finally { fs.closeSync(fd); }
		return temp;
	} catch (error) {
		fs.unlinkSync(temp);
		throw error;
	}
}

function configSummary(placement: Placement, mode: WidgetMode, alerts: AlertRules, budgets: Budgets) {
	const where = placement === 'off' ? '隐藏' : placement === 'aboveEditor' ? '输入框上方' : '输入框下方';
	const lines = ['用量偏好 · /ccusage config', '卡片：' + where + ' · ' + mode, alertStatus(alerts), '月度预算与订阅（美元）'];
	if (!budgets.size) lines.push('未配置服务商');
	for (const [name, item] of budgets) lines.push(terminalText(name) + ' · 预算 ' + (item.limit ?? '—') + ' · 订阅 ' + (item.subscription ?? '—'));
	lines.push('修改：config widget <选项> · config alerts <规则> · config budget set <服务商> <预算> <订阅>',
		'恢复：config restore 还原备份 · config repair 修复损坏项 · config reset 重置全部');
	return lines.join('\n');
}


export default function ccusageMeter(pi: ExtensionAPI) {
	const profile = process.env.OMP_PROFILE;
	const agentDir = profile && path.basename(profile) === profile && profile !== '..' && profile !== '.'
		? path.join(os.homedir(), '.omp', 'profiles', profile, 'agent')
		: process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), '.omp', 'agent');
	const preferences = path.join(agentDir, 'ccusage.json');
	const backup = preferences + '.bak';
	let saved;
	try { saved = parseSettings(readSettingsText(preferences)); }
	catch { saved = { ...parseSettings(), invalid: true }; }
	let { placement, mode: widgetMode, alerts, budgets, invalid: preferenceWarning } = saved;

	function persist(ctx: ExtensionContext, next: Record<string, unknown>, prior: string | undefined, damaged: boolean) {
		const text = JSON.stringify(next) + '\n';
		const pending = stageSettings(preferences, text);
		let previous: string | undefined;
		try {
			if (damaged && prior !== undefined) {
				fs.writeFileSync(preferences + '.damaged-' + crypto.randomUUID(), prior, { flag: 'wx', mode: 0o600 });
			} else if (prior !== undefined) {
				// During restore, .bak is the only copy of the requested settings.
				// Stage the old preferences alongside it until the live rename succeeds.
				previous = stageSettings(backup, prior);
			}
			fs.renameSync(pending, preferences);
		} catch (error) {
			fs.unlinkSync(pending);
			if (previous) fs.unlinkSync(previous);
			throw error;
		}
		if (!previous) return;
		try { fs.renameSync(previous, backup); }
		catch (error) {
			try { fs.renameSync(previous, preferences); }
			catch {
				// The new file is live. Never delete the only copy of its predecessor.
				ctx.ui.notify('新设置已生效，但备份更新和回滚均失败。原设置保留在：' + terminalText(previous), 'warning');
				return;
			}
			throw error;
		}
	}

	type Settings = ReturnType<typeof parseSettings>;
	type Changes = Partial<Pick<Settings, 'placement' | 'mode' | 'alerts' | 'budgets'>>;

	// Keep confirmation and rendering outside this short, synchronous critical section.
	function withSettingsLock(ctx: ExtensionContext, write: () => string | void): boolean {
		const lock = preferences + '.lock';
		let failure: string | void;
		try {
			fs.mkdirSync(agentDir, { recursive: true });
			fs.mkdirSync(lock, { mode: 0o700 });
		} catch (error) {
			ctx.ui.notify((error as NodeJS.ErrnoException).code === 'EEXIST'
				? '配置正在写入或存在残留锁，原设置未改变，请重试：' + terminalText(lock)
				: '无法锁定配置，原设置未改变', 'warning');
			return false;
		}
		try { failure = write(); }
		catch { failure = '保存失败，原设置未改变'; }
		finally {
			try { fs.rmdirSync(lock); }
			catch { ctx.ui.notify('配置锁未能释放：' + terminalText(lock), 'warning'); }
		}
		if (failure) ctx.ui.notify(failure, 'warning');
		return !failure;
	}

	async function applyPreferences(ctx: ExtensionContext, next: Settings, refreshWidget = false) {
		const changed = placement !== next.placement || widgetMode !== next.mode;
		({ placement, mode: widgetMode, alerts, budgets } = next);
		preferenceWarning = false;
		if (changed || refreshWidget) await updatePlacement(ctx);
	}

	async function readPreferences(ctx: ExtensionContext) {
		let current;
		try { current = parseSettings(readSettingsText(preferences)); }
		catch { return ctx.ui.notify('无法读取配置，保留当前设置', 'warning'); }
		if (current.invalid) return ctx.ui.notify('配置损坏，保留当前设置，可用 /ccusage config repair', 'warning');
		await applyPreferences(ctx, current);
	}

	async function savePreferences(ctx: ExtensionContext, change: (current: Settings) => Changes | string) {
		let next: Settings | undefined;
		let refreshWidget = false;
		const saved = withSettingsLock(ctx, () => {
			const text = readSettingsText(preferences);
			const current = parseSettings(text);
			if (current.invalid) return '配置损坏，原设置未改变，可用 /ccusage config repair';
			const patch = change(current);
			if (typeof patch === 'string') return patch;
			const raw: Record<string, unknown> = { ...current.raw, ...patch };
			if (patch.budgets) raw.budgets = Object.fromEntries(patch.budgets);
			persist(ctx, raw, text, false);
			next = { ...current, ...patch, raw };
			refreshWidget = 'placement' in patch || 'mode' in patch;
		});
		if (!saved || !next) return false;
		await applyPreferences(ctx, next, refreshWidget);
		return true;
	}

	async function updatePlacement(ctx: ExtensionContext) {
		if (placement === 'off') {
			generation++;
			if (ctx.hasUI) ctx.ui.setWidget(WIDGET_KEY, undefined);
		} else await updateUsage(ctx, true);
	}

	async function recoverPreferences(ctx: ExtensionContext, action: 'restore' | 'reset' | 'repair') {
		if (!ctx.hasUI || !ctx.ui.confirm) return ctx.ui.notify('恢复设置需要交互确认，原设置未改变', 'warning');
		let prior: string | undefined, source: string | undefined;
		try {
			prior = readSettingsText(preferences);
			if (action === 'restore') source = readSettingsText(backup);
		} catch { return ctx.ui.notify('无法读取设置文件，原设置未改变', 'warning'); }
		const current = parseSettings(prior);
		if (action === 'repair' && !current.invalid) return ctx.ui.notify('当前配置无需修复');
		const next = action === 'repair' ? current : parseSettings(source);
		if (action === 'restore' && (source === undefined || next.invalid)) return ctx.ui.notify('没有可用的配置备份，原设置未改变', 'warning');
		const title = action === 'restore' ? '还原上一份有效配置' : action === 'repair' ? '保留可用项，损坏项恢复默认值' : '恢复默认卡片并清空全部提醒与预算';
		const message = terminalText(preferences) + (current.invalid ? '\n原损坏文件将另存到同目录。' : '');
		if (!await ctx.ui.confirm(title, message, { initialIndex: 1 })) return;
		if (!withSettingsLock(ctx, () => {
			if (readSettingsText(preferences) !== prior || action === 'restore' && readSettingsText(backup) !== source) {
				return '确认期间文件发生变化，未覆盖，请重试';
			}
			persist(ctx, { ...next.raw, placement: next.placement, mode: next.mode, alerts: next.alerts, budgets: Object.fromEntries(next.budgets) }, prior, current.invalid);
		})) return;
		await applyPreferences(ctx, next, true);
		ctx.ui.notify('用量偏好已更新');
	}
	let generation = 0;
	const store = createUsageStore(agentDir);

	function invalidateLogs() {
		generation++;
		store.invalidateLogs();
	}

	const monitor = createAlertMonitor();
	async function updateUsage(ctx: ExtensionContext, force = false, checkAlerts = false): Promise<void> {
		const ticket = ++generation;
		const show = placement !== 'off';
		const rules = alerts;
		const notify = checkAlerts && (rules.requests || rules.turn || rules.daily || rules.cache || rules.upstream);
		if (!ctx.hasUI || !(show || notify)) return;
		const now = new Date();
		const disk = show || (notify && rules.daily) ? await store.readToday(ctx, now, force) : undefined;
		if (generation !== ticket) return;
		const { branch, snap } = await store.liveUsage(ctx, disk, now);
		if (generation !== ticket) return;
		if (notify && rules === alerts) {
			const notices = monitor(rules, branch, snap?.today, now);
			if (notices.length) ctx.ui.notify('用量提醒 · ' + terminalText(notices.join(' · ')), 'warning');
		}
		if (placement === 'off' || !snap) return;
		ctx.ui.setWidget(WIDGET_KEY, (_ui, theme) => ({
			render: (width: number) => buildWidgetCard(snap, widgetMode, width, theme),
		}), { placement });
	}

	pi.registerMessageRenderer('ccusage-report', (msg, _opts, theme) => ({
		render(width: number) {
			const d: unknown = msg.details;
			if (isReportModel(d)) {
				return renderCard(d, width, theme);
			}
			return String(msg.content ?? '').split('\n').flatMap(line => wrapPlain(line, width));
		},
	}));

	function displayReport(content: string, details?: ReportModel) {
		return pi.sendMessage({
			customType: 'ccusage-report', content, details, display: true, excludeFromContext: true,
		}, { triggerTurn: false });
	}

	pi.registerCommand('ccusage', {
		description: '用量总览、报表和卡片设置 · /ccusage help',
		getArgumentCompletions(prefix) {
			const input = prefix.trimStart().toLowerCase().replace(/\s+/g, ' ');
			const [name, arg, extra] = input.split(' ');
			const sub = aliases.get(name) ?? name;
			if (sub === 'upstream' && arg !== undefined) {
				const tokens = input.split(' ');
				const last = tokens.pop()!;
				if (/^\d/.test(last) || tokens.some(s => /^\d/.test(s))) return null;
				const choices = selectors.get(sub)!.filter(([word]) => {
					const group = word === 'today' || word === 'session' ? ['today', 'session'] : ['mismatch', 'missing'];
					return word.startsWith(last) && !tokens.some(t => group.includes(t));
				});
				if (!last) for (const n of [5, 15, 30, 50, 200]) choices.push([String(n), '最近 ' + n + ' 条']);
				return choices.length ? choices.map(([word, description]) => ({ value: tokens.join(' ') + ' ' + word, label: word, description })) : null;
			}
			// Enter accepts the highlighted suggestion. A valid alias or number must submit as typed.
			if (extra !== undefined || (arg === undefined && (aliases.has(name) || commands.some(([cmd]) => cmd === name)))) return null;
			let options: readonly (readonly string[])[];
			if (arg === undefined) options = commands;
			else if (sub === 'widget') options = widgetOptions;
			else if (sub === 'config') options = configOptions;
			else if (sub === 'export') options = exportOptions;
			else if (sub === 'budget') options = budgetOptions;
			else if (sub === 'alerts') options = alertOptions;
			else if (sub === 'month' || sub === 'monthly') {
				if (arg) return null;
				const now = new Date();
				options = sub === 'month' ? [0, -1, -2].map(i => [monthKey(monthStart(now, i)), '自然月'])
					: [3, 6, 12, 24, 36].map(n => [String(n), '近 ' + n + ' 个月']);
			}
			else if (dayCommands.has(sub)) {
				const suggestions = [...(selectors.get(sub) ?? [])];
				if (!arg) for (const n of [7, 14, 30, 90, 365]) suggestions.push([String(n), '最近 ' + n + ' 天']);
				options = suggestions;
			} else return null;
			const items = options.filter(([word]) => word.startsWith(arg ?? name)).map(([word, description]) => ({
				value: arg === undefined ? word : name + ' ' + word, label: word, description,
			}));
			return items.length ? items : null;
		},
		async handler(args, ctx) {
			const tokens = args.trim().split(/\s+/);
			const first = tokens[0].toLowerCase();
			const name = aliases.get(first) ?? first;
			let sub: typeof commands[number][0] | '' = commands.find(([command]) => command === name)?.[0] ?? '';
			if (name && !sub) {
				ctx.ui.notify('未知用量命令，请查看 /ccusage help', 'warning');
				return;
			}
			if ((sub === 'config' && tokens.length === 1) || sub === 'dashboard' || sub === 'help') await readPreferences(ctx);
			if (sub === 'config') {
				if (tokens.length === 1) return displayReport(configSummary(placement, widgetMode, alerts, budgets));
				const action = tokens[1].toLowerCase();
				if (tokens.length === 2 && (action === 'restore' || action === 'reset' || action === 'repair')) return recoverPreferences(ctx, action);
				if (action !== 'widget' && action !== 'budget' && action !== 'alerts') return ctx.ui.notify('用法：/ccusage config [widget|alerts|budget|restore|repair|reset]', 'warning');
				sub = action;
				tokens.shift();
			}
			if ((sub === 'alerts' || sub === 'budget') && tokens.length === 1) await readPreferences(ctx);
			const parts = tokens.map(word => word.toLowerCase());
			if (sub === 'month' && parts[1] && (!/^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(parts[1]) || parts[1] > monthKey(new Date()))) {
				ctx.ui.notify('用法：/ccusage month [YYYY-MM]，不能晚于本月', 'warning');
				return;
			}
			if (sub === 'export') return exportUsage(ctx, store, agentDir, parts.slice(1));
			if (sub === 'alerts') {
				if (parts.length === 1) return displayReport(alertStatus(alerts));
				if (!await savePreferences(ctx, current => {
					const alerts = nextAlerts(current.alerts, parts.slice(1));
					return alerts ? { alerts } : '用法：/ccusage alerts requests N | turn USD | daily USD | cache 百分数 连续次数 | upstream on | cooldown 秒 | off';
				})) return;
				ctx.ui.notify('用量提醒设置已保存');
				return;
			}
			if (sub === 'budget') {
				if (parts.length === 1) {
					const report = await budgetReport(store, ctx, budgets);
					return displayReport(renderPlainFallback(report), report);
				}
				// Preserve provider case, just like the log grouping key.
				if (!await savePreferences(ctx, current => {
					const budgets = updateBudgets(current.budgets, tokens.slice(1));
					return budgets ? { budgets } : '用法：/ccusage budget set 服务商 月预算 月订阅支出（- 表示未设置） | remove 已配置的服务商';
				})) return;
				ctx.ui.notify('月度预算设置已保存');
				return;
			}
			const numeric = dayCommands.has(sub) || sub === 'monthly';
			const upstreamArgs = sub === 'upstream' ? parts.splice(1) : [];
			if (upstreamArgs.length) {
				const groups = new Set<string>();
				for (const arg of upstreamArgs) {
					const group = arg === 'today' || arg === 'session' ? 'scope' : arg === 'missing' || arg === 'mismatch' ? 'filter'
						: /^[1-9]\d*$/.test(arg) && Number.isSafeInteger(Number(arg)) ? 'limit' : undefined;
					if (!group || groups.has(group)) {
						ctx.ui.notify('用法：/ccusage upstream [today|session] [mismatch|missing] [N]', 'warning');
						return;
					}
					groups.add(group);
				}
			}
			const selected = selectors.get(sub)?.some(([name]) => name === parts[1]);
			if (parts.length > (numeric || sub === 'month' || sub === 'widget' ? 2 : 1) ||
				(numeric && !selected && parts.length === 2 && (!/^[1-9]\d*$/.test(parts[1]) || !Number.isSafeInteger(Number(parts[1]))))) {
				ctx.ui.notify(numeric ? '用法：/ccusage ' + sub + ' [正整数]' : '参数过多，请查看 /ccusage help', 'warning');
				return;
			}
			if (sub === 'efficiency') {
				const report = efficiencyReport(ctx, await store.branchData(ctx, true));
				await displayReport(renderPlainFallback(report), report);
				return;
			}
			if (sub === 'dashboard' && ctx.hasUI && typeof ctx.ui.custom === 'function') {
				return openDashboard(ctx, store, invalidateLogs, budgets);
			}
			if (sub === 'refresh') {
				invalidateLogs();
				const ticket = generation;
				const data = await store.readToday(ctx, new Date(), true);
				if (generation !== ticket) return;
				await updateUsage(ctx);
				if (incompleteLogs(data)) ctx.ui.notify('部分会话日志无法读取，统计可能不完整', 'warning');
				else ctx.ui.notify('用量缓存已刷新');
				return;
			}
			if (sub === 'help') {
				const content = [
					'/ccusage  用量总览 · 近 30 天',
					...commands.map(([name, description]) => '  ' + name + (dayCommands.has(name) || name === 'upstream' || name === 'monthly' ? ' [N]' : name === 'month' ? ' [YYYY-MM]' : '') + '  ' + description),
					'  up [today|session] [mismatch|missing] [N] · 不一致 / 未返回',
					'  config [widget|alerts|budget|restore|repair|reset] · 统一偏好管理',
					'  export csv|json [1–365 或 YYYY-MM] · 默认近 30 天',
					'  budget set 服务商 月预算 月订阅支出 | remove 服务商（美元，- 表示未设置）',
					'  alerts requests N | turn USD | daily USD | cache 百分数 连续次数 | upstream on | cooldown 秒 | off',
					'/ccusage widget <选项>  当前：' + widgetMode + ' · ' + placement,
					...widgetOptions.map(([name, description]) => '  ' + name + '  ' + description),
					'别名：ui = dashboard · 今日 = today · day = daily · up = upstream · ? = help',
				].join('\n');
				await displayReport(content);
				return;
			}
			if (sub === 'widget') {
				const p = parts[1];
				if (!await savePreferences(ctx, () => {
					if (p === 'above' || p === 'aboveeditor') return { placement: 'aboveEditor' };
					if (p === 'below' || p === 'beloweditor') return { placement: 'belowEditor' };
					if (p === 'off') return { placement: 'off' };
					if (p === 'compact' || p === 'standard' || p === 'detailed') return { mode: p };
					return '用法：/ccusage widget above | below | off | compact | standard | detailed';
				})) return;
				const where = placement === 'off' ? '已隐藏，使用 widget above 或 below 显示' : placement === 'aboveEditor' ? '输入框上方' : '输入框下方';
				ctx.ui.notify('用量卡片：' + widgetMode + ' · ' + where);
				return;
			}
			const request = reportQuery(sub === 'dashboard' ? 'overview' : sub || 'overview', parts[1], upstreamArgs);
			const { report, incomplete } = await queryReport(store, ctx, request, new Date());
			if (incomplete && ctx.hasUI) ctx.ui.notify('部分会话日志无法读取，统计可能不完整', 'warning');
			await displayReport(renderPlainFallback(report), report);
		},
	});

	const refresh = async (ctx: ExtensionContext, force = false, checkAlerts = false) => {
		try { await updateUsage(ctx, force, checkAlerts); } catch { /* usage tracking must never break a session event */ }
	};
	const resetBranch = (_e: unknown, ctx: ExtensionContext) => {
		store.resetBranch();
		return refresh(ctx, true);
	};
	pi.on('session_start', (event, ctx) => {
		if (preferenceWarning && ctx.hasUI) {
			ctx.ui.notify('无法读取 ccusage.json 中的部分设置，可用 /ccusage config repair 修复', 'warning');
			preferenceWarning = false;
		}
		return resetBranch(event, ctx);
	});
	pi.on('session_switch', resetBranch);
	const rebuild = (_e: unknown, ctx: ExtensionContext) => {
		invalidateLogs();
		return refresh(ctx, true);
	};
	pi.on('session_clear', rebuild);
	pi.on('session_branch', rebuild);
	pi.on('session_tree', rebuild);
	pi.on('session_compact', rebuild);
	pi.on('session_shutdown', invalidateLogs);
	pi.on('turn_end', (_event, ctx) => refresh(ctx, false, true));
	pi.on('message_end', (e, ctx) => {
		if (e.message.role === 'assistant' || e.message.role === 'user' || e.message.role === 'toolResult' && e.message.toolName === 'task') return refresh(ctx);
	});
}
