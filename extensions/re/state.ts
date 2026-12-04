/**
 * Per-omp-session state shared across the omp-re modules: the lazily-spawned
 * R2Session and the currently open binary. Keyed by ctx.sessionManager.getSessionId().
 */
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { R2Session, resolveR2Path } from "./r2.ts";

export interface ReSessionState {
	sessionId: string;
	r2: R2Session | null;
	binaryPath: string | null;
	auditHmacWarned: boolean;
	evidenceCount: number;
	findingCount: number;
	/** normalized addr -> most recent evidence id observed at that address (used by mutate tools' resolveEvidence and by report anchors) */
	evidenceByAddr: Map<string, string>;
}

export type SpawnR2 = (r2Path: string, binaryPath: string) => Promise<R2Session>;

interface SpawnControl {
	generation: number;
	disposed: boolean;
	inFlight: {
		generation: number;
		promise: Promise<R2Session>;
	} | null;
}

const sessions = new Map<string, ReSessionState>();
const shutdownSessions = new Set<string>();
const controls = new WeakMap<ReSessionState, SpawnControl>();

function controlOf(state: ReSessionState): SpawnControl {
	let ctrl = controls.get(state);
	if (!ctrl) {
		ctrl = { generation: 0, disposed: false, inFlight: null };
		controls.set(state, ctrl);
	}
	return ctrl;
}

function newState(sessionId: string): ReSessionState {
	const state: ReSessionState = {
		sessionId,
		r2: null,
		binaryPath: null,
		auditHmacWarned: false,
		evidenceCount: 0,
		findingCount: 0,
		evidenceByAddr: new Map(),
	};
	controlOf(state);
	return state;
}

export function getState(ctx: ExtensionContext): ReSessionState {
	const sessionId = ctx.sessionManager.getSessionId();
	if (shutdownSessions.has(sessionId)) {
		const disposed = newState(sessionId);
		controlOf(disposed).disposed = true;
		return disposed;
	}
	let state = sessions.get(sessionId);
	if (!state) {
		state = newState(sessionId);
		sessions.set(sessionId, state);
	}
	return state;
}

/** Clear a session's shut-down tombstone on `session_start` so a parked-and-revived session reusing the same id gets a fresh live state, while any old disposed state object held by a pre-shutdown call remains permanently disposed. */
export function reactivateState(sessionId: string): void {
	shutdownSessions.delete(sessionId);
}

/** Idempotent teardown for session_shutdown: records the session as permanently shut down, closes the r2 process, invalidates any in-flight spawn, and drops the state entry. */
export function shutdownState(sessionId: string): void {
	shutdownSessions.add(sessionId);
	const state = sessions.get(sessionId);
	if (!state) return;
	const ctrl = controlOf(state);
	ctrl.disposed = true;
	ctrl.generation += 1;
	state.r2?.close();
	state.r2 = null;
	sessions.delete(sessionId);
}

export function assertSessionActive(state: ReSessionState): void {
	if (controlOf(state).disposed) {
		throw new Error("omp-re: session has been shut down");
	}
}

export function requireBinary(state: ReSessionState): string {
	if (!state.binaryPath) {
		throw new Error("omp-re: no binary open — use /re open <path> or --binary <path> first");
	}
	return state.binaryPath;
}

/**
 * Serialized open/replace for a session's R2Session. Supersedes any earlier open or respawn,
 * waits for an in-flight spawn to settle before starting a new one, and closes any spawned
 * session that resolves after being superseded or after `shutdownState`.
 */
export async function openR2(
	state: ReSessionState,
	binaryPath: string,
	spawn: SpawnR2 = R2Session.spawn,
): Promise<R2Session> {
	const ctrl = controlOf(state);
	if (ctrl.disposed) {
		throw new Error("omp-re: session has been shut down");
	}
	const myGen = ++ctrl.generation;
	state.r2?.close();
	state.r2 = null;

	const prev = ctrl.inFlight?.promise;
	const promise = (async (): Promise<R2Session> => {
		if (prev) {
			await prev.catch(() => {});
		}
		if (ctrl.disposed || ctrl.generation !== myGen) {
			throw new Error("omp-re: r2 open superseded or shut down");
		}
		const r2 = await spawn(resolveR2Path(), binaryPath);
		if (ctrl.disposed || ctrl.generation !== myGen) {
			r2.close();
			throw new Error("omp-re: r2 session was superseded or shut down while spawning");
		}
		if (state.r2 && state.r2 !== r2 && !state.r2.isClosed) {
			state.r2.close();
		}
		state.r2 = r2;
		state.binaryPath = binaryPath;
		return r2;
	})();

	ctrl.inFlight = { generation: myGen, promise };
	try {
		return await promise;
	} finally {
		if (ctrl.inFlight?.promise === promise) {
			ctrl.inFlight = null;
		}
	}
}

/**
 * Returns a live R2Session for this state, transparently respawning against the same binary if
 * the previous process died or timed out. Concurrent calls share a single in-flight spawn, and
 * any spawn resolving after replacement or shutdown is closed immediately.
 */
export async function ensureR2(
	state: ReSessionState,
	spawn: SpawnR2 = R2Session.spawn,
): Promise<R2Session> {
	const ctrl = controlOf(state);
	if (ctrl.disposed) {
		throw new Error("omp-re: session has been shut down");
	}
	if (ctrl.inFlight && ctrl.inFlight.generation === ctrl.generation) {
		return ctrl.inFlight.promise;
	}
	if (state.r2 && !state.r2.isClosed) {
		return state.r2;
	}

	const binaryPath = requireBinary(state);
	const myGen = ctrl.generation;
	const prev = ctrl.inFlight?.promise;

	const promise = (async (): Promise<R2Session> => {
		if (prev) {
			await prev.catch(() => {});
		}
		if (ctrl.disposed || ctrl.generation !== myGen) {
			throw new Error("omp-re: r2 respawn superseded or shut down");
		}
		if (state.r2 && !state.r2.isClosed) {
			return state.r2;
		}
		const r2 = await spawn(resolveR2Path(), binaryPath);
		if (ctrl.disposed || ctrl.generation !== myGen) {
			r2.close();
			throw new Error("omp-re: r2 session was superseded or shut down while spawning");
		}
		if (state.r2 && state.r2 !== r2 && !state.r2.isClosed) {
			state.r2.close();
		}
		state.r2 = r2;
		return r2;
	})();

	ctrl.inFlight = { generation: myGen, promise };
	try {
		return await promise;
	} finally {
		if (ctrl.inFlight?.promise === promise) {
			ctrl.inFlight = null;
		}
	}
}
