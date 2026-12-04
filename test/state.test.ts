import { describe, expect, test } from "bun:test";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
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
});
