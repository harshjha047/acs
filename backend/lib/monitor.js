const genie = require("../genieacsClient");
const Device = require("../models/Device");
const DeviceProfile = require("../models/DeviceProfile");
const DeviceEvent = require("../models/DeviceEvent");
const Telemetry = require("../models/Telemetry");
const AuditLog = require("../models/AuditLog");
const Alert = require("../models/Alert");
const t = require("./telemetry");
const { reconcile } = require("./alertSync");
const { settle } = require("./taskResult");

const PAGE = 500;
const INTERVAL = () => Number(process.env.MONITOR_INTERVAL_SEC || 60) * 1000;
const SAMPLE_MIN = () => Number(process.env.TELEMETRY_MIN_SEC || 300) * 1000;
const keyOf = (m, p) => `${m}\u0000${p}`;

const status = { running: false, lastRunAt: null, durationMs: null, devices: 0, events: 0, samples: 0, error: null };

function projection(profiles) {
  const extra = profiles.flatMap(p => Object.values(p.parameterMap || {})).filter(v => typeof v === "string");
  return [...new Set([...t.PROJECTION, ...extra])];
}

async function* pages(fields) {
  for (let skip = 0; ; skip += PAGE) {
    const batch = await genie.listDevices({}, fields, { skip, limit: PAGE, sort: { _id: 1 } });
    if (batch.length) yield batch;
    if (batch.length < PAGE) return;
  }
}

async function register(doc) {
  const id = doc._deviceId || {};
  const dev = await Device.findOneAndUpdate(
    { genieacsDeviceId: doc._id },
    {
      $setOnInsert: {
        genieacsDeviceId: doc._id,
        serialNumber: id._SerialNumber || doc._id,
        manufacturer: id._Manufacturer || id._OUI || "unknown",
        productClass: id._ProductClass || "unknown",
        oui: id._OUI || "unknown"
      }
    },
    { upsert: true, returnDocument: "after", lean: true }
  );
  return dev;
}

async function settleReboots(now) {
  for (const log of await AuditLog.find({ action: "reboot", result: "pending" }).lean()) {
    try {
      const r = await settle(log, await Device.findById(log.device).lean(), now);
      if (r?.failed) await AuditLog.updateOne({ _id: log._id }, { $set: { result: "failed", errorMessage: r.failed } });
      if (r?.waiting) await AuditLog.updateOne({ _id: log._id }, { $set: { errorMessage: r.waiting } });
      if (r?.restartedAt) await AuditLog.updateOne({ _id: log._id }, { $set: { result: "success", "details.completedAt": r.restartedAt }, $unset: { errorMessage: "" } });
    } catch (err) {
      console.error("reboot check, will retry:", err.message);
    }
  }
}

async function closeReboots(boots) {
  for (const { device, at, prevInform } of boots) {
    const log = await AuditLog.findOne({ device, action: "reboot", result: "pending", timestamp: { $lte: at, $gte: new Date(at - 6 * 3600 * 1000) } }).sort({ timestamp: -1 });
    if (!log) continue;
    const executedAt = Math.max(log.timestamp.getTime(), prevInform ? new Date(prevInform).getTime() : 0);
    const downtimeSec = Math.max(0, Math.round((at - executedAt) / 1000));
    log.result = "success";
    log.errorMessage = undefined;
    log.details = { ...log.details, completedAt: at, downtimeSec };
    await log.save();
    await DeviceEvent.updateOne({ device, type: "boot", at }, { $set: { "details.cause": "acs_reboot", "details.auditId": log._id, "details.downtimeSec": downtimeSec } });
  }
}

const MONITOR_TYPES = ["offline", "low_rx", "reboot_loop", "unknown_device"];

async function syncAlerts(states, now, hold) {
  const since = new Date(now - 3600 * 1000);
  const loops = await DeviceEvent.aggregate([{ $match: { type: "boot", at: { $gte: since } } }, { $group: { _id: "$device", n: { $sum: 1 } } }]);
  const boots = new Map(loops.map(l => [String(l._id), l.n]));
  const desired = states.flatMap(s => t.alertsFor({ ...s, boots: boots.get(String(s.device)) || 0, now }).map(a => ({ device: s.device, ...a })));
  await reconcile(desired, MONITOR_TYPES, now, { hold });
}

// One router can go missing for a normal reason. All of them, or several and over 20%, means a bad answer from GenieACS.
const listIsShort = (missing, total) => missing > 0 && (missing === total || (missing > 1 && missing / total > 0.2));

