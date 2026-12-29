const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");
const React = require("react");
const ReactDOM = require("react-dom");
const { renderToStaticMarkup } = require("react-dom/server");
const { loadBindings, transformSync } = require("next/dist/build/swc");

const UI = path.join(__dirname, "..", "components", "ui");
function load(name) {
  const file = path.join(UI, name);
  const { code } = transformSync(fs.readFileSync(file, "utf8"), {
    filename: file, module: { type: "commonjs" }, jsc: { parser: { syntax: "ecmascript", jsx: true }, transform: { react: { runtime: "automatic" } } }
  });
  const m = new Module(file, module);
  m.paths = module.paths;
  m._compile(code, file);
  return m.exports.default;
}

test("a pop-up inside a card opens in <body>, so the card cannot trap it", async t => {
  await loadBindings();
  const portals = [];
  t.mock.method(ReactDOM, "createPortal", (node, target) => { portals.push({ html: renderToStaticMarkup(node), target }); return null; });
  global.document = { body: "the page body" };
  t.after(() => { delete global.document; });
  const [Card, Modal] = [load("Card.js"), load("Modal.js")];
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
