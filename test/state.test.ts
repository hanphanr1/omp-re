import { describe, expect, test } from "bun:test";
import { chmod, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zod, type ExtensionAPI, type ExtensionContext, type ToolDefinition } from "@oh-my-pi/pi-coding-agent";
import initExtension, { openBinary } from "../extensions/re/index.ts";
import type { R2Session } from "../extensions/re/r2.ts";
import { ensureR2, getState, openR2, shutdownState, type SpawnR2 } from "../extensions/re/state.ts";

function fakeCtx(sessionId: string): ExtensionContext {
	return {
		sessionManager: {
			getSessionId: () => sessionId,
		},
	} as unknown as ExtensionContext;
}

interface FakeR2 {
	id: number;
	binaryPath: string;
	closed: boolean;
	session: R2Session;
}

function makeFakeR2(id: number, binaryPath: string): FakeR2 {
	const rec: FakeR2 = {
		id,
		binaryPath,
		closed: false,
		session: null as unknown as R2Session,
	};
	rec.session = {
		get isClosed() {
			return rec.closed;
		},
		close() {
			rec.closed = true;
		},
	} as unknown as R2Session;
	return rec;
}

describe("session R2Session spawn serialization and leak prevention", () => {
	test("two concurrent ensureR2 calls share one in-flight spawn", async () => {
		const sessionId = "state-test-concurrent-ensure";
		const state = getState(fakeCtx(sessionId));
		state.binaryPath = "/bin/ls";

		const gate = Promise.withResolvers<void>();
		const spawned: FakeR2[] = [];
		const fakeSpawn: SpawnR2 = async (_r2Path, bin) => {
			const fake = makeFakeR2(spawned.length + 1, bin);
			spawned.push(fake);
			await gate.promise;
			return fake.session;
		};

		try {
			const p1 = ensureR2(state, fakeSpawn);
			const p2 = ensureR2(state, fakeSpawn);
			expect(spawned).toHaveLength(1);

			gate.resolve();
			const [s1, s2] = await Promise.all([p1, p2]);
			expect(s1).toBe(spawned[0]!.session);
			expect(s2).toBe(spawned[0]!.session);
			expect(spawned[0]!.closed).toBe(false);
		} finally {
			shutdownState(sessionId);
		}
		expect(spawned[0]!.closed).toBe(true);
	});

	test("concurrent openR2 calls serialize spawns and close the superseded session", async () => {
		const sessionId = "state-test-concurrent-open";
		const state = getState(fakeCtx(sessionId));

		const gate1 = Promise.withResolvers<void>();
		const gate2 = Promise.withResolvers<void>();
		const spawned: FakeR2[] = [];
		const fakeSpawn: SpawnR2 = async (_r2Path, bin) => {
			const fake = makeFakeR2(spawned.length + 1, bin);
			spawned.push(fake);
			await (fake.id === 1 ? gate1.promise : gate2.promise);
			return fake.session;
		};

		try {
			const p1 = openR2(state, "/bin/first", fakeSpawn);
			const p2 = openR2(state, "/bin/second", fakeSpawn);

			// Second open must wait for the first spawn to settle instead of overlapping.
			expect(spawned).toHaveLength(1);
			expect(spawned[0]!.binaryPath).toBe("/bin/first");

			gate1.resolve();
			await expect(p1).rejects.toThrow("superseded or shut down");
			expect(spawned[0]!.closed).toBe(true);

			// Now the second open proceeds to spawn.
			await Promise.resolve();
			expect(spawned).toHaveLength(2);
			expect(spawned[1]!.binaryPath).toBe("/bin/second");

			gate2.resolve();
			const active = await p2;
			expect(active).toBe(spawned[1]!.session);
			expect(state.r2).toBe(spawned[1]!.session);
			expect(state.binaryPath).toBe("/bin/second");
			expect(spawned[1]!.closed).toBe(false);
		} finally {
			shutdownState(sessionId);
		}
		expect(spawned[1]!.closed).toBe(true);
	});

	test("shutdownState during a delayed spawn closes the spawned R2Session on resolution", async () => {
		const sessionId = "state-test-shutdown-in-flight";
		const state = getState(fakeCtx(sessionId));
		state.binaryPath = "/bin/target";

		const gate = Promise.withResolvers<void>();
		const spawned: FakeR2[] = [];
		const fakeSpawn: SpawnR2 = async (_r2Path, bin) => {
			const fake = makeFakeR2(spawned.length + 1, bin);
			spawned.push(fake);
			await gate.promise;
			return fake.session;
		};

		const p = ensureR2(state, fakeSpawn);
		expect(spawned).toHaveLength(1);

		shutdownState(sessionId);
		gate.resolve();

		await expect(p).rejects.toThrow("superseded or shut down");
		expect(spawned[0]!.closed).toBe(true);
		expect(state.r2).toBeNull();

		// Subsequent calls on the shut-down state reject without spawning.
		await expect(ensureR2(state, fakeSpawn)).rejects.toThrow("shut down");
		expect(spawned).toHaveLength(1);
	});

	test("getState cannot resurrect a disposed session (lazy ensureR2 path)", async () => {
		const sessionId = "state-test-no-resurrect";
		const ctx = fakeCtx(sessionId);

		// Shutdown even before getState() was ever called for this session.
		shutdownState(sessionId);

		const state = getState(ctx);
		state.binaryPath = "/bin/ls";

		let spawnCalls = 0;
		const fakeSpawn: SpawnR2 = async (_r2Path, bin) => {
			spawnCalls += 1;
			return makeFakeR2(spawnCalls, bin).session;
		};

		await expect(ensureR2(state, fakeSpawn)).rejects.toThrow("shut down");
		await expect(openR2(state, "/bin/ls", fakeSpawn)).rejects.toThrow("shut down");
		expect(spawnCalls).toBe(0);
	});

	test("shutdown while openBinary is validating path or r2 availability returns error and leaves 0 live sessions", async () => {
		for (const phase of ["resolvePath", "assertR2"] as const) {
			const sessionId = `state-test-shutdown-during-${phase}`;
			const gate = Promise.withResolvers<void>();
			let spawnCalls = 0;
			let appended = 0;
			let sent = 0;

			const pi = {
				appendEntry: () => {
					appended += 1;
				},
				sendMessage: () => {
					sent += 1;
				},
			} as unknown as ExtensionAPI;

			const ctx = {
				ui: { setWidget: () => {}, notify: () => {} },
				sessionManager: { getSessionId: () => sessionId, getEntries: () => [] },
			} as unknown as ExtensionContext;

			const openPromise = openBinary(pi, ctx, "/bin/ls", {
				resolvePath: async (p) => {
					if (phase === "resolvePath") await gate.promise;
					return p;
				},
				assertR2: async () => {
					if (phase === "assertR2") await gate.promise;
				},
				spawn: async (_r2Path, bin) => {
					spawnCalls += 1;
					return makeFakeR2(spawnCalls, bin).session;
				},
			});

			// Let openBinary reach the delayed validation step, then fire shutdownState.
			await Promise.resolve();
			shutdownState(sessionId);
			gate.resolve();

			await expect(openPromise).rejects.toThrow("shut down");
			expect(spawnCalls).toBe(0);
			expect(appended).toBe(0);
			expect(sent).toBe(0);
			expect(getState(ctx).r2).toBeNull();
		}
	});

	test("open_binary tool returns isError and spawns 0 sessions when session_shutdown already fired", async () => {
		const sessionId = "state-test-tool-after-shutdown";
		const tools = new Map<string, ToolDefinition<any, any>>();
		const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();

		const pi = {
			zod,
			registerMessageRenderer: () => {},
			registerTool: (def: ToolDefinition<any, any>) => tools.set(def.name, def),
			registerFlag: () => {},
			registerCommand: () => {},
			registerShortcut: () => {},
			on: (event: string, fn: (...args: unknown[]) => unknown) => {
				const list = handlers.get(event) ?? [];
				list.push(fn);
				handlers.set(event, list);
			},
			appendEntry: () => {},
			sendMessage: () => {},
		} as unknown as ExtensionAPI;

		await initExtension(pi);
		const ctx = {
			ui: { setWidget: () => {}, notify: () => {} },
			sessionManager: { getSessionId: () => sessionId, getEntries: () => [] },
		} as unknown as ExtensionContext;

		for (const fn of handlers.get("session_shutdown") ?? []) {
			await fn({}, ctx);
		}

		const openTool = tools.get("open_binary")!;
		const result = await openTool.execute("call-1", { path: "/bin/sh" }, undefined, undefined, ctx);
		expect((result as { isError?: boolean }).isError).toBe(true);
		const block = result.content[0];
		expect(block?.type === "text" ? block.text : "").toContain("shut down");
		expect(getState(ctx).r2).toBeNull();
	});

	test("shutdown -> session_start (same id) reactivates with a fresh state, restores re.binary, and allows open_binary", async () => {
		const sessionId = "state-test-park-and-revive";
		const dir = await mkdtemp(join(tmpdir(), "omp-re-revive-"));
		const fakeR2Path = join(dir, "fake-r2.sh");
		const binA = join(dir, "sample-a.bin");
		const binB = join(dir, "sample-b.bin");
		await writeFile(
			fakeR2Path,
			[
				"#!/bin/sh",
				"printf '\\0'",
				"while IFS= read -r line; do",
				"  case \"$line\" in",
				"    '?e '*) printf '%s\\0' \"${line#'?e '}\" ;;",
				"    *) printf '[]\\0' ;;",
				"  esac",
				"done",
				"",
			].join("\n"),
		);
		await chmod(fakeR2Path, 0o755);
		await writeFile(binA, "A");
		await writeFile(binB, "B");
		const realBinA = await realpath(binA);
		const realBinB = await realpath(binB);

		const prevR2Path = process.env.OMPRE_R2_PATH;
		process.env.OMPRE_R2_PATH = fakeR2Path;

		const tools = new Map<string, ToolDefinition<any, any>>();
		const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
		const entries: Array<{ type: string; id: string; customType: string; data: unknown }> = [];

		const pi = {
			zod,
			registerMessageRenderer: () => {},
			registerTool: (def: ToolDefinition<any, any>) => tools.set(def.name, def),
			registerFlag: () => {},
			getFlag: () => undefined,
			registerCommand: () => {},
			registerShortcut: () => {},
			on: (event: string, fn: (...args: unknown[]) => unknown) => {
				const list = handlers.get(event) ?? [];
				list.push(fn);
				handlers.set(event, list);
			},
			appendEntry: (customType: string, data?: unknown) => {
				entries.push({ type: "custom", id: `e-${entries.length}`, customType, data });
			},
			sendMessage: () => {},
		} as unknown as ExtensionAPI;

		const ctx = {
			ui: { setWidget: () => {}, notify: () => {} },
			sessionManager: { getSessionId: () => sessionId, getEntries: () => entries },
		} as unknown as ExtensionContext;

		try {
			await initExtension(pi);
			const oldState = getState(ctx);
			oldState.binaryPath = realBinA;

			// Seed persisted entries as a parked session on disk would hold.
			entries.push(
				{ type: "custom", id: "e-bin", customType: "re.binary", data: { path: realBinA } },
				{
					type: "custom",
					id: "e-ev",
					customType: "re.evidence",
					data: { id: "aaaa1111", tool: "hash_binary", ea: "0x0", summary: "ok" },
				},
			);

			// Park: fire session_shutdown.
			for (const fn of handlers.get("session_shutdown") ?? []) {
				await fn({}, ctx);
			}

			// Revive with the exact same sessionId: fire session_start handlers in registration order.
			for (const fn of handlers.get("session_start") ?? []) {
				await fn({}, ctx);
			}

			// Old pre-shutdown state object stays permanently disposed (in-flight pre-park calls cannot revive it).
			await expect(ensureR2(oldState)).rejects.toThrow("shut down");

			// Fresh state is active, evidence was rehydrated on it, and re.binary was restored.
			const revivedState = getState(ctx);
			expect(revivedState).not.toBe(oldState);
			expect(revivedState.evidenceCount).toBe(1);
			expect(revivedState.binaryPath).toBe(realBinA);
			expect(revivedState.r2).not.toBeNull();
			expect(revivedState.r2?.isClosed).toBe(false);

			// open_binary works on the revived session.
			const openTool = tools.get("open_binary")!;
			const res = await openTool.execute("call-revived", { path: binB }, undefined, undefined, ctx);
			expect((res as { isError?: boolean }).isError).toBeUndefined();
			expect(revivedState.binaryPath).toBe(realBinB);
			expect(revivedState.r2?.isClosed).toBe(false);
		} finally {
			shutdownState(sessionId);
			if (prevR2Path === undefined) delete process.env.OMPRE_R2_PATH;
			else process.env.OMPRE_R2_PATH = prevR2Path;
			await rm(dir, { recursive: true, force: true });
		}
	});
});
