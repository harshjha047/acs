const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const express = require("express");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");

// Real models and routes, a throwaway MongoDB and a fake GenieACS. Example:
// docker run --rm -d -p 127.0.0.1:27999:27017 mongo:8.0 ; TEST_MONGO_URL=mongodb://127.0.0.1:27999 npm test
const MONGO = process.env.TEST_MONGO_URL;
if (MONGO && !["127.0.0.1", "localhost"].includes(new URL(MONGO).hostname)) throw new Error("TEST_MONGO_URL must be on this computer");

const H = 3600e3;
const oid = () => String(new mongoose.Types.ObjectId());
const ago = h => new Date(Date.now() - h * H);

// Answers like GenieACS 1.2.16: 404 for a missing task, 503 while the router is in a session, 200 for any fault id.
const nbi = { devices: [], tasks: [], faults: [], deletes: [], mode: "ok" };
const fake = http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  const [, kind, id] = url.pathname.split("/").map(decodeURIComponent);
  const send = (status, body) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(body ?? null)); };
  if (nbi.mode === "down") return req.socket.destroy();
  if (req.method === "GET") {
    const q = JSON.parse(url.searchParams.get("query") || "{}");
    const rows = nbi[kind].filter(r => (!q._id || r._id === q._id) && (!q.device || r.device === q.device || r._id.startsWith(`${q.device}:`)));
    return send(200, Number(url.searchParams.get("skip")) ? [] : rows);
  }
  if (req.method !== "DELETE") return send(405);
  nbi.deletes.push(`${kind}/${id}`);
  if (nbi.mode === "busy") return send(503, "Device is in session");
  if (nbi.mode === "refuse") return send(400, "no");
  if (kind === "tasks") {
    const task = nbi.tasks.find(t => t._id === id);
    if (nbi.mode === "race") nbi.tasks = [];
    if (!task || nbi.mode === "race") return send(404, "Task not found");
    nbi.faults = nbi.faults.filter(f => f._id !== `${task.device}:task_${id}`);
  }
  nbi[kind] = nbi[kind].filter(r => r._id !== id);
  send(200);
});

