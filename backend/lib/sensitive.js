const SENSITIVE_PATH = /pass(word|wd|phrase)?$|passwd|pwd$|passphrase|presharedkey|(?<!parameter|command)key\d*$|\bpsk\b|psk\d*$|wpapsk|loid$|token$|secret|privatekey|certificate|\.ConfigFile$|ServiceManage\.\w*User(Name)?$|(ftp|telnet|ssh|snmp|tftp)User(Name)?$|\.X_[A-Z0-9-]+_PIN$/i;
const SENSITIVE_VALUE = /(pass(word|wd)?|psk|passphrase|secret)["'=: ]/i;

const isSensitive = (path, value) =>
  SENSITIVE_PATH.test(path) || (typeof value === "string" && value.length > 64 && SENSITIVE_VALUE.test(value));

const mask = (path, value) => (value !== null && value !== undefined && value !== "" && isSensitive(path, value) ? "(hidden)" : value ?? null);

// A GenieACS fault keeps the values of the failed task in "provisions", also Wi-Fi passwords, and a router may repeat one in its error text.
function withoutValues({ provisions, ...fault }) {
  const values = JSON.parse(provisions || "[]").filter(([kind]) => kind === "value").map(([, , v]) => String(v)).filter(v => v.length > 3);
  const clean = (key, v) => (typeof v === "string" ? values.reduce((s, secret) => s.replaceAll(secret, "(hidden)"), v) : v);
  return { ...fault, message: clean("", fault.message), ...(fault.detail && { detail: JSON.parse(JSON.stringify(fault.detail), clean) }) };
}

module.exports = { isSensitive, mask, withoutValues };