async function run() {
  if (status.running) return status;
  status.running = true;
  const started = Date.now();
  const now = new Date();
  let devices = 0, eventCount = 0, sampleCount = 0;
  try {
    const profileList = await DeviceProfile.find().lean();
    const profiles = new Map(profileList.map(p => [keyOf(p.manufacturer, p.productClass), p]));
    const known = new Map((await Device.find({}, "genieacsDeviceId manufacturer productClass online mon removedAt lastSampleAt").lean()).map(d => [d.genieacsDeviceId, d]));
    const seen = new Set();
    const states = [];
    const boots = [];

    for await (const batch of pages(projection(profileList))) {
      const ops = [], samples = [], events = [];
      for (const doc of batch) {
        seen.add(doc._id);
        let dev = known.get(doc._id);
        if (!dev) {
          dev = await register(doc);
          const profile = profiles.get(keyOf(dev.manufacturer, dev.productClass));
          events.push({ device: dev._id, type: "registered", at: doc._registered ? new Date(doc._registered) : now, details: { serialNumber: dev.serialNumber, oui: dev.oui } });
          if (!profile?.verifiedOnRealDevice) {
            await Alert.updateOne(
              { device: dev._id, type: "unknown_device", open: true },
              { $setOnInsert: { severity: profile ? "info" : "warn", message: `New ${dev.manufacturer} ${dev.productClass} (${dev.serialNumber}) registered; ${profile ? "profile not verified" : "no profile"}`, openedAt: now, lastSeenAt: now } },
              { upsert: true }
            );
          }
        }
        const profile = profiles.get(keyOf(dev.manufacturer, dev.productClass)) || {};
        const cur = t.sample(doc, profile);
        const online = t.isOnline(cur.lastInform, cur.informInterval, now);
        const prev = dev.mon;
        const changed = !prev || +new Date(prev.lastInform || 0) !== +(cur.lastInform || 0);

        for (const e of t.detect(prev, cur)) {
          events.push({ device: dev._id, ...e });
          if (e.type === "boot") boots.push({ device: dev._id, at: e.at, prevInform: prev?.lastInform });
        }
        if (dev.online !== undefined && dev.online !== null && dev.online !== online) {
          events.push(online
            ? { device: dev._id, type: "online", at: cur.lastInform || now }
            : { device: dev._id, type: "offline", at: now, details: { lastInform: cur.lastInform } });
        }

        const set = {
          mon: cur, online, lastInformAt: cur.lastInform || undefined, informInterval: cur.informInterval,
          offlineSince: online ? null : cur.lastInform,
          ...(cur.lastBoot && { lastBootAt: cur.lastBoot }),
          ...(cur.pppoeUsername && { pppoeUsername: cur.pppoeUsername }),
          ...(cur.macAddress && { macAddress: cur.macAddress }),
          ...(cur.wanIp && { wanIp: cur.wanIp }),
          ...(cur.softwareVersion && { softwareVersion: cur.softwareVersion }),
          ...(cur.rxDbm !== null && { rxPower: cur.rxDbm, rxGrade: cur.rxGrade })
        };
        if (!cur.lastBoot && cur.lastInform && cur.uptime !== null) set.lastBootAt = new Date(cur.lastInform - cur.uptime * 1000);
        if (changed && cur.lastInform && (!dev.lastSampleAt || cur.lastInform - new Date(dev.lastSampleAt) >= SAMPLE_MIN() - 30000)) {
          samples.push({
            at: cur.lastInform, device: dev._id, rx: cur.rxDbm, tx: cur.txDbm, temp: cur.tempC, fec: cur.fecErrors,
            uptime: cur.uptime, pppUptime: cur.pppUptime, wanUp: cur.wanUp, bytesIn: cur.bytesIn, bytesOut: cur.bytesOut
          });
          set.lastSampleAt = cur.lastInform;
        }
        ops.push({ updateOne: { filter: { _id: dev._id }, update: { $set: set, ...(dev.removedAt && { $unset: { removedAt: "" } }) } } });
        states.push({ device: dev._id, online, mon: cur, verified: !!profile.verifiedOnRealDevice });
      }
      if (ops.length) await Device.bulkWrite(ops, { ordered: false });
      if (samples.length) await Telemetry.insertMany(samples, { ordered: false });
      if (events.length) await DeviceEvent.insertMany(events, { ordered: false });
      devices += batch.length;
      eventCount += events.length;
      sampleCount += samples.length;
    }

    const active = [...known.values()].filter(d => !d.removedAt);
    const missing = active.filter(d => !seen.has(d.genieacsDeviceId));
    const listed = active.length - missing.length;
    const short = listIsShort(missing.length, active.length);
    const message = `GenieACS listed only ${listed} of ${active.length} routers. No router was marked as removed.`;
    const { opened } = await reconcile(short ? [{ type: "device_list_short", severity: "critical", message, value: { listed, expected: active.length } }] : [], ["device_list_short"], now);
    if (opened) console.error("monitor:", message);
    if (!short) await Device.updateMany({ genieacsDeviceId: { $nin: [...seen] }, removedAt: null }, { $set: { removedAt: now, online: null } });
    await settleReboots(now);
    await closeReboots(boots);
    // Routers left out of a short list keep their open alerts.
    await syncAlerts(states, now, new Set(short ? missing.map(d => String(d._id)) : []));
    for (const hook of hooks) status.hooks = { ...status.hooks, [hook.name || "hook"]: await hook(now).catch(err => ({ error: err.message })) };
    Object.assign(status, { error: null });
  } catch (err) {
    status.error = err.message;
    console.error("monitor:", err.message);
  } finally {
    Object.assign(status, { running: false, lastRunAt: now, durationMs: Date.now() - started, devices, events: eventCount, samples: sampleCount });
  }
  return status;
}

const hooks = [];
let timer = null;
function start({ after = [] } = {}) {
  hooks.push(...[after].flat().filter(h => !hooks.includes(h)));
  if (timer || process.env.MONITOR_ENABLED === "false") return;
  const loop = async () => {
    await run();
    timer = setTimeout(loop, INTERVAL());
  };
  timer = setTimeout(loop, 3000);
}

module.exports = { run, start, status, listIsShort };
