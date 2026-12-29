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
const nbi = { devices: [], tasks: [], faults: [], deletes: [], posts: 0, post: "ok", mode: "ok" };
const fake = http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  const [, kind, id, sub] = url.pathname.split("/").map(decodeURIComponent);
  const send = (status, body) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(body ?? null)); };
  if (nbi.mode === "down") return req.socket.destroy();
  if (req.method === "GET") {
    const q = JSON.parse(url.searchParams.get("query") || "{}");
    const rows = nbi[kind].filter(r => (!q._id || r._id === q._id) && (!q.device || r.device === q.device || r._id.startsWith(`${q.device}:`)));
    return send(200, Number(url.searchParams.get("skip")) ? [] : rows);
  }
  if (req.method === "POST" && sub === "tasks") {
    let raw = "";
    req.on("data", c => { raw += c; });
    req.on("end", () => {
      nbi.posts++;
      if (nbi.post === "refuse") return send(400, "no");
      if (nbi.post === "lost before") return req.socket.destroy();
      const task = { _id: oid(), device: id, timestamp: new Date().toISOString(), ...JSON.parse(raw) };
      nbi.tasks.push(task);
      nbi.afterPost?.(task);
      return nbi.post === "lost after" ? req.socket.destroy() : send(202, task);
    });
    return;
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
  process.env.WIFI_ENC_KEY = "test-wifi-key-".padEnd(40, "x");
  // A role that may preview templates but not see secrets.
  process.env.PERMS_GRANT = "agent:template.preview";
  await mongoose.connect(MONGO, { dbName: `acs_int_${process.pid}` });
  const Device = require("../models/Device");
  const AuditLog = require("../models/AuditLog");
  const Alert = require("../models/Alert");
  const User = require("../models/User");
  const FirmwareJob = require("../models/FirmwareJob");
  const Release = require("../models/FirmwareRelease");
  const Rollout = require("../models/FirmwareRollout");
  const DeviceProfile = require("../models/DeviceProfile");
  const Template = require("../models/ProvisioningTemplate");
  const PreRegistration = require("../models/PreRegistration");
  const Customer = require("../models/Customer");
  const monitor = require("../lib/monitor");
  const firmware = require("../lib/firmwareRunner");
  const provisioner = require("../lib/provisioner");

  const app = express();
  app.use(express.json());
  app.use("/devices", require("../routes/devices"));
  app.use("/firmware", require("../routes/firmware"));
  app.use("/templates", require("../routes/templates"));
  app.use("/preregistrations", require("../routes/preregistrations"));
  app.use("/audit", require("../routes/audit"));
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
  // `who` is the name to pass to call(). A second user of a role has its own rate limit.
  const signUp = async (role, who = role) => {
    const u = await User.create({ name: who, email: `${who}@test`, passwordHash: "x", role, mfa: { enabledAt: new Date() } });
    tokens[who] = jwt.sign({ id: u._id, tv: 0 }, process.env.JWT_SECRET);
    return u._id;
  };
  for (const role of ["admin", "noc", "agent"]) {
    const id = await signUp(role);
    if (role === "admin") admin = id;
  }
  const call = async (role, path, body, base = "/devices") => {
    const res = await fetch(`http://127.0.0.1:${api.address().port}${base}${path}`, {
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
    Object.assign(nbi, { devices: [], tasks: [], faults: [], deletes: [], posts: 0, post: "ok", afterPost: null, mode: "ok" });
    delete process.env.FIRMWARE_MAX_ACTIVE;
    await Promise.all([Device, AuditLog, Alert, FirmwareJob, Release, Rollout, DeviceProfile, Template, PreRegistration, Customer].map(m => m.deleteMany({})));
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

  // ---- Firmware ----
  const min = m => m / 60;
  const jobOf = r => FirmwareJob.findOne({ device: r.device._id }).lean();
  const release = async () => {
    await DeviceProfile.create({ manufacturer: "Test", productClass: "Test", supportsFirmwareUpgrade: true });
    return Release.create({ manufacturer: "Test", productClass: "Test", version: "2", fileName: "fw2.bin", sha256: "a".repeat(64), fileSize: 1, status: "approved", uploadedBy: admin });
  };
  const rollout = (rel, extra = {}) => Rollout.create({ release: rel._id, waves: [0], reason: "test", window: { start: "00:00", end: "00:00" }, status: "running", createdBy: admin, ...extra });
  const fwRouter = async (opts) => {
    const r = await router(opts);
    await Device.updateOne({ _id: r.device._id }, { $set: { softwareVersion: "1", lastInformAt: ago(opts?.informed || 0) } });
    return r;
  };
  // A job in GenieACS that was sent `hours` ago.
  async function sentJob(r, rel, hours, extra = {}) {
    const taskId = queue(r, "download", { fileName: rel.fileName });
    const push = await pending(r, "firmware_push", hours, taskId);
    const job = await FirmwareJob.create({ release: rel._id, device: r.device._id, state: "sent", sentAt: ago(hours), taskId, auditId: push._id, toVersion: "2", ...extra });
    return { taskId, push, job };
  }
  const age = (job, hours) => FirmwareJob.collection.updateOne({ _id: job._id }, { $set: { updatedAt: ago(hours), createdAt: ago(hours) } });

  await step("firmware: not picked up in time, task is cancelled before it is marked failed", async () => {
    const r = await fwRouter({ informed: 30 });
    const { push } = await sentJob(r, await release(), 25);
    await firmware.tick();
    assert.equal(nbi.tasks.length, 0);
    assert.match((await jobOf(r)).error, /Not picked up within 24 h/);
    assert.deepEqual([(await jobOf(r)).state, (await read(push)).result], ["failed", "failed"]);
  });

  for (const mode of ["down", "busy", "refuse"]) {
    await step(`firmware: GenieACS ${mode}, a timed-out job is not failed and is retried`, async () => {
      const r = await fwRouter({ informed: 30 });
      const { push } = await sentJob(r, await release(), 25);
      nbi.mode = mode;
      await firmware.tick();
      assert.deepEqual([(await jobOf(r)).state, (await read(push)).result, nbi.tasks.length], ["sent", "pending", 1]);
      nbi.mode = "ok";
      await firmware.tick();
      assert.deepEqual([(await jobOf(r)).state, (await read(push)).result, nbi.tasks.length], ["failed", "failed", 0]);
    });
  }

  await step("firmware: the router took the task just before the cancel, so it is followed, not failed", async () => {
    const r = await fwRouter();
    await sentJob(r, await release(), 25);
    nbi.mode = "race";
    await firmware.tick();
    const job = await jobOf(r);
    assert.deepEqual([job.state, job.error, job.finishedAt], ["downloading", undefined, undefined]);
    nbi.mode = "ok";
    await Device.updateOne({ _id: r.device._id }, { $set: { softwareVersion: "2" } });
    await firmware.tick();
    assert.equal((await jobOf(r)).state, "applied");
  });

  await step("firmware: a fault or a download that never finishes is cancelled before it is marked failed", async () => {
    const rel = await release();
    const [a, b] = [await fwRouter(), await fwRouter()];
    const one = await sentJob(a, rel, 1);
    fault(a, one.taskId, "cwmp.9010");
    await sentJob(b, rel, 3, { state: "downloading", executedAt: ago(2) });
    nbi.mode = "busy";
    await firmware.tick();
    assert.deepEqual([(await jobOf(a)).state, (await jobOf(b)).state, nbi.tasks.length], ["sent", "downloading", 2]);
    nbi.mode = "ok";
    await firmware.tick();
    assert.match((await jobOf(a)).error, /9010/);
    assert.match((await jobOf(b)).error, /No upgrade within 60 min/);
    assert.deepEqual([nbi.tasks, nbi.faults], [[], []]);
  });

  for (const mode of ["down", "busy", "refuse"]) {
    await step(`firmware halt: GenieACS ${mode}, the download stays open and is cancelled on the next run`, async () => {
      const rel = await release();
      const r = await fwRouter();
      const ro = await rollout(rel);
      const { push } = await sentJob(r, rel, min(5), { rollout: ro._id, wave: 0 });
      nbi.mode = mode;
      assert.equal((await call("admin", `/rollouts/${ro._id}/halt`, { note: "bad image" }, "/firmware")).body.status, "halted");
      await firmware.tick();
      assert.deepEqual([(await jobOf(r)).state, (await read(push)).result, nbi.tasks.length], ["sent", "pending", 1]);
      nbi.mode = "ok";
      await firmware.tick();
      assert.deepEqual([(await jobOf(r)).state, (await jobOf(r)).error, nbi.tasks.length], ["skipped", "Rollout halted", 0]);
    });
  }

  await step("firmware halt: a router that already took the download is followed to its end", async () => {
    const rel = await release();
    const r = await fwRouter();
    const ro = await rollout(rel);
    await sentJob(r, rel, min(5), { rollout: ro._id, wave: 0 });
    nbi.tasks = [];
    await call("admin", `/rollouts/${ro._id}/halt`, { note: "stop" }, "/firmware");
    assert.equal((await jobOf(r)).state, "sent");
    await firmware.tick();
    assert.equal((await jobOf(r)).state, "downloading");
  });

  await step("firmware limit: a big wave never has more than 5 routers updating, and one failure stops it", async () => {
    const rel = await release();
    const routers = [];
    for (let i = 0; i < 12; i++) routers.push(await fwRouter());
    const ro = await rollout(rel);
    for (let i = 0; i < 3; i++) await firmware.tick();
    assert.deepEqual([nbi.posts, nbi.tasks.length], [5, 5]);

    // One router finishes: exactly one more may start.
    const [first, second] = await FirmwareJob.find().sort({ _id: 1 }).lean();
    nbi.tasks = nbi.tasks.filter(x => x._id !== first.taskId);
    await Device.updateOne({ _id: first.device }, { $set: { softwareVersion: "2" } });
    await firmware.tick();
    assert.equal(nbi.posts, 6);

    // One router fails: the rollout stops and nothing new is sent.
    const bad = nbi.tasks.find(x => x._id === second.taskId);
    fault({ id: bad.device }, bad._id, "cwmp.9010");
    await firmware.tick();
    assert.deepEqual([(await Rollout.findById(ro._id).lean()).status, nbi.posts, nbi.tasks.length], ["halted", 6, 0]);
  });

  const jobs = () => FirmwareJob.find().sort({ _id: 1 }).lean();
  // A window from `from` to `to` minutes from now, in the rollout time zone.
  const windowAt = (from, to) => {
    const hm = m => new Date(Date.now() + m * 60e3).toLocaleTimeString("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit" });
    return { start: hm(from), end: hm(to) };
  };

  await step("firmware window: closed, a waiting update is cancelled, not failed, and picked again next time", async () => {
    const rel = await release();
    const r = await fwRouter();
    const ro = await rollout(rel, { window: windowAt(-60, 60) });
    await firmware.tick();
    const [first] = await jobs();
    assert.equal(first.state, "sent");

    await Rollout.updateOne({ _id: ro._id }, { $set: { window: windowAt(-60, -1) } });
    await firmware.tick();
    assert.deepEqual([nbi.tasks.length, nbi.posts, await FirmwareJob.countDocuments()], [0, 1, 0]);
    const push = await AuditLog.findById(first.auditId).lean();
    assert.equal(push.result, "cancelled");
    assert.match(push.errorMessage, /window closed/);
    assert.equal((await Rollout.findById(ro._id).lean()).status, "running");

    await Rollout.updateOne({ _id: ro._id }, { $set: { window: windowAt(-1, 60) } });
    await firmware.tick();
    assert.deepEqual([(await jobOf(r)).state, nbi.posts], ["sent", 2]);
  });

  await step("firmware window: closes 2 minutes early, and nothing is sent in that time", async () => {
    const rel = await release();
    const [a] = [await fwRouter(), await fwRouter()];
    const ro = await rollout(rel, { window: windowAt(-60, 1) });
    await sentJob(a, rel, min(3), { rollout: ro._id, wave: 0 });
    await firmware.tick();
    assert.deepEqual([nbi.tasks.length, nbi.posts, await FirmwareJob.countDocuments()], [0, 0, 0]);
  });

  for (const mode of ["down", "busy", "refuse"]) {
    await step(`firmware window: closed and GenieACS ${mode}, the update stays open and is cancelled on the next run`, async () => {
      const rel = await release();
      const r = await fwRouter();
      const ro = await rollout(rel, { window: windowAt(-60, -1) });
      const { push } = await sentJob(r, rel, min(5), { rollout: ro._id, wave: 0 });
      nbi.mode = mode;
      await firmware.tick();
      assert.deepEqual([(await jobOf(r)).state, (await read(push)).result, nbi.tasks.length], ["sent", "pending", 1]);
      nbi.mode = "ok";
      await firmware.tick();
      assert.deepEqual([await jobOf(r), (await read(push)).result, nbi.tasks.length], [null, "cancelled", 0]);
    });
  }

  await step("firmware window: closed, a router that already took the update is followed to its end", async () => {
    const rel = await release();
    const r = await fwRouter();
    const ro = await rollout(rel, { window: windowAt(-60, -1) });
    await sentJob(r, rel, min(5), { rollout: ro._id, wave: 0 });
    nbi.tasks = [];
    await firmware.tick();
    assert.equal((await jobOf(r)).state, "downloading");
    await Device.updateOne({ _id: r.device._id }, { $set: { softwareVersion: "2" } });
    await firmware.tick();
    assert.equal((await jobOf(r)).state, "applied");
  });

  await step("firmware window: closed after a lost answer, the task is found and cancelled at once", async () => {
    const rel = await release();
    await fwRouter();
    const ro = await rollout(rel, { window: windowAt(-60, 60) });
    nbi.post = "lost after";
    await firmware.tick();
    assert.deepEqual([(await jobs())[0].state, nbi.tasks.length], ["queued", 1]);
    await Rollout.updateOne({ _id: ro._id }, { $set: { window: windowAt(-60, -1) } });
    await firmware.tick();
    assert.deepEqual([await FirmwareJob.countDocuments(), nbi.tasks.length], [0, 0]);
  });

  await step("firmware window: a paused rollout is closed too, a single upgrade has no window", async () => {
    const rel = await release();
    const [a, b] = [await fwRouter(), await fwRouter()];
    const ro = await rollout(rel, { window: windowAt(-60, -1), status: "paused" });
    await sentJob(a, rel, min(5), { rollout: ro._id, wave: 0 });
    await sentJob(b, rel, min(5));
    await firmware.tick();
    assert.deepEqual([await jobOf(a), (await jobOf(b)).state], [null, "sent"]);
  });

  // `n` finished jobs of a rollout, without routers behind them.
  const past = (ro, rel, state, n, wave) => FirmwareJob.insertMany(Array.from({ length: n }, () => ({ rollout: ro._id, release: rel._id, device: oid(), state, wave })));

  await step("firmware failure limit: a bad wave halts, although the whole rollout is below the limit", async () => {
    const rel = await release();
    await fwRouter();
    const ro = await rollout(rel, { waves: [100, 50], currentWave: 1 });
    await past(ro, rel, "applied", 100, 0);
    await past(ro, rel, "applied", 9, 1);
    await past(ro, rel, "failed", 1, 1);
    await firmware.tick();
    const after = await Rollout.findById(ro._id).lean();
    assert.deepEqual([after.status, nbi.posts], ["halted", 0]);
    assert.match(after.history.at(-1).note, /^Wave 2: failure rate 10\.0% > 5%/);
  });

  await step("firmware failure limit: the whole rollout still counts, although the wave is clean", async () => {
    const rel = await release();
    await fwRouter();
    const ro = await rollout(rel, { waves: [10, 50], currentWave: 1 });
    await past(ro, rel, "applied", 8, 0);
    await past(ro, rel, "failed", 2, 0);
    await past(ro, rel, "applied", 5, 1);
    await firmware.tick();
    const after = await Rollout.findById(ro._id).lean();
    assert.equal(after.status, "halted");
    assert.match(after.history.at(-1).note, /^Whole rollout: failure rate 13\.3%/);
  });

  await step("firmware failure limit: below the limit in both, the rollout goes on", async () => {
    const rel = await release();
    await fwRouter();
    const ro = await rollout(rel, { waves: [10, 50], currentWave: 1, maxFailPct: 20 });
    await past(ro, rel, "applied", 10, 0);
    await past(ro, rel, "applied", 9, 1);
    await past(ro, rel, "failed", 1, 1);
    await firmware.tick();
    assert.deepEqual([(await Rollout.findById(ro._id).lean()).status, nbi.posts], ["running", 1]);
  });

  await step("firmware limit: is a setting, is shared by all rollouts, and a wrong value means 5", async () => {
    const rel = await release();
    for (let i = 0; i < 12; i++) await fwRouter();
    process.env.FIRMWARE_MAX_ACTIVE = "2";
    await rollout(rel);
    await rollout(rel);
    await firmware.tick();
    assert.equal(nbi.posts, 2);
    for (const wrong of ["abc", "0", "-1", "2.5"]) {
      process.env.FIRMWARE_MAX_ACTIVE = wrong;
      await firmware.tick();
      assert.equal(nbi.posts, 5, wrong);
    }
  });

  await step("firmware limit: covers a single upgrade too", async () => {
    const rel = await release();
    const [a, b] = [await fwRouter(), await fwRouter()];
    process.env.FIRMWARE_MAX_ACTIVE = "1";
    const push = r => call("admin", `/${r.device._id}/firmware`, { releaseId: String(rel._id), reason: "bench" });
    assert.equal((await push(a)).status, 202);
    const refused = await push(b);
    assert.equal(refused.status, 409);
    assert.match(refused.body.error, /limit is 1/);
    assert.deepEqual([nbi.posts, await FirmwareJob.countDocuments()], [1, 1]);
  });

  await step("firmware: halting while a wave is being sent stops the rest", async () => {
    const rel = await release();
    for (let i = 0; i < 4; i++) await fwRouter();
    const ro = await rollout(rel);
    let halted;
    nbi.afterPost = () => { halted ??= firmware.halt(ro, { by: admin, note: "stop" }); };
    await firmware.tick();
    await halted;
    await firmware.tick();
    assert.ok(nbi.posts < 4, `${nbi.posts} sent`);
    assert.equal(nbi.tasks.length, 0);
    assert.equal(await FirmwareJob.countDocuments({ state: { $ne: "skipped" } }), 0);
  });

  await step("firmware queued: never sent, so it is freed and can be started again", async () => {
    const rel = await release();
    const r = await fwRouter();
    const job = await FirmwareJob.create({ release: rel._id, device: r.device._id });
    await firmware.tick();
    assert.equal((await jobOf(r)).state, "queued", "a new job is left alone");
    await age(job, min(6));
    nbi.mode = "down";
    await firmware.tick();
    assert.equal((await jobOf(r)).state, "queued", "GenieACS cannot be asked, so nothing is decided");
    nbi.mode = "ok";
    await firmware.tick();
    assert.deepEqual([(await jobOf(r)).state, (await jobOf(r)).error], ["skipped", "It was never sent to the router. You can start it again."]);
    assert.equal((await call("admin", `/${r.device._id}/firmware`, { releaseId: String(rel._id), reason: "again" })).status, 202);
  });

  await step("firmware queued: a rollout picks the freed router again", async () => {
    const rel = await release();
    const r = await fwRouter();
    const ro = await rollout(rel);
    const stuck = await FirmwareJob.create({ release: rel._id, device: r.device._id, rollout: ro._id, wave: 0 });
    await age(stuck, min(6));
    await firmware.tick();
    const job = await jobOf(r);
    assert.notEqual(String(job._id), String(stuck._id));
    assert.deepEqual([job.state, nbi.posts], ["sent", 1]);
  });

  await step("firmware queued: GenieACS has the task, so it is followed and not sent twice", async () => {
    const rel = await release();
    const r = await fwRouter();
    nbi.post = "lost after";
    const res = await call("admin", `/${r.device._id}/firmware`, { releaseId: String(rel._id), reason: "bench" });
    assert.deepEqual([res.status, res.body.state, (await jobOf(r)).state], [202, "queued", "queued"]);
    const push = await AuditLog.findOne({ action: "firmware_push" }).lean();
    assert.equal(push.result, "pending");
    await age(await jobOf(r), min(6));
    await firmware.tick();
    const job = await jobOf(r);
    assert.deepEqual([job.state, job.taskId, nbi.posts], ["sent", nbi.tasks[0]._id, 1]);
    assert.equal((await read(push)).details.taskId, job.taskId);
  });

  await step("firmware queued: the router checked in after the send, so it may be updating", async () => {
    const rel = await release();
    const r = await fwRouter();
    const job = await FirmwareJob.create({ release: rel._id, device: r.device._id, sentAt: ago(min(20)), toVersion: "2" });
    await age(job, min(20));
    await firmware.tick();
    assert.equal((await jobOf(r)).state, "downloading");
    await Device.updateOne({ _id: r.device._id }, { $set: { softwareVersion: "2" } });
    await firmware.tick();
    assert.equal((await jobOf(r)).state, "applied");
  });

  await step("firmware send: a lost answer stops the wave, a clear refusal is a failure", async () => {
    const rel = await release();
    const r = await fwRouter();
    await fwRouter();
    await rollout(rel);
    nbi.post = "lost before";
    await firmware.tick();
    assert.deepEqual([nbi.posts, (await FirmwareJob.find().lean()).map(j => j.state)], [1, ["queued"]]);

    await FirmwareJob.deleteMany({});
    await Rollout.deleteMany({});
    nbi.post = "refuse";
    const res = await call("admin", `/${r.device._id}/firmware`, { releaseId: String(rel._id), reason: "bench" });
    assert.deepEqual([res.status, (await jobOf(r)).state], [502, "failed"]);
  });

  // ---- Permissions and secrets ----
  const IGD = "InternetGatewayDevice";
  const PPP = `${IGD}.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.Password`;
  const NTP = `${IGD}.Time.NTPServer1`;
  const SECRET = "ppp-s3cret-77";
  const put = (r, values) => {
    for (const [path, value] of Object.entries(values)) {
      const keys = path.split(".");
      const at = keys.slice(0, -1).reduce((o, k) => (o[k] ??= {}), r.doc);
      at[keys.at(-1)] = { _object: false, _value: value, _type: "xsd:string", _writable: true };
    }
  };
  const template = () => Template.create({ name: "T", params: [{ path: PPP, value: SECRET, type: "xsd:string" }, { path: NTP, value: "pool.test", type: "xsd:string" }], createdBy: admin });
  const NAMES = ["X_HW_WPAKey", "X_ALU-COM_WPAKey", "X_ZTE-COM_PSK", "LOID", "Token", "ApiKey"].map(name => `${IGD}.X_VENDOR.${name}`);
  const provState = async r => (await Device.findById(r.device._id).lean()).provisioning?.state;
  // POST /preregistrations also matches in the background, so run until that is done too.
  const settled = async done => {
    for (let i = 0; i < 40 && !(await done()); i++) {
      await provisioner.tick();
      await new Promise(ok => setTimeout(ok, 25));
    }
  };
  const prereg = (who, body) => call(who, "", body, "/preregistrations");
  const LIVE = /already live. Only an admin/;
  const second = { admin: "admin2", noc: "noc2" };
  await signUp("admin", second.admin);
  await signUp("noc", second.noc);

  await step("pre-registration: NOC cannot apply a template to a live router, by serial or by MAC", async () => {
    const [r, tpl] = [await router(), await template()];
    await Device.updateOne({ _id: r.device._id }, { $set: { macAddress: "00:11:22:33:44:55" } });
    for (const id of [{ serialNumber: r.device.serialNumber.toLowerCase().padStart(4, "0") }, { macAddress: "00-11-22-33-44-55" }]) {
      if (id.serialNumber) await Device.updateOne({ _id: r.device._id }, { $set: { serialNumber: id.serialNumber.toUpperCase() } });
      const res = await prereg("noc", { ...id, templateId: String(tpl._id), customer: { name: "C", accountId: "A1" } });
      assert.equal(res.status, 403);
      assert.match(res.body.error, LIVE);
    }
    await provisioner.tick();
    assert.deepEqual([await PreRegistration.countDocuments(), await Customer.countDocuments(), nbi.posts], [0, 0, 0]);
  });

  await step("pre-registration: a removed router counts as live for NOC, because it may come back", async () => {
    const [r, tpl] = [await router(), await template()];
    await Device.updateOne({ _id: r.device._id }, { $set: { removedAt: new Date(), serialNumber: "GONE1" } });
    assert.equal((await prereg("noc", { serialNumber: "GONE1", templateId: String(tpl._id) })).status, 403);
  });

  await step("pre-registration: a live router whose MAC becomes known later is linked, but gets no template", async () => {
    const [r, tpl] = [await router(), await template()];
    put(r, { [PPP]: "", [NTP]: "" });
    assert.equal((await prereg("noc", { macAddress: "00:11:22:33:44:66", templateId: String(tpl._id), tags: "pilot" })).status, 201);
    await Device.updateOne({ _id: r.device._id }, { $set: { macAddress: "00:11:22:33:44:66" } });
    await provisioner.tick();
    const [device, pre, log] = [await Device.findById(r.device._id).lean(), await PreRegistration.findOne().lean(), await AuditLog.findOne({ action: "auto_provision" }).lean()];
    assert.deepEqual([device.tags, device.provisioning?.state, nbi.posts, pre.status, log.result], [["pilot"], undefined, 0, "matched", "failed"]);
    assert.match(pre.error, LIVE);
    assert.match(log.errorMessage, LIVE);
  });

  await step("pre-registration: NOC can still link a live router without a template, and prepare a new one with a template", async () => {
    const [live, tpl] = [await router(), await template()];
    await Device.updateOne({ _id: live.device._id }, { $set: { serialNumber: "LIVE1" } });
    assert.equal((await prereg("noc", { serialNumber: "LIVE1", tags: "vip" })).status, 201);
    assert.equal((await prereg("noc", { serialNumber: "NEW1", templateId: String(tpl._id) })).status, 201);
    const fresh = await router();
    put(fresh, { [PPP]: "", [NTP]: "" });
    await Device.updateOne({ _id: fresh.device._id }, { $set: { serialNumber: "NEW1" } });
    const tags = async () => (await Device.findById(live.device._id).lean()).tags;
    await settled(async () => (await tags()).length && (await provState(fresh)) === "queued");
    assert.deepEqual(await tags(), ["vip"]);
    assert.deepEqual([await provState(fresh), nbi.tasks.length, nbi.tasks[0].device], ["queued", 1, fresh.id]);
  });

  await step("pre-registration: an admin can use a live router, but not after losing the role", async () => {
    const tpl = await template();
    for (const [change, state] of [[{}, "queued"], [{ role: "noc" }, undefined], [{ isActive: false }, undefined]]) {
      const r = await router();
      put(r, { [PPP]: "", [NTP]: "" });
      const name = `boss${n}`;
      const id = await signUp("admin", name);
      const serialNumber = `LIVE-${n}`;
      await User.updateOne({ _id: id }, { $set: change });
      await Device.updateOne({ _id: r.device._id }, { $set: { serialNumber } });
      if (state) assert.equal((await prereg(name, { serialNumber, templateId: String(tpl._id) })).status, 201);
      else await PreRegistration.create({ serialNumber, template: tpl._id, createdBy: id });
      await settled(async () => (await PreRegistration.findOne({ serialNumber }).lean()).error || (await provState(r)) === "queued");
      assert.equal(await provState(r), state, JSON.stringify(change));
    }
  });

  await step("secrets: all extra parameter values are hidden from agents in the template list and the preview", async () => {
    await template();
    const values = async who => (await call(who, "", null, "/templates")).body[0].params.map(x => x.value);
    assert.deepEqual(await values("agent"), ["(hidden)", "(hidden)"]);
    assert.deepEqual(await values("noc"), [SECRET, "pool.test"]);
    const r = await router();
    put(r, { [PPP]: "", [NTP]: "" });
    const { _id } = await Template.findOne().lean();
    const preview = async who => (await call(who, `/${_id}/preview`, { deviceId: String(r.device._id) }, "/templates")).body.changes;
    assert.deepEqual(await preview("agent"), [`${PPP} → (set)`, `${NTP} → (set)`]);
    assert.deepEqual(await preview("noc"), [`${PPP} → ${SECRET}`, `${NTP} → pool.test`]);
    assert.equal((await call(second.admin, "", { name: "Copy", params: [{ path: PPP, value: "(hidden)" }] }, "/templates")).status, 400);
  });

  for (const end of ["applied", "failed"]) {
    await step(`secrets: a template that ${end} leaves no secret in the audit log, timeline or device record`, async () => {
      const r = await router();
      const tpl = await Template.create({ name: "T", params: [PPP, NTP, ...NAMES].map((path, i) => ({ path, value: `${SECRET}-${i}`, type: "xsd:string" })), createdBy: admin });
      put(r, Object.fromEntries(NAMES.map(path => [path, ""])));
      const wlan = `${IGD}.LANDevice.1.WLANConfiguration.1`;
      put(r, { [PPP]: "", [NTP]: "", [`${wlan}.SSID`]: "old", [`${wlan}.Enable`]: "1", [`${wlan}.PreSharedKey.1.KeyPassphrase`]: "" });
      const preview = await call("agent", `/${tpl._id}/preview`, { deviceId: String(r.device._id) }, "/templates");
      const applied = await call(second.admin, `/${r.device._id}/provision`, { templateId: String(tpl._id), reason: "test", password: "wifi-s3cret-88" });
      assert.equal(applied.status, 202);
      assert.ok(JSON.stringify(nbi.tasks[0].parameterValues).includes(SECRET), "the router still gets the value");
      r.doc._lastInform = new Date().toISOString();
      if (end === "failed") {
        fault(r, nbi.tasks[0]._id, "cwmp.9007");
        // As GenieACS stores it, from a router that repeats the value in its answer.
        Object.assign(nbi.faults[0], {
          detail: { faultCode: "9007", faultString: `Invalid value ${SECRET}-2` },
          provisions: JSON.stringify(nbi.tasks[0].parameterValues.map(([path, value]) => ["value", path, value]))
        });
      }
      else nbi.tasks = [];
      await provisioner.tick();
      assert.equal(await provState(r), end);
      const seen = [preview.body, applied.body, await AuditLog.find().lean(), await Device.find().lean()];
      for (const path of ["", `/${r.device._id}`, `/${r.device._id}/provisioning`, `/${r.device._id}/timeline`]) seen.push((await call("agent", path)).body);
      seen.push((await call("agent", "", null, "/audit")).body);
      const text = JSON.stringify(seen);
      for (const path of [PPP, NTP, ...NAMES]) assert.ok(text.includes(`${path} → (set)`), path);
      for (const secret of [SECRET, "wifi-s3cret-88"]) assert.ok(!text.includes(secret), secret);
    });
  }

  const WIFI = "wifi-s3cret-99";
  const WLAN = `${IGD}.LANDevice.1.WLANConfiguration.1`;
  const wifiRouter = async () => {
    const r = await router();
    put(r, { [`${WLAN}.SSID`]: "old", [`${WLAN}.Enable`]: "1", [`${WLAN}.PreSharedKey.1.KeyPassphrase`]: "" });
    return r;
  };
  const stored = async () => JSON.stringify([await Device.collection.find().toArray(), await PreRegistration.collection.find().toArray()]);
  const sentPassword = () => nbi.tasks.at(-1)?.parameterValues.find(([path]) => path.endsWith("KeyPassphrase"))?.[1];

  await step("Wi-Fi password: stored encrypted, shown only on request, sent to the router as typed", async () => {
    const [r, tpl] = [await wifiRouter(), await Template.create({ name: "W", createdBy: admin })];
    const made = await prereg(second.admin, { serialNumber: r.device.serialNumber.padStart(4, "0"), wifiPassword: WIFI });
    assert.deepEqual([made.status, made.body.wifiPassword], [201, WIFI]);
    assert.equal((await call(second.noc, `/${made.body._id}/secret`, null, "/preregistrations")).body.wifiPassword, WIFI);
    assert.equal((await call(second.admin, `/${r.device._id}/provision`, { templateId: String(tpl._id), reason: "test", password: WIFI })).status, 202);
    assert.equal(sentPassword(), WIFI);
    assert.equal((await call(second.noc, `/${r.device._id}/provisioning/secret`)).body.password, WIFI);
    const text = await stored();
    assert.ok(!text.includes(WIFI));
    assert.equal(text.match(/acs-wifi-password:v1:/g).length, 2);
  });

  await step("Wi-Fi password: a password from a pre-registration reaches the new router", async () => {
    const tpl = await Template.create({ name: "W", createdBy: admin });
    assert.equal((await prereg(second.noc, { serialNumber: "NEWWIFI1", wifiPassword: WIFI, templateId: String(tpl._id) })).status, 201);
    const r = await wifiRouter();
    await Device.updateOne({ _id: r.device._id }, { $set: { serialNumber: "NEWWIFI1", firstSeenAt: new Date() } });
    await settled(async () => (await provState(r)) === "queued");
    assert.equal(sentPassword(), WIFI);
    assert.ok(!(await stored()).includes(WIFI));
  });

  await step("Wi-Fi password: old plain records work, are encrypted once, and can be turned back", async () => {
    const { run } = require("../scripts/encryptWifi");
    const [r, tpl] = [await wifiRouter(), await Template.create({ name: "W", createdBy: admin })];
    const pre = (await PreRegistration.collection.insertOne({ serialNumber: "OLD1", status: "cancelled", wifiPassword: WIFI, createdBy: admin })).insertedId;
    await PreRegistration.collection.insertOne({ serialNumber: "OLD2", status: "cancelled", createdBy: admin });
    await Device.collection.updateOne({ _id: r.device._id }, { $set: { provisioning: { template: tpl._id, requestedBy: admin, state: "pending", requestedAt: new Date(), overrides: { ssid: "Home", password: WIFI } } } });
    await provisioner.tick();
    assert.equal(sentPassword(), WIFI);
    const before = await stored();

    const n = (plain, encrypted, changed) => ({ plain, encrypted, changed, failed: 0 });
    const both = x => ({ PreRegistration: x, Device: x });
    assert.deepEqual(await run(), both(n(1, 0, 0)));
    assert.equal(await stored(), before);
    assert.deepEqual(await run({ apply: true }), both(n(1, 0, 1)));
    assert.ok(!(await stored()).includes(WIFI));
    assert.deepEqual(await run({ apply: true }), both(n(0, 1, 0)));
    assert.equal((await call(second.noc, `/${pre}/secret`, null, "/preregistrations")).body.wifiPassword, WIFI);
    assert.equal((await call(second.noc, `/${r.device._id}/provisioning/secret`)).body.password, WIFI);
    await PreRegistration.collection.updateMany({}, { $unset: { revealed: "", updatedAt: "", __v: "", tags: "" } });
    assert.deepEqual(await run({ undo: true }), both(n(0, 1, 1)));
    assert.equal(await stored(), before);
  });

  await step("Wi-Fi password: with a wrong key nothing is sent, shown or changed", async () => {
    const { run } = require("../scripts/encryptWifi");
    const [r, tpl] = [await wifiRouter(), await Template.create({ name: "W", createdBy: admin })];
    await provisioner.request(r.device, { template: tpl._id, user: admin, overrides: { password: WIFI } });
    const [right, before] = [process.env.WIFI_ENC_KEY, await stored()];
    process.env.WIFI_ENC_KEY = "another-key-".padEnd(40, "y");
    try {
      assert.equal((await run({ undo: true })).Device.failed, 1);
      assert.equal(await stored(), before);
      const secret = await call(second.noc, `/${r.device._id}/provisioning/secret`);
      assert.deepEqual([secret.status, secret.body.password], [409, undefined]);
      await provisioner.tick();
      assert.deepEqual([await provState(r), nbi.posts], ["failed", 0]);
      assert.match((await Device.findById(r.device._id).lean()).provisioning.error, /Check WIFI_ENC_KEY/);
    } finally {
      process.env.WIFI_ENC_KEY = right;
    }
  });

  await step("secrets: the parameters page and captures hide every known name and the values inside faults", async () => {
    const r = await router();
    put(r, { ...Object.fromEntries(NAMES.map(path => [path, `${SECRET}-tree`])), [NTP]: "pool.test" });
    const taskId = queue(r, "setParameterValues");
    fault(r, taskId, "cwmp.9007");
    Object.assign(nbi.faults[0], { message: `Rejected ${SECRET}-fault`, provisions: JSON.stringify([["value", NAMES[0], `${SECRET}-fault`]]) });
    const [page, capture, faults, timeline] = [
      await call(second.noc, `/${r.device._id}/parameters`), await call(second.noc, `/${r.device._id}/capture`),
      await call("agent", `/${r.device._id}/faults`), await call("agent", `/${r.device._id}/timeline`)
    ];
    for (const { body } of [page, capture]) {
      const shown = new Map(body.parameters.map(x => [x.path, x.value]));
      for (const path of NAMES) assert.equal(shown.get(path), "(hidden)", path);
      assert.equal(shown.get(NTP), "pool.test");
    }
    assert.deepEqual([capture.body.faults[0].message, "provisions" in capture.body.faults[0]], ["Rejected (hidden)", false]);
    for (const { status, body } of [page, capture, faults, timeline]) {
      assert.equal(status, 200);
      assert.ok(!JSON.stringify(body).includes(SECRET));
    }
  });

  const PING = `${IGD}.IPPingDiagnostics`;
  await step("live diagnostics: an agent reads the stored result only, NOC may ask the router once at a time", async () => {
    const r = await router();
    put(r, { [`${PING}.DiagnosticsState`]: "Complete", [`${PING}.Host`]: "8.8.8.8" });
    await pending(r, "ping", 1);
    const path = `/${r.device._id}/diagnostics/ping`;
    assert.equal((await call("agent", path)).status, 200);
    assert.equal((await call("agent", `${path}?live=1`)).status, 403);
    assert.equal(nbi.posts, 0);
    assert.equal((await call(second.noc, `${path}?live=1`)).status, 200);
    assert.equal(nbi.posts, 1);
    assert.equal((await call(second.noc, `${path}?live=1`)).status, 409);
    nbi.tasks = [];
    queue(r, "setParameterValues", { parameterValues: [[`${PING}.DiagnosticsState`, "Requested", "xsd:string"]] });
    assert.equal((await call(second.noc, `${path}?live=1`)).status, 409);
    assert.equal(nbi.posts, 1);
    assert.equal((await call(second.noc, path)).status, 200, "the stored result stays readable");
  });

  await step("live diagnostics: shares the limit of 20 actions a minute with tests", async () => {
    await signUp("noc", "fast");
    const r = await router();
    put(r, { [`${PING}.DiagnosticsState`]: "Complete" });
    const path = `/${r.device._id}/diagnostics/ping`;
    for (let i = 0; i < 20; i++) assert.notEqual((await call("fast", `${path}?live=1`)).status, 429, `request ${i + 1}`);
    assert.equal((await call("fast", `${path}?live=1`)).status, 429);
    assert.equal((await call("fast", path, { host: "8.8.8.8" })).status, 429, "running a test uses the same limit");
    assert.equal((await call("fast", path)).status, 200);
  });

  await step("factory reset: refused when the router model does not support it", async () => {
    const r = await router();
    const send = () => call(second.admin, `/${r.device._id}/factory-reset`, { reason: "test", confirmSerial: r.device.serialNumber });
    const card = async () => (await call("agent", `/${r.device._id}/firmware`)).body.resetSupported;
    const profile = await DeviceProfile.create({ manufacturer: "Test", productClass: "Test", supportsFactoryReset: false });
    const refused = await send();
    assert.equal(refused.status, 422);
    assert.match(refused.body.error, /disabled in the profile/);
    assert.deepEqual([nbi.posts, await AuditLog.countDocuments(), await card()], [0, 0, false]);
    await DeviceProfile.updateOne({ _id: profile._id }, { $set: { supportsFactoryReset: true } });
    assert.deepEqual([(await send()).status, nbi.posts, await card()], [202, 1, true]);
    await DeviceProfile.deleteMany({});
    nbi.tasks = [];
    assert.equal((await send()).status, 202, "a model without a profile is allowed, as before");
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
