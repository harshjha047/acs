const crypto = require("node:crypto");
const box = require("./secretBox");

// Longer than any Wi-Fi password can be (63) once a value follows it, so a plain password is never taken for a sealed one.
const PREFIX = "acs-wifi-password:";
const isSealed = v => typeof v === "string" && v.startsWith(PREFIX) && v.length > 63;

function key() {
  const k = process.env.WIFI_ENC_KEY || "";
  if (k.length < 32) throw new Error("WIFI_ENC_KEY must be set, with 32 or more random characters");
  if ([process.env.JWT_SECRET, process.env.MFA_ENC_KEY].includes(k)) throw new Error("WIFI_ENC_KEY must not be the same as JWT_SECRET or MFA_ENC_KEY");
  return crypto.createHash("sha256").update(k).digest();
}

const seal = v => (!v || isSealed(v) ? v : PREFIX + box.seal(v, key()));

// Records from before encryption are plain text and are returned as they are.
function open(v) {
  if (!isSealed(v)) return v;
  try {
    return box.open(v.slice(PREFIX.length), key());
  } catch {
    throw Object.assign(new Error("The saved Wi-Fi password cannot be read. Check WIFI_ENC_KEY."), { status: 409 });
  }
}

module.exports = { isSealed, seal, open, key };
