const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");
const React = require("react");
const ReactDOM = require("react-dom");
const { renderToStaticMarkup } = require("react-dom/server");
const { loadBindings, transformSync } = require("next/dist/build/swc");

const ROOT = path.join(__dirname, "..");
function load(name) {
  const file = path.join(ROOT, name);
  const { code } = transformSync(fs.readFileSync(file, "utf8"), {
    filename: file, module: { type: "commonjs" }, jsc: { parser: { syntax: "ecmascript", jsx: true }, transform: { react: { runtime: "automatic" } } }
  });
  const m = new Module(file, module);
  m.paths = module.paths;
  m._compile(code, file);
  return m.exports;
}

test("a pop-up inside a card opens in <body>, so the card cannot trap it", async t => {
  await loadBindings();
  const portals = [];
  t.mock.method(ReactDOM, "createPortal", (node, target) => { portals.push({ html: renderToStaticMarkup(node), target }); return null; });
  global.document = { body: "the page body" };
  t.after(() => { delete global.document; });
  const [Card, Modal] = [load("components/ui/Card.js").default, load("components/ui/Modal.js").default];
  const show = open => renderToStaticMarkup(React.createElement(Card, { title: "Firmware" }, React.createElement(Modal, { open, onClose() {}, title: "Factory reset" }, "Type the serial")));

  assert.ok(!show(true).includes("Type the serial"), "the card must not hold the dialog");
  assert.equal(portals.length, 1);
  assert.equal(portals[0].target, "the page body");
  assert.match(portals[0].html, /fixed inset-0.*Factory reset.*Type the serial/s);

  show(false);
  assert.equal(portals.length, 1, "a closed dialog renders nothing");
});

test("the firmware, factory reset and template pop-ups use the shared dialog", () => {
  const read = f => fs.readFileSync(path.join(__dirname, "..", "components", "device", f), "utf8");
  assert.equal(read("FirmwareCard.js").match(/<Modal\b/g).length, 2);
  assert.equal(read("ProvisionCard.js").match(/<Modal\b/g).length, 1);
  for (const f of ["FirmwareCard.js", "ProvisionCard.js"]) assert.ok(!read(f).includes("fixed inset-0"));
});

test("every audit result has its own badge colour, and the three pages use the same list", async () => {
  await loadBindings();
  const { RESULT_TONE } = load("lib/format.js");
  const Badge = load("components/ui/Badge.js").default;
  const model = fs.readFileSync(path.join(ROOT, "..", "backend", "models", "AuditLog.js"), "utf8");
  const results = JSON.parse(model.match(/result: \{ type: String, enum: (\[[^\]]+\])/)[1]);
  assert.ok(results.includes("cancelled"));
  const looks = results.map(r => renderToStaticMarkup(React.createElement(Badge, { tone: RESULT_TONE[r] }, "x")));
  assert.equal(new Set([...looks, renderToStaticMarkup(React.createElement(Badge, null, "x"))]).size, results.length + 1);
  assert.ok(looks.every(html => !html.includes("undefined")));
  for (const f of ["pages/audit.js", "components/device/TimelinePanel.js", "components/device/FirmwareCard.js"]) {
    assert.match(fs.readFileSync(path.join(ROOT, f), "utf8"), /import \{[^}]*RESULT_TONE[^}]*\} from/, f);
  }
});
