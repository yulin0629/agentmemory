#!/usr/bin/env node
import { execFileSync, execSync } from "node:child_process";
import { closeSync, constants, fstatSync, openSync, readFileSync, readSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { homedir, hostname } from "node:os";
import { createHash } from "node:crypto";
import { REST_URL, authHeaders, captureObservation, isDrainChild, runDrainChild, withEventId } from "./_capture.mjs";
//#region src/hooks/_project.ts
/** Selective memory identity is separate from legacy human-readable project labels. */
function resolveContextProjectId(cwd) {
	const hash = (value) => `project:${createHash("sha256").update(value).digest("hex")}`;
	const explicit = process.env["AGENTMEMORY_CONTEXT_PROJECT"]?.trim();
	if (explicit) return hash(`explicit:${explicit}`);
	const git = (args) => execFileSync("git", args, {
		cwd,
		stdio: [
			"ignore",
			"pipe",
			"ignore"
		],
		timeout: 500,
		encoding: "utf8"
	}).trim();
	try {
		const remote = git([
			"remote",
			"get-url",
			"origin"
		]);
		const scp = /^[A-Za-z]:[\\/]/.test(remote) || remote.includes("::") ? null : /^(?:[^@/:]+@)?([^/:]+):(.+)$/.exec(remote);
		const url = new URL(remote.includes("://") ? remote : scp ? `ssh://${scp[1]}/${scp[2]}` : "file:///unshared");
		if ([
			"https:",
			"http:",
			"ssh:"
		].includes(url.protocol) && url.hostname) {
			const port = url.protocol === "ssh:" && url.port === "22" ? "" : url.port;
			const path = url.pathname.replace(/\/$/, "").replace(/\.git$/, "");
			return hash(`remote:${url.hostname.toLowerCase()}${port ? `:${port}` : ""}${path}`);
		}
	} catch {}
	let path = cwd;
	try {
		path = resolve(cwd, git(["rev-parse", "--git-common-dir"]));
	} catch {}
	try {
		path = realpathSync(path);
	} catch {
		path = resolve(path);
	}
	return hash(`local:${hostname()}:${path}`);
}
function resolveProject(cwd) {
	const explicit = process.env["AGENTMEMORY_PROJECT_NAME"];
	if (explicit && explicit.trim()) return explicit.trim();
	const dir = cwd && cwd.trim() ? cwd : process.cwd();
	try {
		const [top, gitDir, commonDir] = execSync("git rev-parse --show-toplevel --git-dir --git-common-dir", {
			cwd: dir,
			stdio: [
				"ignore",
				"pipe",
				"ignore"
			],
			timeout: 500
		}).toString().trim().split(/\r?\n/);
		if (top) return basename(repositoryRoot(dir, top, gitDir, commonDir));
	} catch {}
	return basename(dir);
}
function repositoryRoot(dir, top, gitDir, commonDir) {
	if (!gitDir || !commonDir) return top;
	const physical = realpathSync(dir);
	const common = resolve(physical, commonDir);
	if (resolve(physical, gitDir) === common || basename(common) !== ".git") return top;
	return dirname(common);
}
function hookCwd(data) {
	if (!data || typeof data !== "object") return void 0;
	if (typeof data.cwd === "string" && data.cwd.trim()) return data.cwd;
	const roots = data.workspace_roots;
	if (Array.isArray(roots)) {
		for (const root of roots) if (typeof root === "string" && root.trim()) return root;
	}
	const projectDir = process.env["DEVIN_PROJECT_DIR"] || process.env["CLAUDE_PROJECT_DIR"];
	if (projectDir && projectDir.trim()) return projectDir;
}
//#endregion
//#region src/functions/privacy.ts
const PRIVATE_TAG_TOKEN_RE = /<private(?=\s|>)[^>]*>|<\/private\s*>/gi;
function redactPrivateBlocks(input) {
	const tokens = new RegExp(PRIVATE_TAG_TOKEN_RE.source, PRIVATE_TAG_TOKEN_RE.flags);
	let out = "";
	let cursor = 0;
	let depth = 0;
	for (let match = tokens.exec(input); match; match = tokens.exec(input)) {
		const closing = match[0].startsWith("</");
		if (depth === 0) {
			if (closing) continue;
			out += input.slice(cursor, match.index);
			depth = 1;
		} else if (closing) {
			depth -= 1;
			if (depth === 0) {
				out += "[REDACTED]";
				cursor = match.index + match[0].length;
			}
		} else depth += 1;
	}
	if (depth > 0) return `${out}[REDACTED]`;
	return out + input.slice(cursor);
}
const SECRET_PATTERN_SOURCES = [
	/(?:api[_-]?key|secret|token|password|credential|auth)[\s]*[=:]\s*["']?[A-Za-z0-9_\-/.+]{20,}["']?/gi,
	/Bearer\s+[A-Za-z0-9._~\-+/=]{20,}/gi,
	/(?<![\p{L}\p{N}\p{M}_])sk-proj-[A-Za-z0-9\-_]{20,}/gu,
	/(?<![\p{L}\p{N}\p{M}_])(?:sk|pk|rk|ak)-[A-Za-z0-9][A-Za-z0-9\-_]{19,}/gu,
	/(?<![\p{L}\p{N}\p{M}_])sk-ant-[A-Za-z0-9\-_]{20,}/gu,
	/gh[pus]_[A-Za-z0-9]{36,}/g,
	/github_pat_[A-Za-z0-9_]{22,}/g,
	/xoxb-[A-Za-z0-9\-]+/g,
	/AKIA[0-9A-Z]{16}/g,
	/AIza[A-Za-z0-9\-_]{35}/g,
	/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
	/npm_[A-Za-z0-9]{36}/g,
	/glpat-[A-Za-z0-9\-_]{20,}/g,
	/dop_v1_[A-Za-z0-9]{64}/g
];
const PRIVATE_KEY_BLOCK_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g;
const URL_CREDENTIALS_RE = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#@:"'<>]*:[^\s/?#@"'<>]+@/gi;
function stripPrivateData(input) {
	return stripSecrets(redactPrivateBlocks(input));
}
function stripSecrets(input) {
	let result = input.replace(new RegExp(PRIVATE_KEY_BLOCK_RE.source, PRIVATE_KEY_BLOCK_RE.flags), "[REDACTED_SECRET]");
	result = result.replace(new RegExp(URL_CREDENTIALS_RE.source, URL_CREDENTIALS_RE.flags), "$1[REDACTED_SECRET]@");
	for (const source of SECRET_PATTERN_SOURCES) {
		const pattern = new RegExp(source.source, source.flags);
		result = result.replace(pattern, "[REDACTED_SECRET]");
	}
	return result;
}
//#endregion
//#region src/hooks/_previous-context.ts
/** Only same-session dialogue is eligible; tool results and reasoning are excluded. */
function previousContext(path, sessionId, prompt) {
	if (typeof path !== "string" || !path.endsWith(".jsonl") || sessionId === "unknown") return "";
	let fd;
	try {
		fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
		const stat = fstatSync(fd);
		if (!stat.isFile()) return "";
		const head = Buffer.alloc(Math.min(stat.size, 8192));
		readSync(fd, head, 0, head.length, 0);
		let codexSession = false;
		try {
			const meta = JSON.parse(head.toString("utf8").split("\n")[0]);
			if (meta.type === "session_meta") {
				if (meta.payload?.id !== sessionId) return "";
				codexSession = true;
			}
		} catch {}
		const tail = Buffer.alloc(Math.min(stat.size, 65536));
		const offset = stat.size - tail.length;
		readSync(fd, tail, 0, tail.length, offset);
		const lines = tail.toString("utf8").split("\n");
		if (offset > 0) lines.shift();
		const messages = [];
		for (const line of lines) {
			let row;
			try {
				row = JSON.parse(line);
			} catch {
				continue;
			}
			const message = codexSession ? row.type === "response_item" && row.payload?.type === "message" ? row.payload : null : row.sessionId === sessionId && ["user", "assistant"].includes(row.type) ? row.message : null;
			if (!message || !["user", "assistant"].includes(message.role)) continue;
			const text = typeof message.content === "string" ? message.content : Array.isArray(message.content) ? message.content.filter((block) => [
				"text",
				"input_text",
				"output_text"
			].includes(block.type ?? "") && typeof block.text === "string").map((block) => block.text).join("\n") : "";
			if (text.trim()) messages.push({
				role: message.role,
				text: stripPrivateData(text)
			});
		}
		const last = messages.at(-1);
		if (last?.role === "user" && last.text.trim() === stripPrivateData(prompt).trim()) messages.pop();
		const selected = [];
		for (const message of messages.slice(-4).reverse()) {
			if (JSON.stringify([message, ...selected]).length > 8e3) break;
			selected.unshift(message);
		}
		return selected.length ? JSON.stringify(selected) : "";
	} catch {
		return "";
	} finally {
		if (fd !== void 0) closeSync(fd);
	}
}
//#endregion
//#region src/hooks/_recall-delivered.ts
const HEADER = "[Verified background relevant to this request]";
const MARKER = / \[memory: ([^\]\s]{1,200})\]$/gm;
const MAX_IDS = 100;
const MAX_SCAN = 8 << 20;
/**
* The marker is what lets a later prompt see, in the transcript itself, that the note reached the model.
* Only lessons get one: their id changes with their text, while a catalog rule can have more parts or a
* later revision under the same id.
*/
function renderKnowledge(spans) {
	return `${HEADER}\n${spans.map(({ text, knowledgeId }) => `- ${text.replaceAll("[memory: ", "[memory ")}${typeof knowledgeId === "string" && /^lesson:[^\]\s]{1,190}$/.test(knowledgeId) ? ` [memory: ${knowledgeId}]` : ""}`).join("\n")}`;
}
function collect(content, ids) {
	for (const part of Array.isArray(content) ? content : [content]) {
		const text = typeof part === "string" ? part : typeof part?.text === "string" ? part.text : "";
		const start = text.indexOf(HEADER);
		if (start >= 0) for (const match of text.slice(start).matchAll(MARKER)) ids.add(match[1]);
	}
}
function* rowsNewestFirst(fd, size) {
	const buffer = Buffer.alloc(Math.min(size, MAX_SCAN));
	readSync(fd, buffer, 0, buffer.length, size - buffer.length);
	let end = buffer.length;
	while (end > 0) {
		const newline = buffer.lastIndexOf(10, end - 1);
		if (newline < 0 && buffer.length < size) return;
		const line = buffer.toString("utf8", newline + 1, end).trim();
		end = newline;
		if (line) yield JSON.parse(line);
	}
}
function fromClaude(rows, sessionId, ids) {
	let expected;
	for (const row of rows) {
		if (typeof row.uuid !== "string" || row.isSidechain === true) continue;
		if (expected !== void 0 && row.uuid !== expected) continue;
		if (row.sessionId !== sessionId || row.subtype === "compact_boundary") return;
		if (row.attachment?.type === "hook_additional_context") collect(row.attachment.content, ids);
		if (typeof row.parentUuid !== "string") return;
		expected = row.parentUuid;
	}
}
function fromCodex(rows, ids) {
	for (const row of rows) {
		if (/compact|rolled_back/i.test(`${row.type} ${row.payload?.type}`)) return;
		if (row.type === "response_item" && row.payload?.type === "message" && row.payload.role === "developer") collect(row.payload.content, ids);
	}
}
/**
* Knowledge the model can still see in this conversation. Only Claude Code and Codex transcripts are
* understood; for any other harness, or anything unreadable, the answer is "nothing", so notes repeat.
*
* Claude Code writes a prompt after its hook runs, so the first prompt after a rewind is still judged
* on the old branch and can miss a note once; the next prompt sees the new branch.
*/
function visibleKnowledge(path, sessionId) {
	if (typeof path !== "string" || !path.endsWith(".jsonl") || sessionId === "unknown") return [];
	let fd;
	try {
		fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
		const stat = fstatSync(fd);
		if (!stat.isFile() || !stat.size) return [];
		const head = Buffer.alloc(Math.min(stat.size, 1024));
		readSync(fd, head, 0, head.length, 0);
		const start = head.toString("utf8");
		const ids = /* @__PURE__ */ new Set();
		if (/^\{[^\n]*?"type":\s*"session_meta"/.test(start)) {
			if (/"payload":\s*\{[^{}]*?"id":\s*"([^"]+)"/.exec(start)?.[1] !== sessionId) return [];
			fromCodex(rowsNewestFirst(fd, stat.size), ids);
		} else fromClaude(rowsNewestFirst(fd, stat.size), sessionId, ids);
		return [...ids].slice(0, MAX_IDS);
	} catch {
		return [];
	} finally {
		if (fd !== void 0) closeSync(fd);
	}
}
process.env["AGENTMEMORY_VERBOSE"] === "1" || process.env["AGENTMEMORY_VERBOSE"];
//#endregion
//#region src/state/explicit-memory.ts
/** Only an explicit, top-level save command enters the knowledge-writing path. */
function isRememberRequest(prompt) {
	return typeof prompt === "string" && /^(?:(?:請)?記住|確認取代)[：:]/u.test(prompt.trim());
}
//#endregion
//#region src/secret-store.ts
const SECRET_KEY = "AGENTMEMORY_SECRET";
function agentmemoryHomeDir() {
	return process.env["AGENTMEMORY_DATA_DIR"] || join(homedir(), ".agentmemory");
}
function secretFilePath() {
	return join(agentmemoryHomeDir(), "secret");
}
function usable(value) {
	if (typeof value !== "string") return "";
	const trimmed = value.trim();
	if (!trimmed) return "";
	if (trimmed.startsWith("${") && trimmed.endsWith("}")) return "";
	return trimmed;
}
function unquote(value) {
	const quote = value[0];
	if ((quote === "\"" || quote === "'") && value.length > 1) {
		const close = value.indexOf(quote, 1);
		if (close !== -1) return value.slice(1, close);
	}
	const hash = value.indexOf(" #");
	return hash === -1 ? value : value.slice(0, hash).trim();
}
function readEnvFileValue(name) {
	let content;
	try {
		content = readFileSync(process.env["AGENTMEMORY_ENV_FILE"] || join(homedir(), ".agentmemory", ".env"), "utf-8");
	} catch {
		return "";
	}
	if (typeof content !== "string") return "";
	let found = "";
	for (const line of content.split("\n")) {
		const trimmed = line.trim();
		if (trimmed.startsWith("#")) continue;
		const eq = trimmed.indexOf("=");
		if (eq === -1) continue;
		if (trimmed.slice(0, eq).replace(/^export\s+/, "").trim() !== name) continue;
		found = unquote(trimmed.slice(eq + 1).trim());
	}
	return found;
}
function readEnvFileSecret() {
	return usable(readEnvFileValue(SECRET_KEY));
}
function readSecretFile(path) {
	try {
		return usable(readFileSync(path, "utf-8"));
	} catch {
		return "";
	}
}
function legacyDataDirSecretPaths(env = process.env) {
	const dataDir = env["AGENTMEMORY_DATA_DIR"];
	if (!dataDir) return [];
	const paths = [
		join(dataDir, "secret"),
		join(dataDir, ".hmac"),
		join(dataDir, "..", ".hmac")
	];
	return [...new Set(paths.filter((path) => path !== secretFilePath()))];
}
function readStoredSecret(env = process.env) {
	const canonicalPath = canonicalSecretPath();
	const localPath = secretFilePath();
	const legacyPaths = legacyDataDirSecretPaths(env);
	return readSecretFile(canonicalPath) || (localPath === canonicalPath ? "" : readSecretFile(localPath)) || legacyPaths.map(readSecretFile).find(Boolean) || "";
}
function isLoopbackUrl(url) {
	let hostname;
	try {
		hostname = new URL(url).hostname.toLowerCase();
	} catch {
		return false;
	}
	const bare = hostname.replace(/^\[|\]$/g, "");
	return bare === "localhost" || bare === "::1" || /^127(?:\.\d{1,3}){3}$/.test(bare);
}
function resolveClientSecret(baseUrl, env = process.env) {
	const fromEnv = usable(env[SECRET_KEY]);
	if (fromEnv) return fromEnv;
	if (env.AGENTMEMORY_CREDENTIAL_MODE === "explicit") return "";
	if (!isLoopbackUrl(baseUrl)) return "";
	return readEnvFileSecret() || readStoredSecret(env);
}
function canonicalSecretPath() {
	return join(homedir(), ".agentmemory", "secret");
}
//#endregion
//#region src/hooks/_endpoint.ts
const OPTION_PREFIX = "CLAUDE_PLUGIN_OPTION_";
function filled(value) {
	const trimmed = value?.trim();
	if (!trimmed || trimmed.startsWith("${") && trimmed.endsWith("}")) return void 0;
	return value;
}
function hookSetting(name, env = process.env) {
	const optionKey = `${OPTION_PREFIX}${name}`;
	const option = filled(env[optionKey])?.trim();
	if (option) return option;
	if (name === "AGENTMEMORY_SECRET" && optionKey in env) return void 0;
	return filled(env[name]);
}
function resolveSettingSecret(url, env = process.env) {
	const secretEnv = { ...env };
	const explicit = hookSetting("AGENTMEMORY_SECRET", env);
	if (explicit === void 0) delete secretEnv["AGENTMEMORY_SECRET"];
	else secretEnv["AGENTMEMORY_SECRET"] = explicit;
	return resolveClientSecret(url, secretEnv);
}
//#endregion
//#region src/hooks/_selective-settings.ts
function selectiveSettings() {
	let local = {};
	try {
		local = JSON.parse(readFileSync(join(homedir(), ".config", "agentmemory", "selective-context.json"), "utf8"));
	} catch {}
	const url = hookSetting("AGENTMEMORY_URL") || local?.url || "http://localhost:3111";
	return {
		enabled: process.env.AGENTMEMORY_SELECTIVE_CONTEXT_INJECT !== void 0 ? process.env.AGENTMEMORY_SELECTIVE_CONTEXT_INJECT === "true" : local?.enabled === true,
		url,
		secret: hookSetting("AGENTMEMORY_SECRET") || local?.secret || resolveSettingSecret(url),
		selectiveSecret: process.env.AGENTMEMORY_SELECTIVE_CONTEXT_SECRET || local?.selectiveSecret || "",
		owner: local?.owner
	};
}
//#endregion
//#region src/hooks/prompt-submit.ts
function isSdkChildContext(payload) {
	if (process.env["AGENTMEMORY_SDK_CHILD"] === "1") return true;
	if (!payload || typeof payload !== "object") return false;
	return payload.entrypoint === "sdk-ts";
}
const settings = selectiveSettings();
const REST_URL$1 = settings.url;
const SECRET = settings.secret;
const SHARED_CLIENT = process.env.AGENTMEMORY_SHARED_CLIENT === "1";
const SELECTIVE_CONTEXT_INJECT = settings.enabled && (settings.owner !== "agent-hooks" || SHARED_CLIENT);
const SELECTIVE_CONTEXT_TIMEOUT_MS = 2e3;
const OBSERVE_TIMEOUT_MS = 3e3;
const EXIT_CAP_MS = 3500;
function diagnostic(reason, fields = {}) {
	if (process.env.AGENTMEMORY_RECALL_DIAGNOSTICS === "1") process.stderr.write(`AGENTMEMORY_RECALL ${JSON.stringify({
		reason,
		...fields
	})}\n`);
}
function authHeaders$1() {
	const h = { "Content-Type": "application/json" };
	if (SECRET) h["Authorization"] = `Bearer ${SECRET}`;
	if (settings.selectiveSecret) h["X-AgentMemory-Selective-Secret"] = settings.selectiveSecret;
	return h;
}
const DURABLE_CAPTURE = REST_URL$1 === REST_URL && authHeaders$1()["Authorization"] === authHeaders()["Authorization"];
function contextPayload(data, context) {
	if (typeof data.cursor_version === "string" || data.hook_event_name === "UserPromptSubmit") return JSON.stringify({ hookSpecificOutput: {
		hookEventName: "UserPromptSubmit",
		additionalContext: context
	} });
	return context;
}
function renderSelectedContext(result) {
	if (!result || typeof result !== "object") return null;
	const response = result;
	if (response.status !== "selected" || !Array.isArray(response.spans)) return null;
	if (response.spans.length === 0 || response.spans.length > 2) return null;
	const texts = response.spans.map((span) => span && typeof span === "object" ? span.text : null);
	if (!texts.every((text) => typeof text === "string" && text.trim().length > 0)) return null;
	if (texts.reduce((total, text) => total + text.length, 0) > 1200 || new Set(texts).size !== texts.length) return null;
	return renderKnowledge(response.spans);
}
async function main() {
	if (isDrainChild()) return runDrainChild();
	let input = "";
	for await (const chunk of process.stdin) input += chunk;
	let data;
	try {
		data = JSON.parse(input);
	} catch {
		return;
	}
	if (!data || typeof data !== "object") return;
	if (isSdkChildContext(data)) return;
	const sessionId = data.session_id || data.sessionId || data.conversation_id || "unknown";
	const cwd = hookCwd(data) || process.cwd();
	const project = resolveProject(cwd);
	const projectId = SELECTIVE_CONTEXT_INJECT ? resolveContextProjectId(cwd) : void 0;
	const prompt = typeof data.prompt === "string" ? data.prompt : typeof data.userPrompt === "string" ? data.userPrompt : "";
	const explicit = SELECTIVE_CONTEXT_INJECT && isRememberRequest(prompt);
	const body = {
		hookType: "prompt_submit",
		sessionId,
		project,
		cwd,
		timestamp: (/* @__PURE__ */ new Date()).toISOString(),
		data: {
			prompt,
			...projectId ? { contextProjectId: projectId } : {},
			...explicit ? { explicitMemoryRequest: true } : {}
		}
	};
	const post = (timeoutMs) => fetch(`${REST_URL$1}/agentmemory/observe`, {
		method: "POST",
		headers: authHeaders$1(),
		body: JSON.stringify(body),
		signal: AbortSignal.timeout(timeoutMs)
	});
	if (explicit) {
		let notice = "[Memory update] Storage could not be confirmed. Do not claim this request was saved.";
		try {
			const response = await post(5e3);
			const saved = (response?.ok ? await response.json() : null)?.knowledgeCapture;
			diagnostic(saved?.success ? "capture_acknowledged" : "capture_unconfirmed");
			if (saved?.success && saved.action === "replaced" && saved.status === "active") notice = "[Memory update] The exact old project rule was superseded by the new rule. Both sources and their replacement link are retained. Only the new rule is eligible for future recall.";
			else if (saved?.success && saved.status === "active") notice = "[Memory update] This rule is stored for this project, with its source event. Future recall is relevance-filtered; this is not a global rule.";
			else if (saved?.success && saved.status === "candidate") notice = "[Memory update] This rule is a candidate only. It is not active and will not be automatically recalled.";
			else if (saved?.success) notice = "[Memory update] An existing inactive record was left unchanged. This request did not reactivate it.";
		} catch {
			diagnostic("capture_unconfirmed");
		}
		process.stdout.write(contextPayload(data, notice));
		return;
	}
	if (!SHARED_CLIENT || isRememberRequest(prompt)) if (DURABLE_CAPTURE) captureObservation(withEventId(body, data), OBSERVE_TIMEOUT_MS);
	else post(OBSERVE_TIMEOUT_MS).catch(() => {});
	if (SELECTIVE_CONTEXT_INJECT && prompt.trim() && process.env.AGENTMEMORY_PROMPT_CAPTURE_ONLY !== "1") {
		const started = performance.now();
		try {
			const visible = visibleKnowledge(data.transcript_path, sessionId);
			const response = await fetch(`${REST_URL$1}/agentmemory/selective-context`, {
				method: "POST",
				headers: authHeaders$1(),
				body: JSON.stringify({
					prompt,
					project,
					projectId,
					previous: previousContext(data.transcript_path, sessionId, prompt),
					...visible.length ? { excludedIds: visible } : {}
				}),
				signal: AbortSignal.timeout(Math.max(1, Math.round(SELECTIVE_CONTEXT_TIMEOUT_MS - (performance.now() - started))))
			});
			if (response.ok) {
				const result = await response.json();
				const context = renderSelectedContext(result);
				diagnostic(context ? "selected" : result?.status === "empty" ? "api_empty" : result?.status === "unavailable" ? "api_unavailable" : "invalid_response", {
					http_status: response.status,
					api_ms: Math.round(performance.now() - started),
					selected_spans: context ? result.spans.length : 0,
					withheld: visible.length,
					...["semantic", "keyword"].includes(result?.lessonSearch) ? { lesson_search: result.lessonSearch } : {},
					...Number.isSafeInteger(result?.catalogRevision) ? { catalog_revision: result.catalogRevision } : {},
					...Number.isSafeInteger(result?.candidates?.catalog) && Number.isSafeInteger(result?.candidates?.lessons) ? { candidates: result.candidates.catalog + result.candidates.lessons } : {}
				});
				if (context) process.stdout.write(contextPayload(data, context));
			} else diagnostic("http_error", {
				http_status: response.status,
				api_ms: Math.round(performance.now() - started)
			});
		} catch (error) {
			diagnostic(error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name) ? "api_timeout" : error instanceof SyntaxError ? "invalid_response" : "network_error", { api_ms: Math.round(performance.now() - started) });
		}
	} else diagnostic("disabled_or_empty_prompt");
	setTimeout(() => process.exit(0), EXIT_CAP_MS).unref();
}
main().catch(() => process.exit(0));
//#endregion
export {};

//# sourceMappingURL=prompt-submit.mjs.map