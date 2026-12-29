const genie = require("../genieacsClient");
const Device = require("../models/Device");
const DeviceProfile = require("../models/DeviceProfile");
const AuditLog = require("../models/AuditLog");
const Release = require("../models/FirmwareRelease");
const Rollout = require("../models/FirmwareRollout");
const Job = require("../models/FirmwareJob");
const fw = require("./firmware");
const { settle, cancel } = require("./taskResult");

const env = (k, d) => Number(process.env[k] || d);
const TZ = () => process.env.FIRMWARE_WINDOW_TZ || "Asia/Kolkata";
const MAX_SEND = () => env("FIRMWARE_MAX_SEND", 20);
// A wrong value must never mean "no limit".
const MAX_ACTIVE = () => {
  const n = env("FIRMWARE_MAX_ACTIVE", 5);
  return Number.isInteger(n) && n > 0 ? n : 5;
};
const STUCK_MS = 5 * 60e3;
const APPLY_MS = () => env("FIRMWARE_APPLY_TIMEOUT_MIN", 60) * 60e3;
const PICKUP_MS = () => env("FIRMWARE_PICKUP_TIMEOUT_H", 24) * 3600e3;
// Closes 2 minutes early: this check runs once a minute, and no router may take an update after the window.
const windowOpen = (r, now) => [0, 2].every(min => fw.inWindow(r.window, new Date(+now + min * 60e3), TZ()));
const HW_PATHS = ["InternetGatewayDevice.DeviceInfo.HardwareVersion", "Device.DeviceInfo.HardwareVersion"];

const profileOf = d => DeviceProfile.findOne({ manufacturer: d.manufacturer, productClass: d.productClass }).lean();

async function hardwareVersion(device) {
  const doc = await genie.getDevice(device.genieacsDeviceId, HW_PATHS).catch(() => null);
  for (const p of HW_PATHS) {
    const v = p.split(".").reduce((n, k) => n?.[k], doc)?._value;
    if (v) return String(v);
  }
  return null;
}

// Error text when the limit of routers updating at once is reached, otherwise null.
async function limitReached() {
  const active = await Job.countDocuments({ state: { $in: fw.ACTIVE } });
  return active >= MAX_ACTIVE() ? `${active} routers are updating now and the limit is ${MAX_ACTIVE()}. Try again when one has finished.` : null;
}

// Cancel the GenieACS task before calling this with a final state.
async function finishJob(job, patch) {
  await Job.updateOne({ _id: job._id }, { $set: patch });
  if (job.auditId && ["applied", "failed", "skipped"].includes(patch.state)) {
    await AuditLog.updateOne({ _id: job.auditId }, {
      $set: { result: patch.state === "applied" ? "success" : "failed", "details.state": patch.state, ...(patch.error && { errorMessage: patch.error }) }
    });
  }
}

async function send(job, release, { connectionRequest = false, user } = {}) {
  const device = await Device.findById(job.device).lean();
  const check = fw.eligibility(device || { removedAt: true }, release, { profile: device && (await profileOf(device)), hardwareVersion: device && (await hardwareVersion(device)) });
  if (!check.ok) {
    await finishJob(job, { state: "skipped", error: check.reason, finishedAt: new Date() });
    return { state: "skipped", error: check.reason };
  }
  const log = await AuditLog.create({
    user: user || job.requestedBy, device: device._id, action: "firmware_push",
    details: { release: release._id, fileName: release.fileName, from: device.softwareVersion, to: release.version, rollout: job.rollout || undefined, wave: job.wave ?? undefined, reason: job.reason }
  });
  const base = { auditId: log._id, fromVersion: device.softwareVersion, toVersion: release.version, sentAt: new Date() };
  // Saved first, so a restart in the middle of sending leaves a trace for settleQueued.
  await Job.updateOne({ _id: job._id }, { $set: base });
  try {
    const { outcome, task } = await genie.download(device.genieacsDeviceId, release.fileName, fw.FILE_TYPE, { connectionRequest, timeout: 8000 });
    const patch = { ...base, taskId: task?._id, state: outcome === "success" ? "downloading" : "sent", ...(outcome === "success" && { executedAt: new Date() }) };
    await Job.updateOne({ _id: job._id }, { $set: patch });
    await AuditLog.updateOne({ _id: log._id }, { $set: { "details.taskId": task?._id, "details.outcome": outcome } });
    return patch;
  } catch (err) {
    // No clear answer: GenieACS may have the task. The job stays queued and settleQueued finds out.
    if (!(err.status < 500)) {
      console.error("firmware: no clear answer from GenieACS, will check:", err.message);
      return { state: "queued" };
    }
    await finishJob({ ...job, auditId: log._id }, { ...base, state: "failed", error: err.message, finishedAt: new Date() });
    return { state: "failed", error: err.message };
  }
}

