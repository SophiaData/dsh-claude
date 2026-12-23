import { createRequire } from "node:module";
import { Service } from "@deepseek-ai/cordis";
import { Remote, bindTypertRemote } from "@deepseek-ai/dsh-typert-protocol";
import { randomUUID } from "node:crypto";
import { accessSync, constants, existsSync, realpathSync, statSync } from "node:fs";
import { extname, join } from "node:path";

/**
* Bounded terminal bytes. Do not decode and re-encode PTY frames: this can
* corrupt a multi-byte character split between frames or on ring eviction.
* The byte ring is lossless within capacity; a consumer can drop its oldest
* partial UTF-8 sequence when rendering a retained snapshot.
*/
var OutputRing = class {
	capacity;
	#bytes = Buffer.alloc(0);
	#sequence = 0;
	constructor(capacity) {
		if (!Number.isSafeInteger(capacity) || capacity < 1) throw new RangeError("Ring size must be positive");
		this.capacity = capacity;
	}
	get length() {
		return this.#bytes.length;
	}
	get sequence() {
		return this.#sequence;
	}
	append(input) {
		this.#sequence += 1;
		const next = Buffer.concat([this.#bytes, Buffer.from(input)]);
		const start = Math.max(0, next.length - this.capacity);
		this.#bytes = Buffer.from(next.subarray(start));
		return this.#sequence;
	}
	snapshot() {
		return {
			sequence: this.#sequence,
			bytes: Buffer.from(this.#bytes)
		};
	}
};

var TerminalCleanupError = class extends Error {
	code = "TERMINAL_CLEANUP_UNCONFIRMED";
	constructor(message, cause) {
		super(message, { cause });
		this.name = "TerminalCleanupError";
	}
};

/** Read config/env/argument arrays literally; no shell templates or SDK bridges. */
function presets(cfg = {}, env = process.env) {
	({ ...cfg }), cfg.presetOverride;
	return {
		claude: {
			name: "Claude",
			configKey: "claudePath",
			command: cfg.presetOverride?.claude?.command ?? cfg.probes?.claude ?? cfg.claudePath ?? env.DSH_CLAUDE_PATH ?? "claude",
			args: [...cfg.presetOverride?.claude?.args ?? []],
			resumeFlag: "--resume",
			continueFlag: "--continue",
			versionArgs: ["--version"],
			install: "在启动选项中设置 claudePath。"
		},
		codex: {
			name: "Codex",
			configKey: "codexPath",
			command: cfg.presetOverride?.codex?.command ?? cfg.probes?.codex ?? cfg.codexPath ?? env.DSH_CODEX_PATH ?? "codex",
			args: [...cfg.presetOverride?.codex?.args ?? []],
			resumeFlag: "resume",
			versionArgs: ["--version"],
			install: "在启动选项中设置 codexPath。"
		},
		agy: {
			name: "Agy",
			configKey: "agyPath",
			command: cfg.presetOverride?.agy?.command ?? cfg.probes?.agy ?? cfg.agyPath ?? env.DSH_AGY_PATH ?? "agy",
			args: [...cfg.presetOverride?.agy?.args ?? []],
			resumeFlag: "--continue",
			versionArgs: ["--version"],
			install: "在启动选项中设置 agyPath。"
		}
	};
}
/** Pass the CLI environment, but not the host's Node-JS execution switch. */
function inheritedEnv(source = process.env, override = {}, platform = process.platform) {
	const merged = {
		...source,
		...override
	}, result = {};
	if (platform !== "win32") {
		for (const entry of Object.entries(merged)) if (entry[1] !== void 0 && !/^ELECTRON_RUN_AS_NODE$/i.test(entry[0])) result[entry[0]] = entry[1];
		return result;
	}
	const keys = /* @__PURE__ */ new Map();
	const put = (key, value) => {
		const lower = key.toLowerCase(), previous = keys.get(lower);
		if (previous !== void 0) {
			delete result[previous];
			keys.delete(lower);
		}
		if (value === void 0 || lower === "electron_run_as_node") return;
		result[key] = value;
		keys.set(lower, key);
	};
	for (const entry of Object.entries(source)) put(entry[0], entry[1]);
	for (const entry of Object.entries(override)) put(entry[0], entry[1]);
	return result;
}
/** Resolve a real file. On Windows PATH launch requires an EXE/CMD/BAT,
* not a PowerShell script whose interpreter cannot be spawned as the CLI. */
function resolveExecutable(command, env = process.env, platform = process.platform, exists = existsSync) {
	if (!command.trim() || /[\r\n\0]/.test(command) || /^[a-z][a-z0-9.+_-]+:\/\//i.test(command)) return void 0;
	const ext = extname(command).toLowerCase(), windows = platform === "win32";
	if (windows && (ext === ".ps1" || ext === ".mjs" || ext === ".js")) return void 0;
	const names = windows && !ext ? [
		command + ".exe",
		command + ".cmd",
		command + ".bat"
	] : [command];
	const file = (p) => {
		try {
			if (!statSync(p).isFile()) return false;
			if (!windows) accessSync(p, constants.X_OK);
		} catch {
			return false;
		}
		return exists(p);
	};
	if (command.includes("/") || command.includes("\\")) return names.find(file);
	const key = Object.keys(env).find((k) => k.toLowerCase() === "path"), path = (key ? env[key] : "") || "";
	for (const dir of path.split(windows ? ";" : ":")) {
		if (!dir) continue;
		for (const name of names) {
			const p = join(dir.replace(/^"(.*)"$/, "$1"), name);
			if (file(p)) return p;
		}
	}
}
/** Windows batch shim arguments remain literal CMD arguments, not an SDK or pipe fallback. */
function invocation(executable, args, platform = process.platform) {
	const ext = extname(executable).toLowerCase();
	if (platform === "win32" && (ext === ".cmd" || ext === ".bat")) {
		const quoted = (s) => {
			if (/[\r\n\0%!"]|\\$/.test(s)) throw new Error("Windows批处理参数无法按字面传递，请仅配置安全的路径和参数");
			return "\"" + s + "\"";
		};
		if (/[\r\n\0%!"]/.test(executable)) throw new Error("Windows批处理入口路径无法按字面传递");
		const inner = quoted(executable) + (args.length ? " " + args.map(quoted).join(" ") : "");
		return {
			file: process.env.ComSpec || "cmd.exe",
			args: [
				"/d",
				"/v:off",
				"/s",
				"/c",
				"\"" + inner + "\""
			],
			verbatim: false,
			rawCommandLine: "/d /v:off /s /c \"" + inner + "\""
		};
	}
	return {
		file: executable,
		args: [...args]
	};
}
function launchArgs(preset, cfg, request = {}) {
	const args = [...preset.args];
	if (request.resume) args.push(preset.resumeFlag, request.resume);
	if (request.continue && preset.continueFlag) args.push(preset.continueFlag);
	return args;
}

/** Independent native PTY manager, with no Chat session or agent loop. */
const cleanupError = (message, cause, terminalId) => Object.assign(new Error(message, { cause }), {
	code: "TERMINAL_CLEANUP_UNCONFIRMED",
	...terminalId ? { terminalId } : {}
});
/** A nonzero logical ConPTY pid is a broker, not reliable termination proof. */
var NativeManagementPrototype = class {
	#sessions = /* @__PURE__ */ new Map();
	#uncertainRelease = /* @__PURE__ */ new Set();
	#teardown = /* @__PURE__ */ new WeakMap();
	adapter;
	config;
	constructor(adapter, config = {}) {
		this.config = config;
		this.adapter = adapter;
		if (!Number.isSafeInteger(config.maxSessions ?? 12) || (config.maxSessions ?? 12) < 1 || !Number.isSafeInteger(config.ringBytes ?? 262144) || (config.ringBytes ?? 262144) < 1 || !Number.isSafeInteger(config.graceMs ?? 1500) || (config.graceMs ?? 1500) < 0) throw new RangeError("invalid terminal limits");
	}
	listSessions() {
		return [...this.#sessions.values()].filter((s) => !s.retired).map((s) => this.current(s));
	}
	current(s) {
		const status = s.nativeExit ? "exited" : s.terminating || s.status === "cleaning" ? "cleaning" : s.status;
		if (!s.nativeExit && Number.isSafeInteger(s.pty.pid) && s.pty.pid > 0) s.pid = s.pty.pid;
		return {
			id: s.id,
			preset: s.preset,
			cwd: s.cwd,
			cols: s.cols,
			rows: s.rows,
			pid: s.pid,
			status,
			exitCode: s.exitCode,
			startedAt: s.startedAt
		};
	}
	getSession(id) {
		const s = this.#sessions.get(id);
		return s && !s.retired ? this.current(s) : void 0;
	}
	replay(id) {
		const s = this.require(id);
		if (this.#uncertainRelease.has(s)) throw new Error("终端会话不存在");
		return s.ring.snapshot();
	}
	/** Cleanup evidence is tracked separately from the native exit fact and viewing history. */
	hasCleanupFailure() {
		return [...this.#sessions.values()].some((s) => !s.retired && (s.nativeExit || s.status === "cleaning" || s.ctl === "cleaning" || this.#uncertainRelease.has(s)));
	}
	async createSession(req) {
		const { request, executable, cwd, env } = this.prepare(req);
		if ([...this.#sessions.values()].filter((s) => s.status !== "cleaning").length >= (this.config.maxSessions ?? 12)) throw new Error("终端会话已达上限");
		const preset = presets(this.config, env)[req.preset];
		const argv = invocation(executable, launchArgs(preset, this.config ?? {}, request), process.platform);
		const pty = this.adapter.spawn([argv.file, ...argv.args], cwd, env, req.cols, req.rows, argv.rawCommandLine);
		if (!pty || typeof pty.onData !== "function" || typeof pty.onExit !== "function" || typeof pty.kill !== "function") {
			try {
				pty?.kill();
			} catch {}
			throw new Error("PTY 未提供原生事件流");
		}
		const id = randomUUID(), pid = pty.pid;
		try {
			const actualPid = Number.isSafeInteger(pty.pid) && pty.pid > 0 ? pty.pid : pty.process?.pid;
			const s = {
				id,
				pid,
				status: "running",
				exitCode: null,
				preset: req.preset,
				cwd,
				cols: req.cols,
				rows: req.rows,
				startedAt: (/* @__PURE__ */ new Date()).toISOString(),
				pty,
				request,
				ring: new OutputRing(this.config.ringBytes ?? 262144),
				retired: false,
				terminationAttempted: false,
				ctl: "idle",
				listeners: /* @__PURE__ */ new Set(),
				actualPid: Number.isSafeInteger(actualPid) && Number(actualPid) > 0 ? Number(actualPid) : 0,
				nativeExit: false,
				exitDelivered: false
			};
			if (Number.isSafeInteger(pid) && pid > 0) s.actualPid = pid;
			this.#sessions.set(id, s);
			pty.onData((chunk) => {
				if (s.retired || s.status !== "running") return;
				const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk);
				s.ring.append(bytes);
				for (const f of s.listeners) f({
					type: "output",
					bytes
				});
			});
			const exitRegistration = pty.onExit(({ exitCode }) => {
				if (s.retired) return;
				if (!s.nativeExit) {
					s.nativeExit = true;
					s.exitCode = exitCode ?? null;
				}
				if (s.termination) return;
				s.status = "exited";
				this.notifyExit(s);
			});
			if (typeof exitRegistration !== "object" || exitRegistration === null || typeof exitRegistration.dispose !== "function") return this.current(s);
			s.releaseConnection = () => exitRegistration.dispose();
			if (s.nativeExit) {
				s.ctl = "cleaning";
				s.terminationAttempted = false;
			}
			return this.current(s);
		} catch (e) {
			const failed = this.#sessions.get(id);
			if (failed && !failed.retired && !failed.termination) {
				failed.ctl = "cleaning";
				failed.status = "cleaning";
			}
			throw cleanupError("原生事件订阅失败，未能确认终端状态", e, id);
		}
	}
	prepare(req) {
		if (![
			"claude",
			"codex",
			"agy"
		].includes(req.preset)) throw new Error("不支持的 CLI 预设");
		if (!Number.isInteger(req.cols) || !Number.isInteger(req.rows) || req.cols < 2 || req.cols > 1e3 || req.rows < 1 || req.rows > 500) throw new RangeError("终端尺寸无效");
		if (!req.cwd || req.cwd.includes("\0")) throw new Error("项目目录无效");
		let cwd;
		try {
			cwd = realpathSync(req.cwd);
			if (!statSync(cwd).isDirectory()) throw new Error("nope");
		} catch {
			throw new Error("项目目录不存在或不可访问");
		}
		const env = inheritedEnv(process.env, this.config.env);
		const builtin = presets(this.config, env)[req.preset];
		const executable = resolveExecutable(builtin.command, env);
		if (!executable) throw new Error(`未找到 ${builtin.name}，请配置 ${builtin.configKey}`);
		if (req.resume !== void 0 && (typeof req.resume !== "string" || req.resume.length > 512 || /[\u0000-\u001f\u007f]/.test(req.resume))) throw new Error("恢复会话标识无效");
		return {
			request: {
				preset: req.preset,
				cwd: req.cwd,
				cols: req.cols,
				rows: req.rows,
				...req.resume ? { resume: req.resume } : {}
			},
			executable,
			cwd,
			env
		};
	}
	require(id) {
		const s = this.#sessions.get(id);
		if (!s) throw new Error("终端会话不存在");
		return s;
	}
	notifyExit(s) {
		if (s.exitDelivered || s.retired) return;
		s.exitDelivered = true;
		for (const listener of [...s.listeners]) try {
			listener({
				type: "exit",
				exitCode: s.exitCode
			});
		} catch (error) {
			console.error("原生终端退出通知失败", error);
		}
	}
	notifyClosed(s) {
		for (const listener of [...s.listeners]) try {
			listener({
				type: "closed",
				exitCode: s.exitCode
			});
		} catch (error) {
			console.error("原生终端关闭通知失败", error);
		}
	}
	/** End observers without claiming an exit when a cleanup attempt is unconfirmed. */
	notifyUnconfirmed(s) {
		for (const listener of [...s.listeners]) try {
			listener({
				type: "unconfirmed",
				message: "未能确认原生终端已回收；请重试关闭或检查宿主进程"
			});
		} catch (error) {
			console.error("原生终端清理失败通知失败", error);
		}
	}
	/** A cleanup acknowledgement ends every waiting observation even when no
	* native exit event supplied an exit code. Do not label this as an exit. */
	retire(s) {
		if (!s.exitDelivered) {
			if (s.nativeExit) this.notifyExit(s);
			if (!s.exitDelivered) this.notifyClosed(s);
		}
		s.retired = true;
		this.#uncertainRelease.delete(s);
		s.listeners.clear();
		s.terminationAttempted = false;
		s.ctl = "exited";
		s.status = "exited";
		this.#sessions.delete(s.id);
	}
	write(id, input) {
		const s = this.require(id);
		if (s.status === "cleaning") throw new Error("终端正在清理");
		if (s.status !== "running") throw new Error("终端已退出");
		if (input.length > 262144) throw new RangeError("输入超出上限");
		if (!Buffer.from(input).equals(Buffer.from(Buffer.from(input).toString("utf8")))) throw new Error("输入不是有效 UTF8");
		if (input.length === 0) return;
		s.pty.write(Buffer.from(input).toString("utf8"));
	}
	resize(id, cols, rows) {
		const s = this.require(id);
		if (s.status === "cleaning") throw new Error("终端正在清理");
		if (s.status !== "running") throw new Error("终端已退出");
		if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 2 || cols > 1e3 || rows < 1 || rows > 500) throw new RangeError("终端尺寸无效");
		s.pty.resize(cols, rows);
		s.cols = cols;
		s.rows = rows;
	}
	subscribe(id, listener) {
		const s = this.require(id);
		if (s.status === "cleaning") throw new Error("终端正在清理");
		s.listeners.add(listener);
		return () => {
			s.listeners.delete(listener);
		};
	}
	/** All explicit cleanup intents share one manager-owned operation. The fact
	* that a native exit was observed selects verification; it never starts a
	* second termination. A failed attempt can only be retried by verification. */
	async closeSession(id) {
		return await this.cleanup(this.require(id), true);
	}
	/** Verify a reported normal exit or a termination whose acknowledgement is
	* unknown. This never invokes the kill path, including for a reused PID. */
	releaseExited(id) {
		try {
			return this.cleanup(this.require(id), false);
		} catch (error) {
			return Promise.reject(error);
		}
	}
	cleanup(s, allowTerminate) {
		if (s.retired) return Promise.reject(cleanupError("该终端已确认回收"));
		if (s.termination) return s.termination;
		if (s.nativeExit || s.terminationAttempted || this.#uncertainRelease.has(s)) return this.verifyCleanup(s);
		if (!allowTerminate) return Promise.reject(cleanupError("尚未观察到原生退出，不能确认释放"));
		return this.terminateOwned(s);
	}
	terminateOwned(s) {
		s.terminationAttempted = true;
		s.ctl = "cleaning";
		s.terminating = true;
		s.status = "cleaning";
		let resolvePending, rejectPending;
		const pending = new Promise((resolve, reject) => {
			resolvePending = resolve;
			rejectPending = reject;
		});
		pending.catch(() => {});
		s.termination = pending;
		(async () => {
			try {
				if (s.nativeExit) throw cleanupError("退出状态改变，已取消终止并等待显式核实回收");
				await this.adapter.terminate(s.pty, this.config.graceMs ?? 1500);
				const code = s.exitCode;
				this.retire(s);
				resolvePending(code);
			} catch (e) {
				const failure = e instanceof TerminalCleanupError ? e : cleanupError("未能确认原生进程退出", e);
				if (!this.#teardown.has(failure)) this.#teardown.set(failure, {
					session: s,
					kind: "terminate"
				});
				s.ctl = "cleaning";
				s.status = "cleaning";
				if (s.nativeExit && !s.exitDelivered) {
					s.status = "exited";
					this.notifyExit(s);
				} else if (!s.nativeExit) this.notifyUnconfirmed(s);
				rejectPending(failure);
			} finally {
				if (s.termination === pending) s.termination = void 0;
				s.terminating = false;
			}
		})();
		return pending;
	}
	verifyCleanup(s) {
		s.terminating = true;
		this.#uncertainRelease.delete(s);
		let resolvePending, rejectPending;
		const pending = new Promise((resolve, reject) => {
			resolvePending = resolve;
			rejectPending = reject;
		});
		pending.catch(() => {});
		s.termination = pending;
		(async () => {
			try {
				if (typeof this.config.releaseExited !== "function") throw cleanupError("未提供已退出终端的原生回收确认器");
				await this.config.releaseExited(s.id, s.pid, s.pty);
				try {
					const cleanup = s.releaseConnection;
					if (cleanup) {
						cleanup();
						s.releaseConnection = void 0;
					}
				} catch (error) {
					const failure = cleanupError("退出监听回收未确认", error);
					s.ctl = "cleaning";
					s.status = "cleaning";
					s.terminationAttempted = true;
					this.#teardown.set(failure, {
						session: s,
						kind: "release-listener"
					});
					throw failure;
				}
				const code = s.exitCode;
				this.retire(s);
				resolvePending(code);
			} catch (error) {
				const failure = error instanceof TerminalCleanupError && this.#teardown.has(error) ? error : cleanupError("尚未确认已退出终端的回收", error);
				if (!this.#teardown.has(failure)) this.#teardown.set(failure, {
					session: s,
					kind: "native-exit"
				});
				this.#uncertainRelease.add(s);
				s.ctl = "cleaning";
				s.status = "cleaning";
				if (s.nativeExit && !s.exitDelivered) {
					s.status = "exited";
					this.notifyExit(s);
				} else if (!s.nativeExit) this.notifyUnconfirmed(s);
				rejectPending(failure);
			} finally {
				if (s.termination === pending) s.termination = void 0;
				s.terminating = false;
			}
		})();
		return pending;
	}
	async restartSession(id) {
		const s = this.require(id);
		if (s.nativeExit) throw cleanupError("普通退出后使用 releaseExited 核实回收，不可绕过");
		if (s.status === "cleaning" || s.termination || this.#uncertainRelease.has(s)) throw new Error("终端仍在清理");
		const req = s.request;
		await this.closeSession(id);
		return this.createSession(req);
	}
	async dispose() {
		const errors = [];
		const ids = [...this.#sessions.keys()];
		for (const id of ids) {
			if (!this.#sessions.has(id)) continue;
			try {
				await this.closeSession(id);
			} catch (e) {
				errors.push(e);
			}
		}
		if (errors.length) throw cleanupError("仍有未确认退出或清理中的原生进程", errors);
	}
};

var __runInitializers = void 0 && (void 0).__runInitializers || function(thisArg, initializers, value) {
	var useValue = arguments.length > 2;
	for (var i = 0; i < initializers.length; i++) value = useValue ? initializers[i].call(thisArg, value) : initializers[i].call(thisArg);
	return useValue ? value : void 0;
};
var __esDecorate = void 0 && (void 0).__esDecorate || function(ctor, descriptorIn, decorators, contextIn, initializers, extraInitializers) {
	function accept(f) {
		if (f !== void 0 && typeof f !== "function") throw new TypeError("Function expected");
		return f;
	}
	var kind = contextIn.kind, key = kind === "getter" ? "get" : kind === "setter" ? "set" : "value";
	var target = !descriptorIn && ctor ? contextIn["static"] ? ctor : ctor.prototype : null;
	var descriptor = descriptorIn || (target ? Object.getOwnPropertyDescriptor(target, contextIn.name) : {});
	var _, done = false;
	for (var i = decorators.length - 1; i >= 0; i--) {
		var context = {};
		for (var p in contextIn) context[p] = p === "access" ? {} : contextIn[p];
		for (var p in contextIn.access) context.access[p] = contextIn.access[p];
		context.addInitializer = function(f) {
			if (done) throw new TypeError("Cannot add initializers after decoration has completed");
			extraInitializers.push(accept(f || null));
		};
		var result = (0, decorators[i])(kind === "accessor" ? {
			get: descriptor.get,
			set: descriptor.set
		} : descriptor[key], context);
		if (kind === "accessor") {
			if (result === void 0) continue;
			if (result === null || typeof result !== "object") throw new TypeError("Object expected");
			if (_ = accept(result.get)) descriptor.get = _;
			if (_ = accept(result.set)) descriptor.set = _;
			if (_ = accept(result.init)) initializers.unshift(_);
		} else if (_ = accept(result)) {
			if (kind === "field") initializers.unshift(_);
			else descriptor[key] = _;
		}
	}
	if (target) Object.defineProperty(target, contextIn.name, descriptor);
	done = true;
};
/** Attach at most one native terminal to an existing live host Session.
*  The managing PTY is separate from the Agent: closing the terminal never
*  disposes the Session or deposits terminal keystrokes into a model prompt. */
let NativeTerminalService = (() => {
	let _classSuper = Service;
	let _instanceExtraInitializers = [];
	let _list_decorators;
	let _launch_decorators;
	let _input_decorators;
	let _resize_decorators;
	let _stream_decorators;
	let _close_decorators;
	return class NativeTerminalService extends _classSuper {
		static {
			const _metadata = typeof Symbol === "function" && Symbol.metadata ? Object.create(_classSuper[Symbol.metadata] ?? null) : void 0;
			_list_decorators = [Remote("list")];
			_launch_decorators = [Remote("launch")];
			_input_decorators = [Remote("input")];
			_resize_decorators = [Remote("resize")];
			_stream_decorators = [Remote({
				name: "stream",
				mode: "stream"
			})];
			_close_decorators = [Remote("close")];
			__esDecorate(this, null, _list_decorators, {
				kind: "method",
				name: "list",
				static: false,
				private: false,
				access: {
					has: (obj) => "list" in obj,
					get: (obj) => obj.list
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _launch_decorators, {
				kind: "method",
				name: "launch",
				static: false,
				private: false,
				access: {
					has: (obj) => "launch" in obj,
					get: (obj) => obj.launch
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _input_decorators, {
				kind: "method",
				name: "input",
				static: false,
				private: false,
				access: {
					has: (obj) => "input" in obj,
					get: (obj) => obj.input
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _resize_decorators, {
				kind: "method",
				name: "resize",
				static: false,
				private: false,
				access: {
					has: (obj) => "resize" in obj,
					get: (obj) => obj.resize
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _stream_decorators, {
				kind: "method",
				name: "stream",
				static: false,
				private: false,
				access: {
					has: (obj) => "stream" in obj,
					get: (obj) => obj.stream
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _close_decorators, {
				kind: "method",
				name: "close",
				static: false,
				private: false,
				access: {
					has: (obj) => "close" in obj,
					get: (obj) => obj.close
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			if (_metadata) Object.defineProperty(this, Symbol.metadata, {
				enumerable: true,
				configurable: true,
				writable: true,
				value: _metadata
			});
		}
		static inject = ["agents", "typert"];
		typertRemote = __runInitializers(this, _instanceExtraInitializers);
		terminals;
		owners = /* @__PURE__ */ new Map();
		connected = /* @__PURE__ */ new Set();
		claims = /* @__PURE__ */ new Set();
		constructor(ctx, config = {}) {
			super(ctx, "nativeTerminals");
			const { backend, releaseExited, ...limits } = config;
			const unavailable = {
				spawn() {
					throw new Error("原生终端缺少部署的原生适配器");
				},
				async terminate() {
					throw new Error("原生终端缺少部署的原生适配器");
				}
			};
			this.terminals = new NativeManagementPrototype(backend ?? unavailable, {
				...limits,
				releaseExited
			});
			ctx.effect(() => () => {
				for (const id of this.connected) this.terminals.subscribe(id, () => {})();
				this.connected.clear();
			});
			this.typertRemote = bindTypertRemote(this, "nativeTerminals", { namespace: "nativeTerminals" });
			ctx.effect(() => () => this.terminals.dispose(), "native terminal process cleanup");
			ctx.on("agent/disposed", ({ agent }) => {
				const owned = this.owners.get(agent.id);
				if (!owned || owned.agent !== agent) return;
				if (ctx.agents.get(agent.id) !== void 0) return;
				const stop = async () => {
					await this.terminals.closeSession(owned.id);
					if (this.owners.get(agent.id) === owned && !this.terminals.getSession(owned.id)) {
						this.owners.delete(agent.id);
						this.connected.delete(owned.id);
					}
				};
				stop().catch((error) => console.error("原生终端在会话退出后未能确认回收，保留记录", error));
			});
		}
		liveOwner(request) {
			if (typeof request.sessionId !== "string" || typeof request.id !== "string") throw new Error("终端会话标识无效");
			const owned = this.owners.get(request.sessionId);
			if (!owned || owned.id !== request.id) throw new Error("终端不属于当前会话");
			if (this.ctx.agents.get(request.sessionId) !== owned.agent) throw new Error("终端不属于当前实时会话");
			return {
				agent: owned.agent,
				pid: request.sessionId
			};
		}
		list(request) {
			request ??= {};
			if (request.sessionId !== void 0 && typeof request.sessionId !== "string") throw new Error("会话标识无效");
			if (request?.sessionId !== void 0) {
				const agent = this.ctx.agents.get(request.sessionId);
				if (!agent) throw new Error("当前会话不存在");
				const owned = this.owners.get(agent.id);
				if (owned && owned.agent !== agent) throw new Error("旧终端仍关联此会话标识；请在原真实会话中完成回收");
				const id = owned?.id;
				const row = id ? this.terminals.getSession(id) : void 0;
				return row ? [{
					...row,
					terminalId: row.id,
					sessionId: agent.id
				}] : [];
			}
			const ownerByTerminal = /* @__PURE__ */ new Map();
			for (const [sessionId, owned] of this.owners) ownerByTerminal.set(owned.id, sessionId);
			return this.terminals.listSessions().flatMap((row) => {
				const sessionId = ownerByTerminal.get(row.id);
				return sessionId === void 0 ? [] : [{
					...row,
					terminalId: row.id,
					sessionId
				}];
			});
		}
		async launch(request) {
			const agent = this.ctx.agents.get(request.sessionId);
			if (!agent) throw new Error("原生终端必须关联当前存在的真实 Host 会话");
			const existing = this.owners.get(agent.id);
			if (existing) throw new Error(existing.agent === agent ? "此会话已关联一个原生终端，请先关闭原终端" : "旧会话的终端尚需确认回收");
			const cwd = agent.session?.["header"]?.cwd;
			if (typeof cwd !== "string") throw new Error("会话尚未指定项目目录，不能启动CLI");
			if (request.preset !== "claude" && request.preset !== "codex" && request.preset !== "agy") throw new Error("请选择 Claude / Codex / Agy");
			if (!Number.isInteger(request.cols) || !Number.isInteger(request.rows) || request.cols < 1 || request.rows < 1 || request.cols > 4096 || request.rows > 4096) throw new Error("终端尺寸无效");
			if (this.claims.has(agent.id)) throw new Error("该会话的终端正在启动，请等待当前请求结果");
			this.claims.add(agent.id);
			try {
				let row;
				try {
					row = await this.terminals.createSession({
						preset: request.preset,
						cwd,
						cols: request.cols,
						rows: request.rows
					});
				} catch (error) {
					const failure = error;
					const failedId = failure?.code === "TERMINAL_CLEANUP_UNCONFIRMED" && typeof failure.terminalId === "string" ? failure.terminalId : void 0;
					const failed = failedId ? this.terminals.getSession(failedId) : void 0;
					if (!failedId || !failed || this.owners.has(agent.id)) throw error;
					this.owners.set(agent.id, {
						id: failedId,
						agent
					});
					throw error;
				}
				if (!row) throw new Error("宿主没有返回原生终端记录");
				const owned = {
					id: row.id,
					agent
				};
				this.owners.set(agent.id, owned);
				const state = this.terminals.getSession(row.id);
				if (!state) throw new Error("终端已创建但无法读取进程状态，保留记录等待确认");
				if (state.status !== "running") throw new Error("原生终端已退出或正在等待清理确认，暂不能输入");
				this.terminals.subscribe(row.id, () => {});
				this.connected.add(row.id);
				return {
					sessionId: agent.id,
					terminal: {
						...state,
						terminalId: state.id,
						sessionId: agent.id
					}
				};
			} finally {
				this.claims.delete(agent.id);
			}
		}
		input(request) {
			if (typeof request.text !== "string") throw new Error("终端输入无效");
			this.liveOwner(request);
			this.terminals.write(request.id, Buffer.from(request.text, "utf8"));
		}
		resize(request) {
			if (!Number.isInteger(request.cols) || !Number.isInteger(request.rows) || request.cols < 2 || request.cols > 1e3 || request.rows < 1 || request.rows > 500) throw new Error("终端尺寸无效");
			this.liveOwner(request);
			this.terminals.resize(request.id, request.cols, request.rows);
		}
		async *stream(request) {
			const signal = this.ctx.invocation?.signal;
			const id = request.id;
			this.liveOwner(request);
			let queue = [];
			let queuedBytes = 0;
			let overflow = false;
			let terminalQueued = false;
			let wake;
			let onAbort;
			let closed = false;
			let detach;
			const budget = Math.max(262144, this.terminals.config.ringBytes ?? 262144) + 65536;
			const terminal = (item) => item.type === "exit" || item.type === "closed" || item.type === "unconfirmed";
			const send = (item, bytes = 0) => {
				if (closed || overflow || terminalQueued) return;
				if (queuedBytes + bytes > budget) {
					overflow = true;
					const abort = wake;
					wake = void 0;
					abort?.();
					return;
				}
				queue.push({
					item,
					bytes
				});
				queuedBytes += bytes;
				if (terminal(item)) terminalQueued = true;
				const resume = wake;
				wake = void 0;
				resume?.();
			};
			try {
				const history = this.terminals.replay(id).bytes;
				const opening = this.terminals.getSession(id);
				if (!opening) throw new Error("当前原生终端不存在");
				queue.push({
					item: {
						type: "ready",
						id,
						snapshotBytes: history.length
					},
					bytes: 0
				});
				if (history.length) send({
					type: "chunk",
					id,
					b64: Buffer.from(history).toString("base64")
				}, history.length);
				if (opening.status === "exited") send({
					type: "exit",
					id,
					exitCode: opening.exitCode
				});
				else if (opening.status === "cleaning") throw new Error("终端正在清理，不能订阅新的终端事件");
				else detach = this.terminals.subscribe(id, (event) => {
					if (event.type === "output") send({
						type: "chunk",
						id,
						b64: Buffer.from(event.bytes).toString("base64")
					}, event.bytes.byteLength);
					else if (event.type === "exit") send({
						type: "exit",
						id,
						exitCode: event.exitCode
					});
					else if (event.type === "closed") send({
						type: "closed",
						id,
						exitCode: event.exitCode
					});
					else send({
						type: "unconfirmed",
						id,
						message: event.message
					});
				});
				for (;;) {
					if (closed || signal?.aborted) return;
					if (overflow) throw new Error("原生终端输出积压超出上限，请重新打开终端观察");
					while (queue.length) {
						if (overflow) throw new Error("原生终端输出积压超出上限，请重新打开终端观察");
						if (closed || signal?.aborted) return;
						const { item, bytes } = queue.shift();
						queuedBytes -= bytes;
						yield item;
						if (closed || signal?.aborted) return;
						if (overflow) throw new Error("原生终端输出积压超出上限，请重新打开终端观察");
						if (terminal(item)) return;
					}
					if (overflow) throw new Error("原生终端输出积压超出上限，请重新打开终端观察");
					if (terminalQueued) return;
					if (closed || signal?.aborted) return;
					await new Promise((resolve) => {
						let settled = false;
						const finish = () => {
							if (!settled) {
								settled = true;
								resolve();
							}
						};
						wake = () => {
							wake = void 0;
							finish();
						};
						onAbort = () => {
							wake = void 0;
							finish();
						};
						signal?.addEventListener("abort", onAbort, { once: true });
						if (signal?.aborted) onAbort();
					}).finally(() => {
						if (signal && onAbort) signal.removeEventListener("abort", onAbort);
						wake = void 0;
						onAbort = void 0;
					});
				}
			} finally {
				closed = true;
				detach?.();
				wake?.();
				if (signal && onAbort) signal.removeEventListener("abort", onAbort);
				queue = [];
				queuedBytes = 0;
			}
		}
		async close(request) {
			this.liveOwner(request);
			const owner = this.owners.get(request.sessionId);
			if (!owner || !this.terminals.getSession(request.id)) throw new Error("当前原生终端不存在");
			const exitCode = await this.terminals.closeSession(request.id);
			if (this.terminals.getSession(request.id)) throw new Error("宿主尚未确认终端回收");
			if (this.owners.get(request.sessionId) === owner) this.owners.delete(request.sessionId);
			this.connected.delete(request.id);
			return { exitCode };
		}
	};
})();

const defaultProbe = (pid, signal) => process.kill(pid, signal);
/** Only an explicit OS "no such process" answer means absent. Permission
* denial means it still exists; any other error cannot prove either state. */
function isProcessPresent(pid, probe = defaultProbe) {
	if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) throw new Error("原生 PTY 缺少可确认的外部 PID");
	try {
		probe(pid, 0);
		return true;
	} catch (cause) {
		const code = cause?.code;
		if (code === "ESRCH") return false;
		if (code === "EPERM") return true;
		throw new Error("无法确认原生进程是否已退出", { cause });
	}
}
/** Check every public numeric identity exposed by the owned terminal. Do not
* inspect private node-pty fields or infer a descendant tree from these IDs. */
function trackedProcessIds(p, primary) {
	const candidates = [
		primary,
		p.pid,
		p.process?.pid
	];
	const ids = [...new Set(candidates.filter((id) => Number.isSafeInteger(id) && Number(id) > 0 && id !== process.pid))];
	if (!ids.length) throw new Error("原生 PTY 缺少可确认的公开 PID");
	return ids;
}
async function waitProcessesAbsent(pids, grace, probe = defaultProbe) {
	if (!Number.isFinite(grace) || grace < 0) throw new Error("清理等待时间无效");
	const ids = [...new Set(pids)];
	if (!ids.length) throw new Error("原生 PTY 缺少可确认的公开 PID");
	const deadline = Date.now() + grace;
	const wait = Math.max(5, Math.min(25, grace));
	for (;;) {
		let present = false;
		for (const pid of ids) if (isProcessPresent(pid, probe)) {
			present = true;
			break;
		}
		if (!present) return;
		if (Date.now() >= deadline) throw new Error("原生 PTY 尚未确认退出");
		await new Promise((r) => setTimeout(r, wait));
	}
}

const NATIVE_TERMINAL_PRESETS = Object.freeze([
	{
		id: "native-cli-claude",
		name: "Claude · 原生终端（实验）",
		order: 60,
		plugins: [],
		description: "终端预览，不是 DSH Agent 后端：在会话主区显示本机 Claude CLI 的真实终端。不提供 DSH 工具、模型路由、共享历史或审批审计。"
	},
	{
		id: "native-cli-codex",
		name: "Codex · 原生终端（实验）",
		order: 61,
		plugins: [],
		description: "终端预览，不是 DSH Agent 后端：在会话主区显示本机 Codex CLI 的真实终端。不提供 DSH 工具、模型路由、共享历史或审批审计。"
	},
	{
		id: "native-cli-agy",
		name: "Agy · 原生终端（实验）",
		order: 62,
		plugins: [],
		description: "终端预览，不是 DSH Agent 后端：在会话主区显示本机 Agy CLI 的真实终端。不提供 DSH 工具、模型路由、共享历史或审批审计。"
	}
]);
/** Build registration choices from executables resolved by the Host, never from a guessed name. */
function availablePreviewPresetIds(executables) {
	return new Set(NATIVE_TERMINAL_PRESETS.filter((definition) => {
		const executable = executables[definition.id.slice(11)];
		return typeof executable === "string" && executable.trim().length > 0;
	}).map((definition) => definition.id));
}
/** The roster and the launch path must resolve the same merged environment. */
function resolvedPreviewPresetIds(config, sourceEnv = process.env, platform = process.platform) {
	const env = inheritedEnv(sourceEnv, config.env, platform);
	const cli = presets(config, env);
	const resolved = {};
	for (const id of [
		"claude",
		"codex",
		"agy"
	]) {
		const executable = resolveExecutable(cli[id].command, env, platform);
		if (executable !== void 0) resolved[id] = executable;
	}
	return availablePreviewPresetIds(resolved);
}
/**
* Register the roster as one all-or-nothing operation. On a partial failure,
* already accepted definitions are disposed in reverse order. Unloading the
* returned disposer likewise withdraws all of this package's declarations.
*/
async function registerNativeTerminalPresets(registry, availableIds) {
	if (typeof registry?.register !== "function") throw new TypeError("官方 Agent 预设注册接口不可用");
	const available = new Set(availableIds);
	const releases = [];
	const releaseAll = async () => {
		const failures = [];
		for (const release of releases.reverse()) try {
			await release();
		} catch (error) {
			failures.push(error);
		}
		releases.length = 0;
		if (failures.length > 0) throw new AggregateError(failures, "原生终端预览预设未能全部注销");
	};
	try {
		for (const definition of NATIVE_TERMINAL_PRESETS.filter((item) => available.has(item.id))) {
			const release = await registry.register({
				id: definition.id,
				name: definition.name,
				description: definition.description,
				order: definition.order,
				plugins: []
			});
			if (typeof release !== "function") throw new TypeError(`官方预设 ${definition.id} 未返回注销句柄`);
			releases.push(release);
		}
	} catch (error) {
		try {
			await releaseAll();
		} catch (cleanupError) {
			throw new AggregateError([error, cleanupError], "注册原生终端预览预设失败且清理未完成");
		}
		throw error;
	}
	let disposed = false;
	return async () => {
		if (disposed) return;
		disposed = true;
		await releaseAll();
	};
}
/** Bind the roster to the plugin's cleanup effect, without importing the PTY service. */
async function mountNativePresetRoster(ctx, availableIds) {
	await ctx.effect(() => registerNativeTerminalPresets(ctx.agentPresets, availableIds), "native-cli: experimental official terminal preview presets");
}

/** Experimental bundle entry. Native terminals are opt-in and do not replace the Chat route. */
/** The default confirmation checks every public numeric PID on the original
* owned PTY handle. It does not claim ports or an arbitrary descendant tree. */
async function waitNativeProcessesAbsent(pty, pid, graceMs) {
	await waitProcessesAbsent(trackedProcessIds(pty, pid), graceMs);
}
function loadNativeAdapter() {
	if (process.platform !== "win32") throw new Error("当前平台的交互适配尚未验证");
	const pty = createRequire(import.meta.url)("node-pty");
	if (typeof pty?.fork !== "function") throw new Error("原生 PTY 绑定缺失，不能装载交互适配");
	return {
		spawn(argv, cwd, env, cols, rows, rawCommandLine) {
			return pty.fork(argv[0], rawCommandLine ?? argv.slice(1), {
				name: "xterm-256color",
				cols,
				rows,
				cwd,
				env,
				useConptyDll: false
			});
		},
		async terminate(p, graceMs) {
			const pid = Number(p?.pid);
			if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("原生 PTY 缺少可确认的公开 PID");
			if (typeof p?.kill !== "function") throw new Error("原生 PTY 缺少公开的终止控制");
			try {
				p.kill();
			} catch (cause) {
				throw new Error("原生 PTY 终止调用失败", { cause });
			}
			await waitNativeProcessesAbsent(p, pid, graceMs);
		}
	};
}
const inject = [
	"agents",
	"agentPresets",
	"typert"
];
async function apply(ctx, config = {}) {
	const { backend, releaseExited, ...limits } = config;
	const previewIds = resolvedPreviewPresetIds(config);
	const graceMs = limits.graceMs ?? 1500;
	ctx.plugin(NativeTerminalService, {
		...limits,
		graceMs,
		backend: backend ?? loadNativeAdapter(),
		releaseExited: releaseExited ?? (async (_id, pid, pty) => {
			await waitNativeProcessesAbsent(pty, pid, graceMs);
		})
	});
	await mountNativePresetRoster(ctx, previewIds);
}

export { apply, inject, loadNativeAdapter, waitNativeProcessesAbsent };