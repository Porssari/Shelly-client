const { readFileSync, writeFileSync } = require("node:fs");
const { transformSync, types: t } = require("@babel/core");
const { minify } = require("terser");

const version = process.argv[2] ?? "4.1.6";
const compact = version === "3.0-rc1" || version === "3.0-rc2";
if (!compact && !["4.1.6", "4.1.7"].includes(version)) throw Error("Unsupported Shelly version");

// Each top-level function and its parameters consume permanent interpreter slots.
// Only direct calls may share an entry point. Keep the hottest loops separate.
const groups = [
  ["parse", "validChars", "validFailsafe", "validSafety", "validBinding", "sameChannels"],
  ["writeRecord", "write", "readRecord", "saveJournal"],
  ["uptime", "wake", "discardStaged", "lostBank", "retryConfig", "retire", "stopControls"],
  ["findEntry", "forcing", "immediatePending"],
  ["releaseTarget", "fallbackMask", "safetyFor", "saveSafety", "loadPage"],
  ["managedMqtt", "dataOnly", "unsubscribe", "subscribe"],
  ["readBank", "preparePlan", "answerProbe", "traverse"],
  ["output", "driveInput", "localCall"],
];

// Keep validation separate and put frequent MQTT and schedule calls first.
const [validation, storage, maintenance, lookup, safety, mqtt, plans, relays] = groups;
const [readBank, preparePlan, answerProbe, traverse] = plans;
const dispatch = compact ? [
  validation,
  [...storage, ...lookup, ...relays],
  [...mqtt.slice(0, 2), ...maintenance, ...mqtt.slice(2)],
  [preparePlan, traverse, readBank, answerProbe, ...safety],
] : groups;

function combine(path) {
  const scope = path.scope;
  for (const names of dispatch) {
    const id = scope.generateUidIdentifier("call");
    const op = scope.generateUidIdentifier("op");
    const args = [];
    const branches = names.map((name, index) => {
      const { path: fn, referencePaths, constant } = scope.getBinding(name);
      if (!constant || !fn.isFunctionDeclaration() || !fn.node.params.every(p => t.isIdentifier(p))) {
        throw Error("Expected a named helper with simple parameters: " + name);
      }
      for (const ref of referencePaths) {
        if (!ref.parentPath.isCallExpression() || ref.key !== "callee") throw Error("Not a direct call: " + name);
        ref.parent.arguments.unshift(t.numericLiteral(index));
        ref.replaceWith(id);
      }
      fn.node.params.forEach((param, i) => {
        args[i] ??= scope.generateUidIdentifier("arg");
        fn.scope.rename(param.name, args[i].name);
      });
      const body = fn.node.body;
      fn.remove();
      if (compact && index === names.length - 1) return body;
      body.body.push(t.returnStatement());
      return t.ifStatement(t.binaryExpression("===", op, t.numericLiteral(index)), body);
    });
    path.node.body.unshift(t.functionDeclaration(id, [op, ...args], t.blockStatement(branches)));
  }
}

async function build() {
  const path = __dirname + "/porssari-shelly-v1-" + version;
  const source = readFileSync(path + ".js", "utf8");
  // The server fills the device-specific settings in the first five lines.
  const header = source.split("\n").slice(0, 5).join("\n") + "\n";
  const body = source.slice(header.length);
  const constants = Object.fromEntries([...body.matchAll(/^let ([A-Z_]+) = (\d+|"[a-f0-9]+");/gm)]
    .map(([, name, literal]) => [name, JSON.parse(literal)]));
  const compressed = await minify(body, {
    compress: {
      defaults: false, toplevel: true, top_retain: ["active", "scanSwitches"], passes: 2,
      unused: true, reduce_vars: true, reduce_funcs: true, collapse_vars: true,
      inline: 1, global_defs: constants,
    },
    mangle: false,
  });
  const grouped = transformSync(compressed.code, {
    babelrc: false, configFile: false, plugins: [{ visitor: { Program: combine } }],
  });
  const result = await minify(grouped.code, {
    compress: { defaults: false, dead_code: true, booleans: compact, evaluate: compact },
    mangle: { toplevel: true, reserved: ["active"] },
    format: { max_line_len: 256 },
  });
  writeFileSync(path + ".min.js", header + result.code + "\n");
}

build();
