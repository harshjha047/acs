const genie = require("../genieacsClient");
const Device = require("../models/Device");
const Customer = require("../models/Customer");
const PreRegistration = require("../models/PreRegistration");
const Template = require("../models/ProvisioningTemplate");
const AuditLog = require("../models/AuditLog");
const User = require("../models/User");
const { can } = require("./permissions");
const p = require("./provisioning");
const wifi = require("./wifiSecret");
const { cancel, findFault, faultText } = require("./taskResult");

const BATCH = 20;
const WAIT_MS = 6 * 3600 * 1000;
const QUEUE_MS = 24 * 3600 * 1000;
const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const conflict = msg => Object.assign(new Error(msg), { status: 409 });

async function request(device, { template, preRegistration = null, user, overrides = {} }) {
  if (["pending", "queued"].includes(device.provisioning?.state)) throw conflict("Provisioning is already in progress for this device");
  const tpl = template?._id ? template : await Template.findById(template).lean();
  if (!tpl || tpl.isActive === false) throw Object.assign(new Error("Template not found or inactive"), { status: 400 });
  const o = Object.fromEntries(Object.entries(overrides).filter(([, v]) => v));
  if (tpl.wifi?.password === "generate" && !o.password) o.password = p.generatePassword();
  if (o.password) o.password = wifi.seal(o.password);
  const provisioning = { template: tpl._id, preRegistration, requestedBy: user, state: "pending", overrides: o, requestedAt: new Date() };
  const res = await Device.updateOne(
    { _id: device._id, "provisioning.state": { $nin: ["pending", "queued"] } },
    { $set: { provisioning }, ...(tpl.tags?.length && { $addToSet: { tags: { $each: tpl.tags } } }) }
  );
  if (!res.matchedCount) throw conflict("Provisioning is already in progress for this device");
  return provisioning;
}

async function finish(device, state, { error = null, changes } = {}) {
  const set = { "provisioning.state": state, "provisioning.finishedAt": new Date(), "provisioning.error": error };
  if (changes) set["provisioning.changes"] = changes;
  await Device.updateOne({ _id: device._id }, { $set: set });
  if (device.provisioning?.auditId) {
    await AuditLog.updateOne({ _id: device.provisioning.auditId }, { $set: { result: state === "applied" ? "success" : "failed", ...(error && { errorMessage: error }) } });
  }
}

async function contextOf(device) {
  const customer = device.customer ? await Customer.findById(device.customer, "accountId phone name").lean() : null;
  return { serialNumber: device.serialNumber, macAddress: device.macAddress, customer };
}

async function claim(device) {
  const now = new Date();
  const res = await Device.updateOne(
    { _id: device._id, "provisioning.state": "pending", $or: [{ "provisioning.claimedAt": null }, { "provisioning.claimedAt": { $lt: new Date(now - 120000) } }] },
    { $set: { "provisioning.claimedAt": now } }
  );
  return res.modifiedCount === 1;
}

async function processOne(device, { connectionRequest = false } = {}) {
  if (!(await claim(device))) return null;
  const prov = device.provisioning;
  const template = await Template.findById(prov.template).lean();
  if (!template) return finish(device, "failed", { error: "Template was deleted" });
  const doc = await genie.getDevice(device.genieacsDeviceId);
  if (!doc) return finish(device, "failed", { error: "Device not found in GenieACS" });

  let plan;
  try {
    const overrides = { ...prov.overrides, password: wifi.open(prov.overrides?.password) };
    plan = p.plan(doc, template, { overrides, ctx: await contextOf(device) });
  } catch (err) {
    return finish(device, "failed", { error: err.message });
  }
  if (plan.waiting) {
    if (Date.now() - new Date(prov.requestedAt) > WAIT_MS) return finish(device, "failed", { error: `${plan.waiting} after 6 h` });
    await Device.updateOne({ _id: device._id }, { $set: { "provisioning.claimedAt": null } });
    return null;
  }
  const error = plan.skipped.length ? `Skipped: ${plan.skipped.join("; ")}` : null;
  if (!plan.values.length) return finish(device, "applied", { error, changes: ["No parameter changes"] });

  const log = await AuditLog.create({
    user: prov.requestedBy, device: device._id, action: "auto_provision",
    details: { template: template.name, templateId: template._id, preRegistration: prov.preRegistration, changes: plan.changes, skipped: plan.skipped }
  });
  device.provisioning.auditId = log._id;
  try {
    const { outcome, task } = await genie.queueTask(
      device.genieacsDeviceId,
      { name: "setParameterValues", parameterValues: plan.values },
      { connectionRequest, timeout: 8000 }
    );
    await AuditLog.updateOne({ _id: log._id }, { $set: { "details.outcome": outcome, "details.taskId": task?._id } });
    await Device.updateOne({ _id: device._id }, {
      $set: { "provisioning.auditId": log._id, "provisioning.taskId": task?._id, "provisioning.changes": plan.changes, "provisioning.error": error }
    });
    if (outcome === "success") return finish(device, "applied", { error, changes: plan.changes });
    await Device.updateOne({ _id: device._id }, { $set: { "provisioning.state": "queued", "provisioning.queuedAt": new Date() } });
    return "queued";
  } catch (err) {
    return finish(device, "failed", { error: err.message, changes: plan.changes });
  }
}

