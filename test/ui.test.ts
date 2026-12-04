import { describe, expect, test } from "bun:test";
import {
	KeybindingsManager,
	zod,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionCustomFactory,
	type ExtensionRows,
	type ExtensionTheme,
	type MessageRenderer,
} from "@oh-my-pi/pi-coding-agent";
import { isUiNode, type KeyEvent, type UiNode } from "@oh-my-pi/pi-tui";
import { decodeInput } from "@oh-my-pi/pi-tui/driver/input/decoder";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import initExtension from "../extensions/re/index.ts";
import { showCodeView, showEvidencePanel } from "../extensions/re/ui.ts";
import { getState, shutdownState } from "../extensions/re/state.ts";
import type { R2Session } from "../extensions/re/r2.ts";

function makeTestTheme(): ExtensionTheme {
	const base = currentTheme();
	return new Proxy(base, {
		get(target, prop) {
			if (prop === "bold" || prop === "italic" || prop === "underline" || prop === "strikethrough" || prop === "inverse") {
				return (t: string) => t;
			}
			const value = Reflect.get(target, prop, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	}) as unknown as ExtensionTheme;
}

function stripAnsi(s: string): string {
	return s.replace(/\x1b\[[0-9;]*m/g, "");
}

function decodeKeys(raw: string): KeyEvent[] {
	return decodeInput(raw).flatMap((ev) => (ev.type === "key" ? [ev.key] : []));
}

interface MountedPicker {
	node: UiNode<"canvas">;
	notifications: Array<{ message: string; type?: string }>;
	closed: () => boolean;
	rows: (width?: number) => string[];
	sendRaw: (raw: string) => void;
}

async function mountEvidencePicker(
	entries: Array<{ id: string; tool: string; ea?: string; summary: string }>,
	keybindings: KeybindingsManager = KeybindingsManager.inMemory(),
): Promise<MountedPicker> {
	const notifications: Array<{ message: string; type?: string }> = [];
	let mounted: UiNode<"canvas"> | undefined;
	let isClosed = false;
	const theme = makeTestTheme();

	const ctx = {
		mode: "tui",
		hasUI: true,
		ui: {
			notify: (message: string, type?: string) => {
				notifications.push({ message, type });
			},
			custom: async <T,>(factory: ExtensionCustomFactory<T>) => {
				const out = await factory(
					{
						requestRender: () => {},
						size: () => ({ columns: 80, rows: 24 }),
						suspend: async (run) => run(),
					},
					theme,
					keybindings,
					() => {
						isClosed = true;
					},
				);
				if (!isUiNode(out) || out.kind !== "canvas") {
					throw new Error("expected picker to return a canvas UiNode");
				}
				mounted = out as UiNode<"canvas">;
				return undefined as T;
			},
		},
		sessionManager: {
			getSessionId: () => "omp-re-ui-test",
			getEntries: () =>
				entries.map((data, index) => ({
					type: "custom",
					id: `e-${index}`,
					customType: "re.evidence",
					data,
				})),
		},
	} as unknown as ExtensionContext;

	await showEvidencePanel(ctx);
	if (!mounted) throw new Error("picker factory was not invoked");

	return {
		node: mounted,
		notifications,
		closed: () => isClosed,
		rows: (width = 80) => mounted!.props().paint(width).map(stripAnsi),
		sendRaw: (raw: string) => {
			for (const ev of decodeInput(raw)) {
				if (ev.type === "key") mounted!.handlers.onKey?.(ev.key);
				else if (ev.type === "paste") mounted!.handlers.onPaste?.(ev.paste);
			}
		},
	};
}

describe("picker Unicode filtering, grapheme Backspace, and keybindings", () => {
	test("typing Unicode '猫' + Enter filters to and selects the matching record, not the first unrelated one", async () => {
		const picker = await mountEvidencePicker([
			{ id: "11111111aaaa", tool: "list_functions", ea: "0x1000", summary: "unrelated alpha" },
			{ id: "22222222bbbb", tool: "list_strings_猫", ea: "0x2000", summary: "matched cat entry" },
		]);

		picker.sendRaw("猫");
		expect(picker.rows()[1]).toBe("/猫");
		expect(picker.rows().some((r) => r.includes("22222222"))).toBe(true);
		expect(picker.rows().some((r) => r.includes("11111111"))).toBe(false);

		picker.sendRaw("\r");
		await Promise.resolve();
		expect(picker.notifications).toHaveLength(1);
		expect(picker.notifications[0]!.message).toContain("matched cat entry");
		expect(picker.notifications[0]!.message).not.toContain("unrelated alpha");
	});

	test("pasting Unicode filters items and Backspace drops one whole grapheme cluster (surrogate pair / ZWJ emoji)", async () => {
		const picker = await mountEvidencePicker([
			{ id: "11111111aaaa", tool: "plain_fn", ea: "0x1000", summary: "plain" },
			{ id: "22222222bbbb", tool: "cat_猫_fn", ea: "0x2000", summary: "has cat" },
		]);

		// Paste Unicode + a ZWJ emoji grapheme, with control characters stripped
		picker.node.handlers.onPaste?.({ text: "猫\n👨‍👩‍👧‍👦" });
		expect(picker.rows()[1]).toBe("/猫👨‍👩‍👧‍👦");

		// One Backspace removes the entire ZWJ family emoji grapheme, leaving "/猫"
		for (const key of decodeKeys("\x7f")) {
			picker.node.handlers.onKey?.(key);
		}
		expect(picker.rows()[1]).toBe("/猫");
		expect(picker.rows().some((r) => r.includes("22222222"))).toBe(true);

		// A second Backspace clears "猫" back to placeholder
		for (const key of decodeKeys("\x7f")) {
			picker.node.handlers.onKey?.(key);
		}
		expect(picker.rows()[1]).toBe("(type to filter)");
	});

	test("respects remapped tui.select.confirm and does not confirm on unbound Enter", async () => {
		const kb = KeybindingsManager.inMemory({
			"tui.select.confirm": "ctrl+y",
		});
		const picker = await mountEvidencePicker(
			[{ id: "aaaa1111", tool: "hash_binary", ea: "0x0", summary: "confirmed via ctrl+y" }],
			kb,
		);

		picker.sendRaw("\r");
		await Promise.resolve();
		expect(picker.notifications).toHaveLength(0);

		picker.sendRaw("\x19"); // Ctrl+Y
		await Promise.resolve();
		expect(picker.notifications).toHaveLength(1);
		expect(picker.notifications[0]!.message).toContain("confirmed via ctrl+y");
	});

	test("printable filter input takes precedence over remapped navigation (down bound to 'j')", async () => {
		const kb = KeybindingsManager.inMemory({
			"tui.select.down": "j",
		});
		const picker = await mountEvidencePicker(
			[
				{ id: "11111111aaaa", tool: "alpha", ea: "0x1000", summary: "first" },
				{ id: "22222222bbbb", tool: "beta", ea: "0x2000", summary: "second" },
				{ id: "33333333cccc", tool: "jump_target", ea: "0x3000", summary: "third with j" },
			],
			kb,
		);

		picker.sendRaw("j");
		expect(picker.rows()[1]).toBe("/j");
		expect(picker.rows().some((r) => r.includes("jump_target"))).toBe(true);
		expect(picker.rows().some((r) => r.includes("beta"))).toBe(false);

		picker.sendRaw("\r");
		await Promise.resolve();
		expect(picker.notifications).toHaveLength(1);
		expect(picker.notifications[0]!.message).toContain("third with j");
	});
});

describe("non-TUI (RPC / headless) text fallbacks", () => {
	test("picker falls back to notify in RPC mode even when hasUI is true", async () => {
		const notifications: Array<{ message: string; type?: string }> = [];
		let customCalled = false;

		const ctx = {
			mode: "rpc",
			hasUI: true,
			ui: {
				notify: (message: string, type?: string) => notifications.push({ message, type }),
				custom: async () => {
					customCalled = true;
					return undefined;
				},
			},
			sessionManager: {
				getSessionId: () => "omp-re-ui-rpc-picker",
				getEntries: () => [
					{
						type: "custom",
						id: "e-0",
						customType: "re.evidence",
						data: { id: "deadbeef1234", tool: "hash_binary", ea: "0x0", summary: "sha256=abc" },
					},
				],
			},
		} as unknown as ExtensionContext;

		await showEvidencePanel(ctx);
		expect(customCalled).toBe(false);
		expect(notifications).toHaveLength(1);
		expect(notifications[0]!.type).toBe("info");
		expect(notifications[0]!.message).toContain("omp-re: evidence");
		expect(notifications[0]!.message).toContain("[deadbeef] hash_binary @ 0x0");
	});

	test("code view falls back to notify in RPC mode even when hasUI is true", async () => {
		const sessionId = "omp-re-ui-rpc-code";
		const notifications: Array<{ message: string; type?: string }> = [];
		let customCalled = false;

		const ctx = {
			mode: "rpc",
			hasUI: true,
			ui: {
				notify: (message: string, type?: string) => notifications.push({ message, type }),
				custom: async () => {
					customCalled = true;
					return undefined;
				},
			},
			sessionManager: {
				getSessionId: () => sessionId,
				getEntries: () => [],
			},
		} as unknown as ExtensionContext;

		const state = getState(ctx);
		state.r2 = {
			isClosed: false,
			close: () => {},
			cmd: async () => "Unknown command",
			cmdj: async (c: string) =>
				c.startsWith("pdfj") ? { ops: [{ addr: 0x401000, disasm: "push rbp" }] } : { code: "" },
		} as unknown as R2Session;

		try {
			await showCodeView(ctx, "0x401000", "sym.main");
			expect(customCalled).toBe(false);
			expect(notifications).toHaveLength(1);
			expect(notifications[0]!.type).toBe("info");
			expect(notifications[0]!.message).toContain("sym.main");
			expect(notifications[0]!.message).toContain("0x401000  push rbp");
		} finally {
			shutdownState(sessionId);
		}
	});
});

describe("re.binary message renderer", () => {
	test("expands raw tabs and never returns rows wider than width (including width=1 with wide CJK)", async () => {
		let renderer: MessageRenderer<{ path?: string }> | undefined;
		const pi = {
			zod,
			registerMessageRenderer: (type: string, fn: MessageRenderer<{ path?: string }>) => {
				if (type === "re.binary") renderer = fn;
			},
			registerTool: () => {},
			registerFlag: () => {},
			registerCommand: () => {},
			registerShortcut: () => {},
			on: () => {},
		} as unknown as ExtensionAPI;

		await initExtension(pi);
		expect(renderer).toBeDefined();

		const theme = makeTestTheme();
		const out = renderer!(
			{ details: { path: "/tmp/a\tb/界.bin" } } as Parameters<MessageRenderer<{ path?: string }>>[0],
			{ expanded: false },
			theme,
		) as ExtensionRows;

		const wideRows = out.render(80);
		expect(wideRows.every((r) => !r.includes("\t"))).toBe(true);
		expect(stripAnsi(wideRows.join(""))).toContain("/tmp/a   b/界.bin");

		for (const width of [1, 2, 10]) {
			const rows = out.render(width);
			for (const row of rows) {
				expect(row.includes("\t")).toBe(false);
				expect(visibleWidth(row)).toBeLessThanOrEqual(width);
			}
		}
	});
});