test("tasks and device list with a real database", { skip: !MONGO && "TEST_MONGO_URL is not set" }, async t => {
  await new Promise(r => fake.listen(0, "127.0.0.1", r));
  process.env.GENIEACS_NBI_URL = `http://127.0.0.1:${fake.address().port}`;
  process.env.JWT_SECRET = "test-secret";
  await mongoose.connect(MONGO, { dbName: `acs_int_${process.pid}` });
  const Device = require("../models/Device");
  const AuditLog = require("../models/AuditLog");
  const Alert = require("../models/Alert");
  const User = require("../models/User");
  const FirmwareJob = require("../models/FirmwareJob");
  const monitor = require("../lib/monitor");
  const firmware = require("../lib/firmwareRunner");
  const provisioner = require("../lib/provisioner");

  const app = express();
  app.use(express.json());
  app.use("/devices", require("../routes/devices"));
  app.use((err, req, res, next) => res.status(err.status || 502).json({ error: err.message }));
  const api = app.listen(0);
  t.after(async () => {
    api.close();
    fake.close();
    fake.closeAllConnections();
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  const tokens = {};
  let admin;
  for (const role of ["admin", "noc", "agent"]) {
    const u = await User.create({ name: role, email: `${role}@test`, passwordHash: "x", role, mfa: { enabledAt: new Date() } });
    tokens[role] = jwt.sign({ id: u._id, tv: 0 }, process.env.JWT_SECRET);
    if (role === "admin") admin = u._id;
  }
  const call = async (role, path, body) => {
    const res = await fetch(`http://127.0.0.1:${api.address().port}/devices${path}`, {
      method: body ? "POST" : "GET", headers: { Authorization: `Bearer ${tokens[role]}`, "Content-Type": "application/json" }, body: body && JSON.stringify(body)
    });
    return { status: res.status, body: await res.json() };
  };

  let n = 0;
  // `informed` and `booted` are hours ago.
  async function router({ informed = 0, booted = 100 } = {}) {
    const id = `AABBCC-Test-SN${++n}`;
    const doc = {
      _id: id, _lastInform: ago(informed).toISOString(), _lastBoot: ago(booted).toISOString(), _registered: ago(1000).toISOString(),
      _deviceId: { _Manufacturer: "Test", _OUI: "AABBCC", _ProductClass: "Test", _SerialNumber: `SN${n}` }
    };
    nbi.devices.push(doc);
    const device = await Device.create({ genieacsDeviceId: id, serialNumber: `SN${n}`, manufacturer: "Test", productClass: "Test", oui: "AABBCC", online: informed < 0.1, lastBootAt: ago(booted) });
    return { id, doc, device };
  }
  const queue = (r, name, extra = {}) => {
    const task = { _id: oid(), device: r.id, name, timestamp: ago(30).toISOString(), ...extra };
    nbi.tasks.push(task);
    return task._id;
  };
  const fault = (r, taskId, code = "cwmp.9002") => nbi.faults.push({ _id: `${r.id}:task_${taskId}`, device: r.id, code, message: "Internal error", retries: 3 });
  const pending = (r, action, hours, taskId) => AuditLog.create({ user: admin, device: r.device._id, action, timestamp: ago(hours), details: { reason: "test", ...(taskId && { taskId }) } });
  const read = log => AuditLog.findById(log._id).lean();
  const reset = async () => {
    Object.assign(nbi, { devices: [], tasks: [], faults: [], deletes: [], mode: "ok" });
    await Promise.all([Device, AuditLog, Alert, FirmwareJob].map(m => m.deleteMany({})));
  };
  const step = (name, fn) => t.test(name, async () => { await reset(); await fn(); });

  const KINDS = [
    ["reboot", "reboot", 3, () => monitor.run()],
    ["factory_reset", "factoryReset", 7, () => firmware.tick()]
  ];
  for (const [action, taskName, late, tick] of KINDS) {
    await step(`${action}: timed out, task is cancelled before it is marked failed`, async () => {
      const r = await router({ informed: 30 });
      const taskId = queue(r, taskName);
      const log = await pending(r, action, late, taskId);
      await tick();
      assert.equal(nbi.tasks.length, 0);
      const after = await read(log);
      assert.equal(after.result, "failed");
      assert.match(after.errorMessage, /The task was cancelled/);
    });

    for (const mode of ["down", "busy", "refuse"]) {
      await step(`${action}: GenieACS ${mode}, stays pending and is retried`, async () => {
        const r = await router({ informed: 30 });
        const log = await pending(r, action, late, queue(r, taskName));
        nbi.mode = mode;
        await tick();
        assert.equal((await read(log)).result, "pending");
        assert.equal(nbi.tasks.length, 1);
        nbi.mode = "ok";
        await tick();
        assert.equal((await read(log)).result, "failed");
        assert.equal(nbi.tasks.length, 0);
      });
    }

    await step(`${action}: not timed out yet, nothing is cancelled`, async () => {
      const r = await router({ informed: 30 });
      const log = await pending(r, action, 1, queue(r, taskName));
      await tick();
      assert.equal((await read(log)).result, "pending");
      assert.deepEqual(nbi.deletes, []);
    });

    await step(`${action}: rejected by the router, task and fault are removed first`, async () => {
      const r = await router();
      const taskId = queue(r, taskName);
      fault(r, taskId);
      const log = await pending(r, action, 1, taskId);
      nbi.mode = "busy";
      await tick();
      assert.equal((await read(log)).result, "pending");
      nbi.mode = "ok";
      await tick();
      assert.match((await read(log)).errorMessage, /rejected.*9002/);
      assert.equal(nbi.tasks.length + nbi.faults.length, 0);
    });

    await step(`${action}: task gone and the router restarted, so it worked`, async () => {
      const r = await router({ booted: late - 0.5 });
      const log = await pending(r, action, late, oid());
      await tick();
      const after = await read(log);
      assert.equal(after.result, "success");
      assert.equal(+after.details.completedAt, +new Date(r.doc._lastBoot));
    });

    await step(`${action}: task finishes between the check and the cancel`, async () => {
      const r = await router({ booted: late - 0.5 });
      const log = await pending(r, action, late, queue(r, taskName));
      nbi.mode = "race";
      await tick();
      assert.equal((await read(log)).result, "success");
    });

    await step(`${action}: task gone, router online without a restart`, async () => {
      const r = await router();
      const log = await pending(r, action, late, oid());
      await tick();
      assert.match((await read(log)).errorMessage, /did not restart/);
    });

    await step(`${action}: task gone before the router checked in`, async () => {
      const r = await router({ informed: 30 });
      const log = await pending(r, action, late, oid());
      await tick();
      assert.match((await read(log)).errorMessage, /before the router checked in/);
    });

    await step(`${action}: router took it and is still away, not called failed until 7 days`, async () => {
      const r = await router({ informed: late - 1 });
      const log = await pending(r, action, late, oid());
      await tick();
      let after = await read(log);
      assert.equal(after.result, "pending");
      assert.match(after.errorMessage, /has not come back yet/);
      r.doc._lastBoot = r.doc._lastInform = new Date().toISOString();
      await tick();
      after = await read(log);
      assert.equal(after.result, "success");
      assert.equal(after.errorMessage, undefined);

      const gone = await router({ informed: 8 * 24 - 1, booted: 1000 });
      const old = await pending(gone, action, 8 * 24, oid());
      await tick();
      assert.match((await read(old)).errorMessage, /within 7 days/);
    });

    await step(`${action}: router missing from a bad answer is not called failed`, async () => {
      const r = await router();
      const log = await pending(r, action, late, oid());
      nbi.devices = [];
      await tick();
      assert.equal((await read(log)).result, "pending");
    });
  }

  const provisioning = async (r, hours, taskId) => {
    const log = await pending(r, "auto_provision", hours, taskId);
    await Device.updateOne({ _id: r.device._id }, { $set: { provisioning: { state: "queued", taskId, auditId: log._id, requestedAt: ago(hours), queuedAt: ago(hours) } } });
    return { log, state: async () => (await Device.findById(r.device._id).lean()).provisioning.state };
  };

  await step("provisioning: timed out, cancelled first; kept when GenieACS does not confirm", async () => {
    const r = await router({ informed: 30 });
    const p = await provisioning(r, 25, queue(r, "setParameterValues"));
    for (const mode of ["down", "busy", "refuse"]) {
      nbi.mode = mode;
      await provisioner.tick();
      assert.equal(await p.state(), "queued", mode);
      assert.equal((await read(p.log)).result, "pending", mode);
    }
    nbi.mode = "ok";
    await provisioner.tick();
    assert.equal(await p.state(), "failed");
    assert.match((await read(p.log)).errorMessage, /The task was cancelled/);
    assert.equal(nbi.tasks.length, 0);
  });

  await step("provisioning: fault is removed first, then marked failed", async () => {
    const r = await router();
    const taskId = queue(r, "setParameterValues");
    fault(r, taskId, "cwmp.9007");
    const p = await provisioning(r, 1, taskId);
    nbi.mode = "busy";
    await provisioner.tick();
    assert.equal(await p.state(), "queued");
    nbi.mode = "ok";
    await provisioner.tick();
    assert.equal(await p.state(), "failed");
    assert.equal(nbi.tasks.length + nbi.faults.length, 0);
  });

  await step("provisioning: task gone, result depends on whether the router checked in", async () => {
    const seen = await router();
    const away = await router({ informed: 30 });
    const raced = await router();
    const missing = await router();
    const [a, b] = [await provisioning(seen, 25, oid()), await provisioning(away, 25, oid())];
    const c = await provisioning(raced, 25, queue(raced, "setParameterValues"));
    const d = await provisioning(missing, 25, oid());
    nbi.devices = nbi.devices.filter(x => x._id !== missing.id);
    nbi.mode = "race";
    await provisioner.tick();
    assert.deepEqual([await a.state(), await b.state(), await c.state(), await d.state()], ["applied", "failed", "applied", "queued"]);
    await Device.updateOne({ _id: missing.device._id }, { $set: { removedAt: new Date() } });
    await provisioner.tick();
    assert.equal(await d.state(), "failed");
  });

  await step("cancel: admin and NOC only, reason required, no passwords in the list", async () => {
    const r = await router();
    const other = await router();
    const taskId = queue(r, "setParameterValues", { parameterValues: [["WLAN.KeyPassphrase", "hunter22", "xsd:string"]] });
    fault(r, taskId);
    queue(r, "reboot", { timestamp: new Date().toISOString() });
    const base = `/${r.device._id}/tasks`;

    assert.equal((await call("agent", base)).status, 403);
    assert.equal((await call("agent", `${base}/${taskId}/cancel`, { reason: "x" })).status, 403);
    const list = await call("noc", base);
    assert.equal(list.status, 200);
    assert.deepEqual(list.body.map(x => [x.name, x.stuck, x.fault?.code]), [["setParameterValues", true, "cwmp.9002"], ["reboot", false, undefined]]);
    assert.ok(!JSON.stringify(list.body).includes("hunter22"));

    assert.equal((await call("noc", `${base}/${taskId}/cancel`, { reason: "  " })).status, 400);
    assert.equal((await call("noc", `${base}/not-an-id/cancel`, { reason: "x" })).status, 400);
    assert.equal((await call("noc", `/${other.device._id}/tasks/${taskId}/cancel`, { reason: "x" })).status, 404);
    assert.equal(await AuditLog.countDocuments({ action: "task_cancel" }), 0);
    assert.deepEqual(nbi.deletes, []);

    assert.equal((await call("noc", `${base}/${taskId}/cancel`, { reason: "wrong template" })).status, 200);
    assert.deepEqual([nbi.tasks.map(x => x.name), nbi.faults], [["reboot"], []]);
    const log = await AuditLog.findOne({ action: "task_cancel" }).populate("user").lean();
    assert.deepEqual([log.result, log.user.role, log.details.reason, log.details.taskId, log.errorMessage], ["success", "noc", "wrong template", taskId, undefined]);
  });

  await step("cancel: closes the reboot, provisioning and firmware job it belongs to", async () => {
    const r = await router();
    const ids = ["reboot", "setParameterValues", "download"].map(name => queue(r, name));
    const reboot = await pending(r, "reboot", 1, ids[0]);
    const p = await provisioning(r, 1, ids[1]);
    const push = await pending(r, "firmware_push", 1, ids[2]);
    const job = await FirmwareJob.create({ release: oid(), device: r.device._id, taskId: ids[2], state: "sent", auditId: push._id });
    for (const id of ids) assert.equal((await call("admin", `/${r.device._id}/tasks/${id}/cancel`, { reason: "stop" })).status, 200);
    for (const log of [reboot, p.log, push]) {
      const after = await read(log);
      assert.deepEqual([after.result, after.errorMessage], ["failed", "Cancelled: stop"]);
    }
    assert.equal(await p.state(), "failed");
    assert.equal((await FirmwareJob.findById(job._id).lean()).state, "skipped");
  });

  await step("cancel: failures are reported and audited, and the action stays pending", async () => {
    const r = await router();
    const taskId = queue(r, "reboot");
    const reboot = await pending(r, "reboot", 1, taskId);
    const cancel = () => call("noc", `/${r.device._id}/tasks/${taskId}/cancel`, { reason: "stop" });
    nbi.mode = "busy";
    const busy = await cancel();
    assert.equal(busy.status, 409);
    assert.match(busy.body.error, /talking to GenieACS/);
    nbi.mode = "down";
    assert.equal((await cancel()).status, 502);
    nbi.mode = "race";
    assert.equal((await cancel()).status, 409);
    assert.equal((await read(reboot)).result, "pending");
    const logs = await AuditLog.find({ action: "task_cancel" }).lean();
    assert.deepEqual(logs.map(l => [l.result, l.details.reason]), [["failed", "stop"], ["failed", "stop"]]);
  });

  await step("short device list: nothing removed, one alert, closes when the list is back", async () => {
    const routers = [];
    for (let i = 0; i < 3; i++) routers.push(await router());
    const all = nbi.devices;
    const [, second] = routers;
    await Alert.create({ device: second.device._id, type: "offline", severity: "warn", message: "x" });
    const removed = () => Device.countDocuments({ removedAt: { $ne: null } });
    const short = () => Alert.find({ type: "device_list_short", open: true }).lean();

    for (const list of [[], all.slice(0, 1), []]) {
      nbi.devices = list;
      assert.equal((await monitor.run()).error, null);
      assert.equal(await removed(), 0);
      assert.equal((await short()).length, 1);
      assert.equal(await Alert.countDocuments({ device: second.device._id, type: "offline", open: true }), 1);
    }
    assert.match((await short())[0].message, /listed only 0 of 3/);

    nbi.devices = all;
    await monitor.run();
    assert.equal((await short()).length, 0);
    assert.equal(await Alert.countDocuments({ device: second.device._id, type: "offline", open: true }), 0);

    nbi.devices = all.slice(0, 2);
    await monitor.run();
    assert.equal(await removed(), 1);
    assert.equal((await short()).length, 0);
  });

  await step("short device list: routers that are listed still raise alerts", async () => {
    const away = await router({ informed: 30 });
    await router();
    await router();
    nbi.devices = [away.doc];
    await monitor.run();
    assert.equal(await Alert.countDocuments({ device: away.device._id, type: "offline", open: true }), 1);
  });

  await t.test("listIsShort: one missing router is normal, unless it is the only one", () => {
    const cases = [[0, 0, false], [0, 3, false], [1, 1, true], [1, 2, false], [2, 3, true], [2, 10, false], [3, 10, true], [10, 100, false], [21, 100, true]];
    for (const [missing, total, want] of cases) assert.equal(monitor.listIsShort(missing, total), want, `${missing} of ${total}`);
  });
});
