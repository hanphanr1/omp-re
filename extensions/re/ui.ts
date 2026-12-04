/**
 * RE surface: an always-visible binary-facts status band plus transient,
 * dismissable overlays opened by slash commands. `binaryFacts()` is this
 * package's single source of truth for reverser-relevant state (format,
 * arch, entry, protections, counts); `refreshStatusBand` mounts it via
 * `ctx.ui.setWidget` above the editor. omp exposes no sidebar/rail
 * primitive for extensions, so the band is the only status surface.
 */
import { basename } from "node:path";
import type {
	CustomEntry,
	ExtensionAPI,
	ExtensionContext,
	ExtensionRender,
	ExtensionRows,
	ExtensionTheme,
	ExtensionUiFactory,
	ExtensionUiHost,
	KeybindingsManager,
} from "@oh-my-pi/pi-coding-agent";
import { batch, type KeyEvent, type PasteEvent, signal, UiNode } from "@oh-my-pi/pi-tui";
import { replaceTabs, spaces, truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { DISASM_ONLY_PREFIX, decompileAt } from "./decompile.ts";
import { addrOf, eaFromOffset, type R2Session } from "./r2.ts";
import { getState } from "./state.ts";

async function functionCount(ctx: ExtensionContext): Promise<number> {
	const state = getState(ctx);
	if (!state.r2 || state.r2.isClosed) return 0;
	try {
		const fns = await state.r2.cmdj<unknown[]>("aflj");
		return fns?.length ?? 0;
	} catch {
		return 0;
	}
}

/** Static facts an `ij`/`iej` pair always answers for a given r2 process — genuinely invariant for the lifetime of one R2Session, unlike function count (which `set_prototype`'s `af` can grow mid-session). */
interface BinInfo {
	core: { size: number; format: string };
	bin: {
		arch: string;
		bits: number;
		os: string;
		bintype: string;
		class: string;
		endian: string;
		stripped: boolean;
		static: boolean;
		pic: boolean;
		nx: boolean;
		canary: boolean;
		lang: string;
		baddr: number;
		subsys: string;
	};
}

const binInfoCache = new WeakMap<R2Session, { info: BinInfo | null; entry: number | null }>();

async function loadBinInfo(r2: R2Session): Promise<{ info: BinInfo | null; entry: number | null }> {
	const cached = binInfoCache.get(r2);
	if (cached) return cached;
	let info: BinInfo | null = null;
	try {
		info = await r2.cmdj<BinInfo>("ij");
	} catch {
		info = null;
	}
	let entry: number | null = null;
	try {
		const iej = await r2.cmdj<Array<{ vaddr: number }>>("iej");
		entry = iej?.[0]?.vaddr ?? null;
	} catch {
		entry = null;
	}
	const result = { info, entry };
	binInfoCache.set(r2, result);
	return result;
}

/** Reverser-relevant facts about the currently open binary, plus live counts. Single source of truth for the status-band presenter — never derive display strings anywhere else. */
export interface BinaryFacts {
	name: string;
	path: string | null;
	size: number | null;
	format: string | null;
	arch: string | null;
	os: string | null;
	entry: string | null;
	prot: string[];
	fnCount: number;
	findings: number;
	evidence: number;
}

export async function binaryFacts(ctx: ExtensionContext): Promise<BinaryFacts> {
	const state = getState(ctx);
	const facts: BinaryFacts = {
		name: state.binaryPath ? basename(state.binaryPath) : "no binary",
		path: state.binaryPath,
		size: null,
		format: null,
		arch: null,
		os: null,
		entry: null,
		prot: [],
		fnCount: await functionCount(ctx),
		findings: state.findingCount,
		evidence: state.evidenceCount,
	};

	if (!state.r2 || state.r2.isClosed) return facts;

	const { info, entry } = await loadBinInfo(state.r2);
	if (info?.bin) {
		const bin = info.bin;
		facts.format = bin.class ?? null;
		facts.arch = bin.arch ? `${bin.arch}/${bin.bits}` : null;
		facts.os = bin.os ?? null;
		const prot: string[] = [];
		if (bin.stripped) prot.push("stripped");
		if (bin.static) prot.push("static");
		if (bin.pic) prot.push("pic");
		if (bin.nx) prot.push("nx");
		if (bin.canary) prot.push("canary");
		facts.prot = prot;
	}
	facts.size = info?.core?.size ?? null;
	facts.entry = entry != null ? `0x${entry.toString(16)}` : null;
	return facts;
}

function formatSize(bytes: number): string {
	if (bytes < 1024) return `${bytes}B`;
	const units = ["K", "M", "G", "T"];
	let value = bytes;
	let unitIndex = -1;
	while (value >= 1024 && unitIndex < units.length - 1) {
		value /= 1024;
		unitIndex++;
	}
	return `${value.toFixed(1).replace(/\.0$/, "")}${units[unitIndex]}`;
}

function renderBand(f: BinaryFacts, theme: ExtensionTheme, width: number): string[] {
	const info = [f.format, f.arch, f.os].filter(Boolean).join(" ");
	const groups = [f.name, info, f.entry ? `entry ${f.entry}` : null, f.size != null ? formatSize(f.size) : null].filter(Boolean);
	const line1 = theme.fg("accent", groups.join("  "));
	const metrics = [`${f.fnCount} fn`, `${f.findings} findings`, `${f.evidence} evidence`].join(" \u00b7 ");
	const line2 = theme.fg("muted", metrics);
	return [truncate(line1, width), truncate(line2, width)];
}

/** The widget factory closes over one already-computed BinaryFacts snapshot; render() never re-fetches, so it stays a pure, synchronous presenter as the rows contract requires. */
function makeHud(facts: BinaryFacts): ExtensionUiFactory {
	return (_ui: ExtensionUiHost, theme: ExtensionTheme): ExtensionRows => ({
		render(width: number): string[] {
			return renderBand(facts, theme, width);
		},
	});
}

/**
 * Exported so index.ts can force an immediate refresh right after openBinary() — session_start handlers across
 * extensions are not guaranteed to run in a particular order, so waiting for this module's own session_start hook
 * could render "no binary" if it fires before the binary finishes opening.
 */
export async function refreshStatusBand(ctx: ExtensionContext): Promise<void> {
	try {
		const facts = await binaryFacts(ctx);
		ctx.ui.setWidget("re.hud", makeHud(facts), { placement: "aboveEditor" });
	} catch {
		// best-effort: a stale ctx or dead r2 process must never crash the primary flow
	}
}

const MAX_VISIBLE_ROWS = 12;
const DEFAULT_HINT = "enter select \u00b7 esc close";
const PRIMARY_COLUMN_WIDTH = 32;
const PRIMARY_COLUMN_GAP = 2;
const MIN_DESCRIPTION_WIDTH = 10;

interface SelectItem {
	value: string;
	label: string;
	description?: string;
}

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function sanitizeSingleLine(text: string): string {
	return replaceTabs(text)
		.replace(/[\r\n]+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
}

/** Strip C0/DEL/C1 control characters while preserving all printable ASCII and Unicode text. */
function sanitizeFilterText(text: string): string {
	return text.replace(/[\x00-\x1f\x7f-\x9f]/g, "");
}

function printableFilterText(key: KeyEvent): string | undefined {
	if (!key.text) return undefined;
	const cleaned = sanitizeFilterText(key.text);
	return cleaned.length > 0 ? cleaned : undefined;
}

/** Remove the final extended grapheme cluster (handles surrogate pairs, ZWJ emoji, combining marks). */
function dropLastGrapheme(text: string): string {
	let lastIndex = 0;
	for (const seg of graphemeSegmenter.segment(text)) {
		lastIndex = seg.index;
	}
	return text.slice(0, lastIndex);
}

interface PickerOptions {
	title: string;
	items: SelectItem[];
	/** Invoked on Enter. Return "close" to dismiss the panel, "keep" to leave it open. */
	onChoose?: (item: SelectItem) => "close" | "keep" | Promise<"close" | "keep">;
	/** Extra key handling, tried before the picker's own bindings. Return true if consumed. */
	onKey?: (key: KeyEvent, selected: SelectItem | null) => boolean;
	/** Right-hand hint text, e.g. "enter open \u00b7 x xrefs \u00b7 esc back". */
	hint?: string;
	done: (result: undefined) => void;
}

function renderPickerItem(item: SelectItem, isSelected: boolean, width: number, theme: ExtensionTheme): string {
	const cursor = theme.symbols.symbol("nav.cursor") || ">";
	const prefix = isSelected ? `${cursor} ` : spaces(visibleWidth(cursor) + 1);
	const prefixWidth = visibleWidth(prefix);
	const label = sanitizeSingleLine(item.label || item.value);
	const desc = item.description ? sanitizeSingleLine(item.description) : undefined;

	if (desc && width > 40) {
		const colWidth = Math.max(1, Math.min(PRIMARY_COLUMN_WIDTH, width - prefixWidth - 4));
		const maxPrimary = Math.max(1, colWidth - PRIMARY_COLUMN_GAP);
		const primary = truncate(label, maxPrimary, "");
		const gap = spaces(Math.max(1, colWidth - visibleWidth(primary)));
		const remWidth = width - prefixWidth - visibleWidth(primary) - gap.length - 2;
		if (remWidth > MIN_DESCRIPTION_WIDTH) {
			const truncatedDesc = truncate(desc, remWidth, "");
			if (isSelected) {
				return theme.fg("accent", `${prefix}${primary}${gap}${truncatedDesc}`);
			}
			return `${prefix}${primary}${theme.fg("dim", `${gap}${truncatedDesc}`)}`;
		}
	}

	const fallbackMax = Math.max(1, width - prefixWidth - 2);
	const primary = truncate(label, fallbackMax, "");
	return isSelected ? theme.fg("accent", `${prefix}${primary}`) : `${prefix}${primary}`;
}

/** A scrollable, filterable list matching on `label` substring, rendered as a reactive pi-tui canvas node. */
function makePickerPanel(theme: ExtensionTheme, keybindings: KeybindingsManager, opts: PickerOptions): ExtensionRender {
	const allItems = opts.items;
	const filter = signal("");
	const selectedIndex = signal(0);
	let choosing = false;

	function getFiltered(): SelectItem[] {
		const q = filter();
		return q !== "" ? allItems.filter((item) => item.label.toLowerCase().includes(q.toLowerCase())) : allItems;
	}

	function setFilterText(next: string): void {
		batch(() => {
			filter.set(next);
			selectedIndex.set(0);
		});
	}

	return new UiNode("canvas", {
		paint(width: number): string[] {
			const q = filter();
			const filtered = getFiltered();
			const filterLine = q !== "" ? `${theme.fg("dim", "/")}${q}` : theme.fg("dim", "(type to filter)");
			const itemLines: string[] = [];

			if (filtered.length === 0) {
				const msg = q !== "" ? "No matching items" : "No items";
				itemLines.push(theme.fg("muted", `  ${msg}`));
			} else {
				const sel = Math.max(0, Math.min(selectedIndex(), filtered.length - 1));
				const half = Math.floor(MAX_VISIBLE_ROWS / 2);
				const start = Math.max(0, Math.min(sel - half, filtered.length - MAX_VISIBLE_ROWS));
				const end = Math.min(filtered.length, start + MAX_VISIBLE_ROWS);
				for (let i = start; i < end; i++) {
					itemLines.push(renderPickerItem(filtered[i]!, i === sel, width, theme));
				}
				if (filtered.length > MAX_VISIBLE_ROWS) {
					itemLines.push(theme.fg("dim", `  (${sel + 1}/${filtered.length})`));
				}
			}

			const lines = [theme.fg("accent", opts.title), filterLine, ...itemLines, theme.fg("dim", opts.hint ?? DEFAULT_HINT)];
			return lines.map((l) => truncate(l, width));
		},
		onKey(key: KeyEvent): boolean {
			if (key.kind === "release") return false;
			const filtered = getFiltered();
			const sel = filtered.length > 0 ? Math.max(0, Math.min(selectedIndex(), filtered.length - 1)) : -1;
			const selected = sel >= 0 ? filtered[sel]! : null;

			if (opts.onKey?.(key, selected)) return true;

			if (key.id === "escape") {
				if (filter() !== "") {
					setFilterText("");
				} else {
					opts.done(undefined);
				}
				return true;
			}
			if (keybindings.matches(key, "tui.select.cancel")) {
				opts.done(undefined);
				return true;
			}
			if (key.id === "backspace" || keybindings.matches(key, "tui.editor.deleteCharBackward")) {
				if (filter() !== "") {
					setFilterText(dropLastGrapheme(filter()));
				}
				return true;
			}
			if (keybindings.matches(key, "tui.select.confirm")) {
				if (selected && !choosing) {
					choosing = true;
					void Promise.resolve(opts.onChoose?.(selected))
						.then((res) => {
							if (res !== "keep") opts.done(undefined);
						})
						.finally(() => {
							choosing = false;
						});
				}
				return true;
			}
			const typed = printableFilterText(key);
			if (typed !== undefined) {
				setFilterText(filter() + typed);
				return true;
			}
			if (keybindings.matches(key, "tui.select.up")) {
				if (filtered.length > 0) {
					selectedIndex.set(sel <= 0 ? filtered.length - 1 : sel - 1);
				}
				return true;
			}
			if (keybindings.matches(key, "tui.select.down")) {
				if (filtered.length > 0) {
					selectedIndex.set(sel >= filtered.length - 1 ? 0 : sel + 1);
				}
				return true;
			}
			if (keybindings.matches(key, "tui.select.pageUp")) {
				if (filtered.length > 0) {
					selectedIndex.set(Math.max(0, sel - MAX_VISIBLE_ROWS));
				}
				return true;
			}
			if (keybindings.matches(key, "tui.select.pageDown")) {
				if (filtered.length > 0) {
					selectedIndex.set(Math.min(filtered.length - 1, sel + MAX_VISIBLE_ROWS));
				}
				return true;
			}
			if (key.id === "home") {
				if (filtered.length > 0) selectedIndex.set(0);
				return true;
			}
			if (key.id === "end") {
				if (filtered.length > 0) selectedIndex.set(filtered.length - 1);
				return true;
			}
			return true;
		},
		onPaste(paste: PasteEvent): boolean {
			const cleaned = sanitizeFilterText(paste.text);
			if (cleaned.length > 0) {
				setFilterText(filter() + cleaned);
			}
			return true;
		},
	});
}

function supportsCustomOverlay(ctx: ExtensionContext): boolean {
	return ctx.hasUI && ctx.mode === "tui";
}

/**
 * Overlay when the interactive TUI is available; falls back to a plain notification otherwise
 * (headless/print/RPC/ACP modes, where `ctx.ui.custom` is a no-op even when `hasUI` is true).
 */
async function showPanel(ctx: ExtensionContext, opts: Omit<PickerOptions, "done">): Promise<void> {
	if (!supportsCustomOverlay(ctx)) {
		const body = opts.items.length > 0 ? opts.items.map((item) => item.label).join("\n") : "(nothing to show)";
		ctx.ui.notify(`${opts.title}\n${body}`.slice(0, 4000), "info");
		return;
	}
	await ctx.ui.custom<undefined>((_ui, theme, keybindings, done) => makePickerPanel(theme, keybindings, { ...opts, done }), { overlay: true });
}

export async function showFunctionsPanel(ctx: ExtensionContext): Promise<void> {
	const state = getState(ctx);
	if (!state.r2 || state.r2.isClosed) {
		ctx.ui.notify("omp-re: no binary open — use /re open <path> first", "error");
		return;
	}
	interface Fn {
		addr?: number;
		offset?: number;
		name: string;
	}
	let fns: Fn[] = [];
	try {
		fns = (await state.r2.cmdj<Fn[]>("aflj")) ?? [];
	} catch {
		// leave fns empty — panel shows "(nothing to show)"
	}
	const items: SelectItem[] = fns.flatMap((fn) => {
		const addr = addrOf(fn);
		if (addr === undefined) return [];
		const value = eaFromOffset(addr);
		return [{ value, label: fn.name, description: value }];
	});
	await showPanel(ctx, {
		title: "omp-re: functions",
		items,
		onChoose: async (item) => {
			await showCodeView(ctx, item.value, item.label);
			return "keep" as const;
		},
		hint: "enter open \u00b7 type to filter \u00b7 esc close",
	});
}

interface PdfjResult {
	ops: { addr?: number; offset?: number; disasm: string }[];
}

interface R2XrefRow {
	from: number;
	type: string;
	fcn_name?: string;
}

type CodeViewMode = "disasm" | "decompile";

/**
 * Fixed-width addressed-text viewer with a scroll offset — deliberately not a two-column list,
 * whose column layout and truncation would reflow disassembly and pseudo-C alike.
 */
function makeCodeView(opts: {
	title: string;
	disasmLines: string[];
	decompileLines: string[] | null;
	theme: ExtensionTheme;
	keybindings: KeybindingsManager;
	onToggle: () => boolean;
	onXrefs: () => void;
	onAsk: () => void;
	done: (result: undefined) => void;
}): ExtensionRender {
	const mode = signal<CodeViewMode>("disasm");
	const offset = signal(0);

	function move(delta: number): void {
		const lines = mode() === "decompile" && opts.decompileLines ? opts.decompileLines : opts.disasmLines;
		const max = Math.max(0, lines.length - 1);
		offset.set(Math.min(Math.max(0, offset() + delta), max));
	}

	return new UiNode("canvas", {
		paint(width: number): string[] {
			const theme = opts.theme;
			const currentMode = mode();
			const currentOffset = offset();
			const lines = currentMode === "decompile" && opts.decompileLines ? opts.decompileLines : opts.disasmLines;
			const window = lines.slice(currentOffset, currentOffset + MAX_VISIBLE_ROWS);
			const rendered = [
				theme.fg("accent", `${opts.title} \u00b7 ${currentMode}`),
				...(window.length > 0 ? window.map((l) => theme.fg("text", l)) : [theme.fg("dim", "(nothing to show)")]),
				theme.fg("dim", "d decomp \u00b7 x xrefs \u00b7 a ask \u00b7 esc back"),
			];
			return rendered.map((l) => truncate(l, width));
		},
		onKey(key: KeyEvent): boolean {
			if (key.kind === "release") return false;
			const kb = opts.keybindings;
			if (key.id === "escape" || kb.matches(key, "tui.select.cancel")) {
				opts.done(undefined);
				return true;
			}
			if (key.id === "d") {
				if (opts.onToggle()) {
					batch(() => {
						mode.set(mode() === "disasm" ? "decompile" : "disasm");
						offset.set(0);
					});
				}
				return true;
			}
			if (key.id === "x") {
				opts.onXrefs();
				return true;
			}
			if (key.id === "a") {
				opts.onAsk();
				return true;
			}
			if (kb.matches(key, "tui.select.up")) {
				move(-1);
				return true;
			}
			if (kb.matches(key, "tui.select.down")) {
				move(1);
				return true;
			}
			if (kb.matches(key, "tui.select.pageUp")) {
				move(-MAX_VISIBLE_ROWS);
				return true;
			}
			if (kb.matches(key, "tui.select.pageDown")) {
				move(MAX_VISIBLE_ROWS);
				return true;
			}
			if (key.id === "home") {
				offset.set(0);
				return true;
			}
			if (key.id === "end") {
				move(Number.MAX_SAFE_INTEGER);
				return true;
			}
			return true;
		},
	});
}

/**
 * The code-view surface: disassembly (default) or decompiled pseudo-C, with xref following and a
 * model hand-off key. Writes no `re.evidence` entry — evidence means "the agent observed this";
 * recording a human's browsing would let a claim be credited to something the model never actually saw.
 */
export async function showCodeView(ctx: ExtensionContext, addr: string, name?: string, depth = 0): Promise<void> {
	const state = getState(ctx);
	if (!state.r2 || state.r2.isClosed) {
		ctx.ui.notify("omp-re: no binary open — use /re open <path> first", "error");
		return;
	}
	if (depth > 8) {
		ctx.ui.notify("omp-re: xref chain too deep — stopping to avoid an unbounded loop", "info");
		return;
	}
	const r2 = state.r2;

	let decompileLines: string[] | null = null;
	try {
		const outcome = await decompileAt(r2, addr);
		if (outcome) {
			const codeLines = outcome.code.split("\n");
			decompileLines =
				outcome.kind === "pdc" ? [DISASM_ONLY_PREFIX, ...codeLines] : [`// decompiled with ${outcome.kind}`, ...codeLines];
		}
	} catch {
		decompileLines = null;
	}
	let disasmLines: string[] = [];
	try {
		const pdf = await r2.cmdj<PdfjResult>(`pdfj @ ${addr}`);
		if (pdf?.ops)
			disasmLines = pdf.ops.flatMap((op) => {
				const opAddr = addrOf(op);
				return opAddr === undefined ? [] : [`${eaFromOffset(opAddr)}  ${op.disasm}`];
			});
	} catch {
		disasmLines = [];
	}
	if (disasmLines.length === 0 && !decompileLines) {
		ctx.ui.notify(`omp-re: no code at ${addr}`, "error");
		return;
	}

	if (!supportsCustomOverlay(ctx)) {
		const lines = disasmLines.length > 0 ? disasmLines : (decompileLines ?? []);
		ctx.ui.notify(`${name ?? addr}\n${lines.join("\n")}`.slice(0, 4000), "info");
		return;
	}

	async function followXrefs(): Promise<void> {
		let xrefs: R2XrefRow[] = [];
		try {
			xrefs = ((await r2.cmdj<R2XrefRow[]>(`axtj @ ${addr}`)) ?? []).filter((row) => typeof row.from === "number");
		} catch {
			xrefs = [];
		}
		if (xrefs.length === 0) {
			ctx.ui.notify(`omp-re: no xrefs to ${addr}`, "info");
			return;
		}
		const items: SelectItem[] = xrefs.map((row) => ({
			value: eaFromOffset(row.from),
			label: row.fcn_name ?? eaFromOffset(row.from),
			description: row.type,
		}));
		await showPanel(ctx, {
			title: `omp-re: xrefs to ${addr}`,
			items,
			onChoose: async (item) => {
				await showCodeView(ctx, item.value, item.label, depth + 1);
				return "keep" as const;
			},
			hint: "enter open \u00b7 esc back",
		});
	}

	await ctx.ui.custom<undefined>(
		(_ui, theme, keybindings, done) =>
			makeCodeView({
				title: name ?? addr,
				disasmLines,
				decompileLines,
				theme,
				keybindings,
				onToggle: () => {
					if (!decompileLines) {
						ctx.ui.notify("omp-re: no decompiler output (pdc unavailable)", "info");
						return false;
					}
					return true;
				},
				onXrefs: () => {
					void followXrefs();
				},
				onAsk: () => {
					ctx.ui.setEditorText(
						`Analyze function ${name ?? addr} at ${addr}. Use the RE tools to gather evidence first; report only what the evidence supports.`,
					);
					done(undefined);
				},
				done,
			}),
		{ overlay: true },
	);
}

export interface EvidenceRecord {
	id: string;
	tool: string;
	ea?: string;
	summary: string;
}

function isEvidenceEntry(entry: { type: string; customType?: string }): entry is CustomEntry<EvidenceRecord> & { customType: string } {
	return entry.type === "custom" && entry.customType === "re.evidence";
}

/** Prefix match: the picker only ever displays an 8-char slice of the UUID, so retyping what's
 * shown could never satisfy an exact-equality lookup. Shared by `showEvidencePanel` and `/re cite`
 * so there is exactly one lookup rule. */
export function findEvidence(ctx: ExtensionContext, id: string): EvidenceRecord | undefined {
	const all = ctx.sessionManager
		.getEntries()
		.filter(isEvidenceEntry)
		.map((entry) => entry.data as EvidenceRecord);
	return all.find((e) => e.id === id || e.id.startsWith(id));
}

export async function showEvidencePanel(ctx: ExtensionContext, id?: string): Promise<void> {
	const all = ctx.sessionManager
		.getEntries()
		.filter(isEvidenceEntry)
		.map((entry) => entry.data as EvidenceRecord);

	function showDetail(match: EvidenceRecord | undefined, lookupId: string): void {
		if (match) {
			ctx.ui.notify(`[${match.tool}:${match.ea ?? "?"}]\n\n${match.summary}`, "info");
		} else {
			ctx.ui.notify(`omp-re: no evidence found with id ${lookupId}`, "error");
		}
	}

	if (id) {
		showDetail(findEvidence(ctx, id), id);
		return;
	}

	const items: SelectItem[] = all.map((e) => ({
		value: e.id,
		label: `[${e.id.slice(0, 8)}] ${e.tool} @ ${e.ea ?? "?"}`,
		description: e.summary?.slice(0, 80),
	}));
	await showPanel(ctx, {
		title: "omp-re: evidence",
		items,
		onChoose: (item) => {
			showDetail(
				all.find((e) => e.id === item.value),
				item.value,
			);
			return "keep" as const;
		},
		hint: "enter detail \u00b7 type to filter \u00b7 esc close",
	});
}

interface R2String {
	vaddr: number;
	string: string;
}

export async function showStringsPanel(ctx: ExtensionContext): Promise<void> {
	const state = getState(ctx);
	if (!state.r2 || state.r2.isClosed) {
		ctx.ui.notify("omp-re: no binary open — use /re open <path> first", "error");
		return;
	}
	const r2 = state.r2;
	let strings: R2String[] = [];
	try {
		strings = ((await r2.cmdj<R2String[]>("izj")) ?? []).filter((s) => typeof s.vaddr === "number");
	} catch {
		strings = [];
	}
	const items: SelectItem[] = strings.map((s) => ({ value: eaFromOffset(s.vaddr), label: s.string, description: eaFromOffset(s.vaddr) }));
	await showPanel(ctx, {
		title: "omp-re: strings",
		items,
		onChoose: async (item) => {
			let xrefs: { from: number; fcn_name?: string }[] = [];
			try {
				xrefs = ((await r2.cmdj<{ from: number; fcn_name?: string }[]>(`axtj @ ${item.value}`)) ?? []).filter(
					(row) => typeof row.from === "number",
				);
			} catch {
				xrefs = [];
			}
			if (xrefs.length === 0) {
				ctx.ui.notify("omp-re: no xrefs to that string", "info");
				return "keep" as const;
			}
			const target = xrefs[0]!;
			await showCodeView(ctx, eaFromOffset(target.from), target.fcn_name);
			return "keep" as const;
		},
		hint: "enter open \u00b7 type to filter \u00b7 esc close",
	});
}

interface R2Import {
	name: string;
	plt?: number;
}

export async function showImportsPanel(ctx: ExtensionContext): Promise<void> {
	const state = getState(ctx);
	if (!state.r2 || state.r2.isClosed) {
		ctx.ui.notify("omp-re: no binary open — use /re open <path> first", "error");
		return;
	}
	const r2 = state.r2;
	let imports: R2Import[] = [];
	try {
		imports = (await r2.cmdj<R2Import[]>("iij")) ?? [];
	} catch {
		imports = [];
	}
	const items: SelectItem[] = imports.map((imp) => ({
		value: imp.plt ? eaFromOffset(imp.plt) : "",
		label: imp.name,
		description: imp.plt ? eaFromOffset(imp.plt) : "(no PLT)",
	}));
	await showPanel(ctx, {
		title: "omp-re: imports",
		items,
		onChoose: async (item) => {
			if (item.value === "") {
				ctx.ui.notify("omp-re: no PLT stub for that import", "info");
				return "keep" as const;
			}
			await showCodeView(ctx, item.value, item.label);
			return "keep" as const;
		},
		hint: "enter open \u00b7 type to filter \u00b7 esc close",
	});
}

export function registerUI(pi: ExtensionAPI): void {
	pi.on("session_start", async (_event, ctx) => {
		await refreshStatusBand(ctx);
	});
	pi.on("tool_result", async (_event, ctx) => {
		await refreshStatusBand(ctx);
	});

	pi.registerShortcut("alt+g", {
		description: "omp-re: function navigator",
		handler: async (ctx) => {
			await showFunctionsPanel(ctx);
		},
	});
	pi.registerShortcut("alt+s", {
		description: "omp-re: strings panel",
		handler: async (ctx) => {
			await showStringsPanel(ctx);
		},
	});
}
