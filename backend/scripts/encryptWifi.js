// Encrypts saved Wi-Fi passwords from before WIFI_ENC_KEY. Prints counts only.
//   node scripts/encryptWifi.js            count, change nothing
//   node scripts/encryptWifi.js --apply    encrypt plain records
//   node scripts/encryptWifi.js --undo     decrypt again, before going back to an older version (stop the API first)
require("dotenv").config();
const mongoose = require("mongoose");
const wifi = require("../lib/wifiSecret");

const FIELDS = [["PreRegistration", "wifiPassword"], ["Device", "provisioning.overrides.password"]];

async function run({ apply = false, undo = false } = {}) {
  wifi.key();
  const convert = undo ? wifi.open : wifi.seal;
  const out = {};
  for (const [name, field] of FIELDS) {
    const c = require(`../models/${name}`).collection;
    const n = (out[name] = { plain: 0, encrypted: 0, changed: 0, failed: 0 });
    for await (const doc of c.find({ [field]: { $type: "string", $ne: "" } }, { projection: { [field]: 1 } })) {
      const old = field.split(".").reduce((o, k) => o[k], doc);
      n[wifi.isSealed(old) ? "encrypted" : "plain"]++;
      try {
        const next = convert(old);
        if (wifi.open(next) !== wifi.open(old)) throw new Error("check failed");
        // Only if nobody changed it since we read it.
        if ((apply || undo) && next !== old) n.changed += (await c.updateOne({ _id: doc._id, [field]: old }, { $set: { [field]: next } })).modifiedCount;
      } catch {
        n.failed++;
      }
    }
  }
  return out;
}

module.exports = { run };

if (require.main === module) {
  (async () => {
    await mongoose.connect(process.env.MONGO_URI);
    const out = await run({ apply: process.argv.includes("--apply"), undo: process.argv.includes("--undo") });
    console.log(JSON.stringify(out));
    await mongoose.disconnect();
    if (Object.values(out).some(n => n.failed)) process.exit(1);
  })().catch(err => {
    console.error(err.message);
    process.exit(1);
  });
}