async function checkQueued(device) {
  const { taskId, queuedAt, requestedAt } = device.provisioning;
  const id = device.genieacsDeviceId;
  const [tasks, faults] = await Promise.all([genie.getTasks(id), genie.getFaults(id)]);
  const fault = findFault(faults, id, taskId);
  if (fault) {
    // GenieACS retries a failed task, so it must go before we report the failure.
    await cancel(id, taskId);
    return finish(device, "failed", { error: `Device fault ${faultText(fault)}` });
  }
  if (tasks.some(t => String(t._id) === String(taskId))) {
    if (Date.now() - new Date(queuedAt) <= QUEUE_MS) return null;
    if ((await cancel(id, taskId)) === "cancelled") return finish(device, "failed", { error: "Not executed within 24 h (device did not check in). The task was cancelled." });
  }
  const doc = await genie.getDevice(id, ["_lastInform"]);
  // The monitor sets removedAt once it trusts the device list, so do not decide that here.
  if (!doc) return device.removedAt ? finish(device, "failed", { error: "The router was removed from GenieACS" }) : null;
  if (doc._lastInform && new Date(doc._lastInform) < new Date(requestedAt)) return finish(device, "failed", { error: "The task was removed from GenieACS before the router checked in" });
  return finish(device, "applied", { error: device.provisioning.error });
}

const LIVE_ROUTER = "This router is already live. Only an admin can apply a template to it.";

function findDevice({ serialNumber, macAddress }, filter = { removedAt: null }) {
  const or = [
    ...(serialNumber ? [{ serialNumber: new RegExp(`^${escapeRe(serialNumber)}$`, "i") }] : []),
    ...(macAddress ? [{ macAddress }] : [])
  ];
  return or.length ? Device.findOne({ ...filter, $or: or }) : null;
}

// Pre-registration is for new routers. For one we knew before, its author must be allowed to apply templates directly.
async function mayApply(pre, device) {
  if (device.firstSeenAt > pre.createdAt) return true;
  const author = await User.findById(pre.createdBy, "role isActive").lean();
  return !!author?.isActive && can(author.role, "device.provision");
}

async function matchPreRegistrations() {
  const waiting = await PreRegistration.find({ status: "waiting" }).select("+wifiPassword").lean();
  let matched = 0;
  for (const pre of waiting) {
    const device = await findDevice(pre);
    if (!device) continue;
    const claimed = await PreRegistration.updateOne({ _id: pre._id, status: "waiting" }, { $set: { status: "matched", device: device._id, matchedAt: new Date() } });
    if (!claimed.modifiedCount) continue;
    matched++;
    const set = {};
    if (pre.customer && String(device.customer) !== String(pre.customer)) set.customer = pre.customer;
    await Device.updateOne({ _id: device._id }, { ...(Object.keys(set).length && { $set: set }), ...(pre.tags?.length && { $addToSet: { tags: { $each: pre.tags } } }) });
    if (set.customer) {
      await AuditLog.create({ user: pre.createdBy, device: device._id, action: "customer_link", result: "success", details: { from: device.customer, to: pre.customer, preRegistration: pre._id } });
    }
    if (pre.template) {
      const error = !(await mayApply(pre, device)) ? LIVE_ROUTER : await request(device, {
        template: pre.template, preRegistration: pre._id, user: pre.createdBy,
        overrides: { ssid: pre.ssid, ssid5: pre.ssid5, password: pre.wifiPassword }
      }).then(() => null, err => err.message);
      if (error) {
        console.error("provisioner: pre-registration", pre._id, error);
        await PreRegistration.updateOne({ _id: pre._id }, { $set: { error } });
        await AuditLog.create({ user: pre.createdBy, device: device._id, action: "auto_provision", result: "failed", errorMessage: error, details: { templateId: pre.template, preRegistration: pre._id } });
      }
    }
  }
  return matched;
}

async function autoApply() {
  const templates = await Template.find({ isActive: true, autoApplyToNew: true, armedAt: { $ne: null } }).lean();
  if (!templates.length) return 0;
  const since = new Date(Math.min(...templates.map(t => new Date(t.armedAt))));
  const devices = await Device.find({ removedAt: null, "provisioning.state": null, firstSeenAt: { $gte: since } }).limit(BATCH);
  let n = 0;
  for (const device of devices) {
    const tpl = p.matchTemplate(templates.filter(t => new Date(t.armedAt) <= device.firstSeenAt), device);
    if (!tpl) continue;
    await request(device, { template: tpl, user: tpl.createdBy }).then(() => n++, () => {});
  }
  return n;
}

async function step(name, fn) {
  try {
    return await fn();
  } catch (err) {
    console.error(`provisioner ${name}:`, err.message);
    return null;
  }
}

async function tick() {
  const matched = await step("match", matchPreRegistrations);
  const auto = await step("auto", autoApply);
  let processed = 0, checked = 0;
  await step("pending", async () => {
    for (const d of await Device.find({ "provisioning.state": "pending", removedAt: null }).select("+provisioning.overrides").sort({ "provisioning.requestedAt": 1 }).limit(BATCH)) {
      if (await step("process", () => processOne(d))) processed++;
    }
  });
  await step("queued", async () => {
    for (const d of await Device.find({ "provisioning.state": "queued" }).sort({ "provisioning.queuedAt": 1 }).limit(BATCH * 5)) {
      await step("check", () => checkQueued(d));
      checked++;
    }
  });
  return { matched, auto, processed, checked };
}

module.exports = { LIVE_ROUTER, findDevice, request, finish, processOne, checkQueued, matchPreRegistrations, autoApply, tick };
