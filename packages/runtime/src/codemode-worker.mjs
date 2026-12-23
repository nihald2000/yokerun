import vm from "node:vm";
import { parentPort, workerData } from "node:worker_threads";

if (!parentPort) {
  throw new Error("codemode-worker must run inside a worker_threads Worker");
}

const { code, namespaces, maxOutputChars = 32000 } = workerData;

let nextRpcId = 1;
const pending = new Map();
const logs = [];
let logChars = 0;

function formatArg(arg) {
  if (typeof arg === "string") return arg;
  try {
    return JSON.stringify(arg);
  } catch {
    return String(arg);
  }
}

function appendLog(level, args) {
  const line = (level === "log" ? "" : `[${level}] `) + args.map(formatArg).join(" ");
  if (logChars < maxOutputChars) {
    const remaining = maxOutputChars - logChars;
    const clipped = line.length > remaining ? line.slice(0, remaining) + " ...[truncated]" : line;
    logs.push(clipped);
    logChars += clipped.length;
  }
}

parentPort.on("message", (msg) => {
  if (!msg || msg.type !== "rpc_result") return;
  const entry = pending.get(msg.id);
  if (!entry) return;
  pending.delete(msg.id);
  if (msg.error) {
    entry.reject(new Error(String(msg.error)));
  } else {
    entry.resolve(msg.result);
  }
});

function invokeRpc(namespace, tool, input) {
  return new Promise((resolve, reject) => {
    const id = nextRpcId++;
    pending.set(id, { resolve, reject });
    parentPort.postMessage({
      type: "rpc_call",
      id,
      namespace,
      tool,
      input: input && typeof input === "object" ? input : {},
    });
  });
}

// Build frozen codemode namespace bindings
const codemodeObj = Object.create(null);
for (const [ns, toolNames] of Object.entries(namespaces || {})) {
  const nsObj = Object.create(null);
  for (const toolName of toolNames) {
    nsObj[toolName] = (input) => invokeRpc(ns, toolName, input);
  }
  codemodeObj[ns] = Object.freeze(nsObj);
}
Object.freeze(codemodeObj);

const safeConsole = Object.freeze({
  log: (...args) => appendLog("log", args),
  info: (...args) => appendLog("info", args),
  warn: (...args) => appendLog("warn", args),
  error: (...args) => appendLog("error", args),
});

// Null-prototype sandbox with ZERO ambient authority (no process, require, fs, fetch, net, env).
// `codeGeneration: { strings: false, wasm: false }` blocks `eval()` and `new Function(...)` escapes.
const sandbox = Object.create(null);
sandbox.codemode = codemodeObj;
sandbox.console = safeConsole;
sandbox.JSON = JSON;
sandbox.Math = Math;
sandbox.Date = Date;
sandbox.URL = URL;
sandbox.URLSearchParams = URLSearchParams;
sandbox.Promise = Promise;
sandbox.Array = Array;
sandbox.Object = Object;
sandbox.String = String;
sandbox.Number = Number;
sandbox.Boolean = Boolean;
sandbox.Map = Map;
sandbox.Set = Set;
sandbox.RegExp = RegExp;
sandbox.Error = Error;
sandbox.TypeError = TypeError;
sandbox.RangeError = RangeError;
sandbox.setTimeout = undefined;
sandbox.setInterval = undefined;
sandbox.fetch = undefined;
sandbox.process = undefined;
sandbox.require = undefined;

const context = vm.createContext(sandbox, {
  name: "yokerun-codemode-sandbox",
  codeGeneration: {
    strings: false,
    wasm: false,
  },
});

(async () => {
  try {
    const wrapped = `(async () => {\n${code}\n})()`;
    const script = new vm.Script(wrapped, { filename: "codemode-script.js" });
    const result = await script.runInContext(context, { breakOnSigint: true });
    let safeResult = result;
    if (result !== undefined) {
      try {
        safeResult = JSON.parse(JSON.stringify(result));
      } catch {
        safeResult = String(result);
      }
    }
    parentPort.postMessage({
      type: "done",
      ok: true,
      logs,
      result: safeResult,
    });
  } catch (err) {
    parentPort.postMessage({
      type: "done",
      ok: false,
      logs,
      error: err instanceof Error ? err.message : String(err),
    });
  }
})();
