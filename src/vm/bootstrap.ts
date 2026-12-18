/**
 * Source evaluated inside every script context, before the script. It is a
 * string, not a compiled function, so that no tool (bundler, coverage) can
 * inject host references into it.
 *
 * It returns an installer. The host calls it once with the bridge (host
 * functions), the args and the budget total. The installer:
 *  - captures the intrinsics it needs before the script can patch them;
 *  - replaces Date, Math.random, Intl.DateTimeFormat#format, Temporal.Now,
 *    Atomics.wait and Atomics.waitAsync with deterministic versions (the
 *    real Date stays unreachable);
 *  - defines the globals agent, parallel, pipeline, workflow, phase, log,
 *    args, budget and console as functions and objects of this context;
 *  - returns the invoke and settle helpers the host uses to call script
 *    functions without ever awaiting a script value on the host side.
 *
 * Rules that keep host objects out of reach of the script:
 *  - every value from the host is copied into this realm (materialize);
 *  - every promise handed to the script is created here;
 *  - the bridge never throws into this realm: failures arrive as plain
 *    descriptors and become errors of this realm (makeError);
 *  - host callbacks are only kept in closures the script cannot read.
 */
export const BOOTSTRAP_SOURCE = String.raw`(function installWorkflowGlobals(bridge, hostArgs, budgetTotal) {
  "use strict";
  const G = globalThis;
  const ObjectCtor = Object;
  const ArrayCtor = Array;
  const PromiseCtor = Promise;
  const MapCtor = Map;
  const SetCtor = Set;
  const ErrorCtor = Error;
  const TypeErrorCtor = TypeError;
  const RangeErrorCtor = RangeError;
  const StringCtor = String;
  const RealDate = Date;
  const ReflectApply = Reflect.apply;
  const ReflectConstruct = Reflect.construct;
  const deleteProperty = Reflect.deleteProperty;
  const captureStackTrace = ErrorCtor.captureStackTrace;
  const defineProperty = ObjectCtor.defineProperty;
  const getOwnPropertyDescriptor = ObjectCtor.getOwnPropertyDescriptor;
  const getOwnPropertyNames = ObjectCtor.getOwnPropertyNames;
  const getPrototypeOf = ObjectCtor.getPrototypeOf;
  const objectKeys = ObjectCtor.keys;
  const freeze = ObjectCtor.freeze;
  const isArray = ArrayCtor.isArray;
  const objectToString = ObjectCtor.prototype.toString;
  const promiseThen = PromiseCtor.prototype.then;
  const mapGet = MapCtor.prototype.get;
  const mapSet = MapCtor.prototype.set;
  const mapForEach = MapCtor.prototype.forEach;
  const setAdd = SetCtor.prototype.add;
  const setForEach = SetCtor.prototype.forEach;
  const dateGetTime = RealDate.prototype.getTime;
  const jsonStringify = JSON.stringify;
  const noop = function () {};

  function define(target, key, value) {
    defineProperty(target, key, { value: value, writable: true, enumerable: true, configurable: true });
  }
  function defineHidden(target, key, value) {
    defineProperty(target, key, { value: value, writable: true, enumerable: false, configurable: true });
  }

  // ---- host values -> values of this realm ----
  function materialize(value, seen) {
    if (value === null) return null;
    const type = typeof value;
    if (type === "function") return undefined;
    if (type !== "object") return value;
    const known = ReflectApply(mapGet, seen, [value]);
    if (known !== undefined) return known;
    if (isArray(value)) {
      const out = [];
      ReflectApply(mapSet, seen, [value, out]);
      const n = value.length;
      for (let i = 0; i < n; i++) define(out, i, materialize(value[i], seen));
      return out;
    }
    const tag = ReflectApply(objectToString, value, []);
    if (tag === "[object Date]") {
      const date = new RealDate(ReflectApply(dateGetTime, value, []));
      ReflectApply(mapSet, seen, [value, date]);
      return date;
    }
    if (tag === "[object Map]") {
      const out = new MapCtor();
      ReflectApply(mapSet, seen, [value, out]);
      ReflectApply(mapForEach, value, [function (v, k) { ReflectApply(mapSet, out, [materialize(k, seen), materialize(v, seen)]); }]);
      return out;
    }
    if (tag === "[object Set]") {
      const out = new SetCtor();
      ReflectApply(mapSet, seen, [value, out]);
      ReflectApply(setForEach, value, [function (v) { ReflectApply(setAdd, out, [materialize(v, seen)]); }]);
      return out;
    }
    if (tag === "[object Error]") {
      const out = new ErrorCtor(StringCtor(value.message));
      ReflectApply(mapSet, seen, [value, out]);
      if (typeof value.name === "string") defineHidden(out, "name", value.name);
      return out;
    }
    const out = {};
    ReflectApply(mapSet, seen, [value, out]);
    const keys = objectKeys(value);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      const raw = value[key];
      if (typeof raw !== "function") define(out, key, materialize(raw, seen));
    }
    return out;
  }
  function toRealm(value) {
    return materialize(value, new MapCtor());
  }

  function makeError(descriptor) {
    const kind = descriptor.kind;
    const Ctor = kind === "TypeError" ? TypeErrorCtor : kind === "RangeError" ? RangeErrorCtor : ErrorCtor;
    const error = new Ctor(StringCtor(descriptor.message));
    const name = descriptor.name;
    if (typeof name === "string" && name !== error.name) defineHidden(error, "name", name);
    const code = descriptor.code;
    if (typeof code === "string") defineHidden(error, "code", code);
    return error;
  }

  // A promise of this realm, settled by a host operation. It is marked as
  // handled so that a call the script never awaits cannot crash the host
  // with an unhandled rejection; awaiting it still throws.
  function bridged(start) {
    const promise = new PromiseCtor(function (resolve, reject) {
      try {
        start(resolve, function (descriptor) { reject(makeError(descriptor)); });
      } catch (e) {
        reject(new ErrorCtor("workflow runtime bridge failure"));
      }
    });
    ReflectApply(promiseThen, promise, [undefined, noop]);
    return promise;
  }

  function fromHostList(list) {
    const out = [];
    const n = list.length;
    for (let i = 0; i < n; i++) define(out, i, list[i]);
    return out;
  }

  // ---- formatting for log() and console ----
  function formatOne(value) {
    if (typeof value === "string") return value;
    if (value !== null && typeof value === "object" && ReflectApply(objectToString, value, []) === "[object Error]") {
      try { return StringCtor(value.name) + ": " + StringCtor(value.message); } catch (e) { return "[error]"; }
    }
    try {
      const text = jsonStringify(value);
      if (typeof text === "string") return text;
    } catch (e) {}
    try { return StringCtor(value); } catch (e) { return "[unprintable]"; }
  }
  function formatArgs(args) {
    let text = "";
    for (let i = 0; i < args.length; i++) text += (i === 0 ? "" : " ") + formatOne(args[i]);
    return text;
  }

  // ---- where a hook is called from ----
  // Position of the script frame that called the given hook, so that clients
  // can match a call with its node in the static graph. The script may have
  // set its own Error.prepareStackTrace or stackTraceLimit: ours are only in
  // place during the capture. Only strings and numbers leave this function.
  function firstFrame(error, frames) {
    return frames[0];
  }
  function restoreProperty(key, descriptor) {
    if (descriptor === undefined) deleteProperty(ErrorCtor, key);
    else defineProperty(ErrorCtor, key, descriptor);
  }
  function frameBelow(hook) {
    const holder = { __proto__: null };
    const prepare = getOwnPropertyDescriptor(ErrorCtor, "prepareStackTrace");
    const limit = getOwnPropertyDescriptor(ErrorCtor, "stackTraceLimit");
    try {
      defineHidden(ErrorCtor, "prepareStackTrace", firstFrame);
      defineHidden(ErrorCtor, "stackTraceLimit", 1);
      ReflectApply(captureStackTrace, ErrorCtor, [holder, hook]);
      return holder.stack;
    } finally {
      restoreProperty("prepareStackTrace", prepare);
      restoreProperty("stackTraceLimit", limit);
    }
  }
  // Accessors read before the script can replace them.
  let frameFile, frameLine, frameColumn;
  try {
    (function probe() {
      const proto = getPrototypeOf(frameBelow(frameBelow));
      frameFile = proto.getFileName;
      frameLine = proto.getLineNumber;
      frameColumn = proto.getColumnNumber;
    })();
  } catch (e) {}
  function callSite(hook) {
    try {
      const frame = frameBelow(hook);
      return [ReflectApply(frameFile, frame, []), ReflectApply(frameLine, frame, []), ReflectApply(frameColumn, frame, [])];
    } catch (e) {
      return [undefined, undefined, undefined];
    }
  }

  // ---- workflow hooks ----
  function agent(prompt, opts) {
    const site = callSite(agent);
    const file = site[0];
    const line = site[1];
    const column = site[2];
    return bridged(function (ok, fail) {
      bridge.agent(prompt, opts, function (value) { ok(toRealm(value)); }, fail, file, line, column);
    });
  }
  function parallel(thunks) {
    return bridged(function (ok, fail) {
      bridge.parallel(thunks, function (list) { ok(fromHostList(list)); }, fail);
    });
  }
  function pipeline(items, ...stages) {
    return bridged(function (ok, fail) {
      bridge.pipeline(items, stages, function (list) { ok(fromHostList(list)); }, fail);
    });
  }
  function workflow(nameOrRef, workflowArgs) {
    return bridged(function (ok, fail) {
      bridge.workflow(nameOrRef, workflowArgs, function (value) { ok(toRealm(value)); }, fail);
    });
  }
  function phase(title) {
    bridge.phase(formatOne(title));
  }
  function log(message) {
    bridge.log(formatOne(message));
  }
  const consoleObject = {};
  const levels = ["log", "info", "warn", "error", "debug", "trace"];
  for (let i = 0; i < levels.length; i++) {
    define(consoleObject, levels[i], function () { bridge.log(formatArgs(arguments)); });
  }
  const budget = freeze({
    __proto__: null,
    total: budgetTotal,
    spent: function spent() { return bridge.budgetSpent(); },
    remaining: function remaining() { return bridge.budgetRemaining(); },
  });

  // ---- determinism ----
  function clockError(what) {
    return new ErrorCtor(what + " is not available in workflow scripts: it would make the run non-deterministic. Pass the current time through args.");
  }
  function ShimDate(...parts) {
    if (new.target === undefined) throw clockError("Date()");
    if (parts.length === 0) throw clockError("new Date() without arguments");
    return ReflectConstruct(RealDate, parts, new.target);
  }
  defineProperty(ShimDate, "name", { value: "Date", configurable: true });
  defineProperty(ShimDate, "length", { value: 7, configurable: true });
  defineProperty(ShimDate, "prototype", { value: RealDate.prototype, writable: false, enumerable: false, configurable: false });
  defineHidden(ShimDate, "parse", RealDate.parse);
  defineHidden(ShimDate, "UTC", RealDate.UTC);
  defineHidden(ShimDate, "now", function now() { throw clockError("Date.now()"); });
  defineHidden(RealDate.prototype, "constructor", ShimDate);
  defineHidden(G, "Date", ShimDate);

  defineHidden(G.Math, "random", function random() {
    throw new ErrorCtor("Math.random() is not available in workflow scripts: it would make the run non-deterministic. Pass randomness through args, or vary prompts by index.");
  });

  const intl = G.Intl;
  if (intl && intl.DateTimeFormat) {
    const proto = intl.DateTimeFormat.prototype;
    const formatDescriptor = getOwnPropertyDescriptor(proto, "format");
    if (formatDescriptor && formatDescriptor.get) {
      const getFormat = formatDescriptor.get;
      defineProperty(proto, "format", {
        configurable: true,
        enumerable: false,
        get: function () {
          const bound = ReflectApply(getFormat, this, []);
          return function format(date) {
            if (date === undefined) throw clockError("Intl.DateTimeFormat#format() without a date");
            return bound(date);
          };
        },
      });
    }
    const formatToParts = proto.formatToParts;
    if (typeof formatToParts === "function") {
      defineHidden(proto, "formatToParts", function formatToParts(date) {
        if (date === undefined) throw clockError("Intl.DateTimeFormat#formatToParts() without a date");
        return ReflectApply(formatToParts, this, [date]);
      });
    }
  }
  // A wait with a timeout is a timer, the one left among the intrinsics: a
  // script could race an agent against the clock. Atomics.wait would also
  // block the host event loop. No other thread can notify a script anyway.
  const atomics = G.Atomics;
  if (atomics) {
    const waits = ["wait", "waitAsync"];
    for (let i = 0; i < waits.length; i++) {
      const name = waits[i];
      if (typeof atomics[name] === "function") {
        defineHidden(atomics, name, function () {
          throw new ErrorCtor("Atomics." + name + "() is not available in workflow scripts: its timeout is a timer and would make the run depend on time. Sequence the work with await instead.");
        });
      }
    }
  }
  const temporal = G.Temporal;
  if (temporal && temporal.Now) {
    const nowObject = temporal.Now;
    const names = getOwnPropertyNames(nowObject);
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      if (typeof nowObject[name] === "function") {
        defineHidden(nowObject, name, function () { throw clockError("Temporal.Now." + name + "()"); });
      }
    }
  }

  // ---- globals ----
  defineHidden(G, "agent", agent);
  defineHidden(G, "parallel", parallel);
  defineHidden(G, "pipeline", pipeline);
  defineHidden(G, "workflow", workflow);
  defineHidden(G, "phase", phase);
  defineHidden(G, "log", log);
  defineHidden(G, "args", toRealm(hostArgs));
  defineHidden(G, "budget", budget);
  defineHidden(G, "console", consoleObject);

  // ---- helpers for the host ----
  // Calls a script function and reports its settled value through done(ok,
  // value). The host never awaits a script value: a thenable returned by
  // the script only ever sees resolving functions of this realm.
  function invoke(fn, argc, a, b, c, done) {
    const promise = new PromiseCtor(function (resolve) {
      resolve(argc === 0 ? fn() : fn(a, b, c));
    });
    const settled = ReflectApply(promiseThen, promise, [
      function (value) { done(true, value); },
      function (error) { done(false, error); },
    ]);
    ReflectApply(promiseThen, settled, [undefined, noop]);
  }
  function settle(value, done) {
    invoke(function () { return value; }, 0, undefined, undefined, undefined, done);
  }

  return freeze({ __proto__: null, invoke: invoke, settle: settle });
})`;
