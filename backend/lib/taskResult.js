const genie = require("../genieacsClient");
const { isOnline } = require("./telemetry");

const H = 3600e3;
const TIMEOUT_H = { reboot: 2, factory_reset: 6 };
const GIVE_UP_MS = 7 * 24 * H;
const LABEL = { reboot: "reboot", factory_reset: "factory reset" };
const TASK_NAME = { reboot: "reboot", factory_reset: "factoryReset" };

const findFault = (faults, deviceId, taskId) => faults.find(f => f._id === `${deviceId}:task_${taskId}`) || null;
const faultText = f => `${f.code} ${f.detail?.faultString || f.message || ""}`.trim();

// "cancelled": removed before it finished. "gone": GenieACS no longer had it. Throws if GenieACS did not confirm.
async function cancel(deviceId, taskId) {
  try {
    if (await genie.deleteTask(taskId)) return "cancelled";
    if (deviceId) await genie.deleteFault(`${deviceId}:task_${taskId}`);
    return "gone";
  } catch (err) {
    if (err.response?.status !== 503) throw err;
    throw Object.assign(new Error("The router is talking to GenieACS right now. Try again in a minute."), { status: 409 });
  }
}

async function afterTaskLeft(log, device, now) {
  if (!device || device.removedAt) return { failed: "The router was removed from GenieACS" };
  const doc = await genie.getDevice(device.genieacsDeviceId, ["_lastInform", "_lastBoot", "_lastBootstrap"]);
  // The monitor sets removedAt once it trusts the device list, so do not decide that here.
  if (!doc) return { waiting: "GenieACS does not list this router right now" };
  const restartedAt = new Date(Math.max(...[doc._lastBoot, doc._lastBootstrap, device.lastBootAt].map(d => (d ? +new Date(d) : 0))));
  if (restartedAt > log.timestamp) return { restartedAt };
  const lastInform = new Date(doc._lastInform || 0);
  if (lastInform < log.timestamp) return { failed: "The task was removed from GenieACS before the router checked in" };
  if (isOnline(lastInform, device.informInterval, now)) return { failed: `The router is online but did not restart after the ${LABEL[log.action]}` };
  const waiting = "The router took the command but has not come back yet. Check its power and that the OLT re-pushed the ACS URL.";
  return now - log.timestamp > GIVE_UP_MS ? { failed: "The router took the command but did not come back within 7 days" } : { waiting };
}

// Outcome of a pending reboot or factory reset: { restartedAt }, { failed }, { waiting }, or null for "too early to say".
// Throws when GenieACS cannot be asked or does not confirm a cancel, so the caller keeps the action pending.
async function settle(log, device, now = new Date()) {
  const id = device?.genieacsDeviceId;
  const taskId = log.details?.taskId || (id && (await genie.getTasks(id)).find(t => t.name === TASK_NAME[log.action])?._id);
  const fault = id && taskId ? findFault(await genie.getFaults(id), id, taskId) : null;
  if (fault) {
    // GenieACS retries a failed task, so it must go before we report anything.
    await cancel(id, taskId);
    if (String(fault.code).startsWith("cwmp.")) return { failed: `Router rejected the ${LABEL[log.action]}: ${faultText(fault)}` };
  }
  if (log.action === "factory_reset" && device?.online && device.lastBootAt > log.timestamp) return { restartedAt: device.lastBootAt };
  if (now - log.timestamp <= TIMEOUT_H[log.action] * H) return null;
  if (taskId && !fault && (await cancel(id, taskId)) === "cancelled") {
    return { failed: `Not run within ${TIMEOUT_H[log.action]} h (the router did not check in). The task was cancelled.` };
  }
  return afterTaskLeft(log, device, now);
}

module.exports = { cancel, settle, findFault, faultText };