// A job left in "queued" by an API restart or a lost answer.
async function settleQueued(job) {
  const [device, release] = await Promise.all([Device.findById(job.device, "genieacsDeviceId lastInformAt").lean(), Release.findById(job.release, "fileName").lean()]);
  const task = device && release && (await genie.getTasks(device.genieacsDeviceId)).find(t => t.name === "download" && t.fileName === release.fileName);
  if (task) {
    await Job.updateOne({ _id: job._id }, { $set: { state: "sent", taskId: task._id, sentAt: job.sentAt || job.createdAt, toVersion: job.toVersion || release.version } });
    if (job.auditId) await AuditLog.updateOne({ _id: job.auditId }, { $set: { "details.taskId": task._id } });
    return;
  }
  // The router checked in after we sent it, so it may have the image already.
  if (job.sentAt && device?.lastInformAt > job.sentAt) return Job.updateOne({ _id: job._id }, { $set: { state: "downloading", executedAt: job.sentAt } });
  await finishJob(job, { state: "skipped", error: "It was never sent to the router. You can start it again.", finishedAt: new Date() });
  // A rollout takes each router once, so drop the record and let it pick this router again.
  if (job.rollout) await Job.deleteOne({ _id: job._id });
}

async function check(job, now) {
  const device = await Device.findById(job.device, "softwareVersion lastBootAt lastInformAt online removedAt genieacsDeviceId").lean();
  let taskPending = false, fault = null;
  if (device && job.taskId) {
    const id = device.genieacsDeviceId;
    const [tasks, faults] = await Promise.all([
      job.state === "sent" ? genie.getTasks(id) : [],
      genie.getFaults(id)
    ]);
    taskPending = tasks.some(t => String(t._id) === String(job.taskId));
    fault = faults.find(f => f._id === `${id}:task_${job.taskId}`) || null;
  }
  const next = fw.nextJobState(job, { device, taskPending, fault, now, applyTimeoutMs: APPLY_MS(), pickupTimeoutMs: PICKUP_MS() });
  if (!next) return null;
  if (fw.TERMINAL.includes(next.state)) {
    // Throws if GenieACS does not confirm: the job keeps its state and the next run tries again.
    const result = job.taskId && (await cancel(device?.genieacsDeviceId, job.taskId));
    if (!(taskPending && !fault && next.state === "failed" && result === "gone")) {
      await finishJob(job, next);
      return next.state;
    }
    // The router took the task just before the cancel.
    Object.assign(next, { state: "downloading", executedAt: now });
    delete next.error;
    delete next.finishedAt;
  }
  await Job.updateOne({ _id: job._id }, { $set: next });
  return next.state;
}

async function rolloutCounts(rolloutId, wave) {
  const match = { rollout: rolloutId, ...(wave !== undefined && { wave }) };
  return fw.counts(await Job.aggregate([{ $match: match }, { $group: { _id: "$state", n: { $sum: 1 } } }, { $project: { state: "$_id", n: 1 } }]));
}

// Downloads the routers have not taken yet. Without a confirmed cancel a job stays "sent" and the next run tries again.
async function cancelWaiting(rolloutId, now, windowClosed = false) {
  for (const job of await Job.find({ rollout: rolloutId, state: "sent" }).lean()) {
    try {
      const device = await Device.findById(job.device, "genieacsDeviceId").lean();
      // "gone" means the router took it: check() follows it from there.
      if ((await cancel(device?.genieacsDeviceId, job.taskId)) !== "cancelled") continue;
      if (!windowClosed) {
        await finishJob(job, { state: "skipped", error: "Rollout halted", finishedAt: now });
        continue;
      }
      // A rollout takes each router once, so drop the record and let the next window pick this router again.
      await Job.deleteOne({ _id: job._id });
      await AuditLog.updateOne({ _id: job.auditId }, { $set: { result: "cancelled", errorMessage: "The rollout window closed before the router checked in. It can be picked again in the next window." } });
    } catch (err) {
      console.error("firmware: could not cancel a waiting download, will retry:", err.message);
    }
  }
}

async function halt(rollout, { by = null, note }) {
  const now = new Date();
  const res = await Rollout.updateOne({ _id: rollout._id, status: { $in: ["running", "paused", "draft"] } }, {
    $set: { status: "halted", finishedAt: now }, $push: { history: { op: "halt", by, at: now, note } }
  });
  if (!res.modifiedCount) return false;
  await cancelWaiting(rollout._id, now);
  return true;
}

async function advance(rollout, now) {
  const release = await Release.findById(rollout.release).lean();
  if (!release || release.status !== "approved") return halt(rollout, { note: "Release is no longer approved" });
  const all = await rolloutCounts(rollout._id);
  const wave = await rolloutCounts(rollout._id, rollout.currentWave);
  for (const [c, where] of [[wave, `Wave ${rollout.currentWave + 1}`], [all, "Whole rollout"]]) {
    if (fw.shouldHalt(c, rollout.maxFailPct)) {
      return halt(rollout, { note: `${where}: failure rate ${fw.failPct(c).toFixed(1)}% > ${rollout.maxFailPct}% (${c.failed} failed, ${c.applied} applied)` });
    }
  }

  const used = fw.ACTIVE.reduce((n, s) => n + wave[s], 0) + wave.applied + wave.failed;
  let need = fw.waveSize(rollout) - used;
  const done = await Job.distinct("device", { rollout: rollout._id });
  const busy = await Job.distinct("device", { state: { $in: fw.ACTIVE } });
  const filter = fw.candidateFilter(release, rollout, [...done, ...busy]);

  if (need > 0 && windowOpen(rollout, now)) {
    const devices = await Device.find({ ...filter, online: true }, "_id").sort({ lastInformAt: -1 }).limit(Math.min(need, MAX_SEND())).lean();
    for (const d of devices) {
      // Asked again for every router: someone may have halted the rollout or started another upgrade meanwhile.
      if ((await limitReached()) || !(await Rollout.exists({ _id: rollout._id, status: "running" }))) break;
      const job = await Job.create({ rollout: rollout._id, release: release._id, device: d._id, wave: rollout.currentWave, requestedBy: rollout.createdBy })
        .catch(err => (err.code === 11000 ? null : Promise.reject(err)));
      if (!job) continue;
      const r = await send({ ...job.toObject(), reason: rollout.reason }, release, { user: rollout.createdBy });
      if (r.state !== "skipped") need--;
      if (r.state === "queued") break;
    }
  }

  if (await Job.exists({ rollout: rollout._id, wave: rollout.currentWave, state: { $in: fw.ACTIVE } })) return null;
  const remaining = await Device.countDocuments(fw.candidateFilter(release, rollout, await Job.distinct("device", { rollout: rollout._id })));
  const last = rollout.currentWave >= rollout.waves.length - 1;
  if (!remaining || (last && need <= 0)) {
    await Rollout.updateOne({ _id: rollout._id, status: "running" }, { $set: { status: "done", finishedAt: now }, $push: { history: { op: "done", at: now, note: remaining ? `${remaining} devices not covered by waves` : "No eligible devices left" } } });
    return "done";
  }
  if (need <= 0) {
    await Rollout.updateOne({ _id: rollout._id, status: "running" }, { $set: { status: "paused" }, $push: { history: { op: "wave_done", at: now, note: `Wave ${rollout.currentWave + 1} complete. Review, then promote.` } } });
    return "paused";
  }
  return null;
}

async function closeFactoryReset(log, now) {
  const device = await Device.findById(log.device).select("+provisioning.overrides").lean();
  const r = await settle(log, device, now);
  if (r?.failed) await AuditLog.updateOne({ _id: log._id }, { $set: { result: "failed", errorMessage: r.failed } });
  if (r?.waiting) await AuditLog.updateOne({ _id: log._id }, { $set: { errorMessage: r.waiting } });
  if (!r?.restartedAt) return;
  const downtimeSec = Math.max(0, Math.round((r.restartedAt - Math.max(+log.timestamp, +new Date(log.details?.executedAt || 0))) / 1000));
  let reprovision = null;
  if (log.details?.reprovision && device.provisioning?.template) {
    const provisioner = require("./provisioner");
    reprovision = await provisioner.request(device, {
      template: device.provisioning.template, preRegistration: device.provisioning.preRegistration, user: log.user, overrides: device.provisioning.overrides || {}
    }).then(() => "requested", err => `skipped: ${err.message}`);
  }
  await AuditLog.updateOne({ _id: log._id }, {
    $set: { result: "success", "details.completedAt": r.restartedAt, "details.downtimeSec": downtimeSec, ...(reprovision && { "details.reprovisionResult": reprovision }) },
    $unset: { errorMessage: "" }
  });
}

async function firmwareTick(now = new Date()) {
  const out = { checked: 0, rollouts: 0, errors: 0 };
  const guard = async fn => fn().catch(err => { out.errors++; console.error("firmware:", err.message); });
  let stopped = [];
  await guard(async () => {
    const waiting = await Job.distinct("rollout", { state: { $in: ["queued", "sent"] }, rollout: { $ne: null } });
    stopped = (await Rollout.find({ _id: { $in: waiting } }, "status window").lean()).filter(r => r.status === "halted" || !windowOpen(r, now));
  });
  await guard(async () => {
    // Only this loop sends rollout jobs, so a queued one of a stopped rollout is not being sent now and need not wait.
    const due = [{ updatedAt: { $lt: new Date(now - STUCK_MS) } }, { rollout: { $in: stopped.map(r => r._id) } }];
    for (const job of await Job.find({ state: "queued", $or: due }).limit(500).lean()) await guard(() => settleQueued(job));
  });
  await guard(async () => {
    for (const r of stopped) await cancelWaiting(r._id, now, r.status !== "halted");
  });
  await guard(async () => {
    for (const job of await Job.find({ state: { $in: ["sent", "downloading", "rebooting"] } }).sort({ sentAt: 1 }).limit(500).lean()) {
      await guard(() => check(job, now));
      out.checked++;
    }
  });
  await guard(async () => {
    for (const r of await Rollout.find({ status: "running" }).lean()) {
      await guard(() => advance(r, now));
      out.rollouts++;
    }
  });
  await guard(async () => {
    for (const log of await AuditLog.find({ action: "factory_reset", result: "pending" }).lean()) await guard(() => closeFactoryReset(log, now));
  });
  return out;
}

module.exports = { tick: firmwareTick, send, check, finishJob, limitReached, advance, halt, rolloutCounts, hardwareVersion, profileOf };
