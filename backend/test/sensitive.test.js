const test = require("node:test");
const assert = require("node:assert/strict");
const { mask, withoutValues } = require("../lib/sensitive");

const I = "InternetGatewayDevice";
const hidden = [
  `${I}.DeviceConfig.ConfigFile`,
  `${I}.LANDevice.1.WLANConfiguration.1.KeyPassphrase`,
  `${I}.LANDevice.1.WLANConfiguration.1.PreSharedKey.1.PreSharedKey`,
  `${I}.LANDevice.1.WLANConfiguration.1.WEPKey.1.WEPKey`,
  `${I}.LANDevice.1.WLANConfiguration.1.WPS.DevicePassword`,
  `${I}.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.Password`,
  `${I}.ManagementServer.ConnectionRequestPassword`,
  `${I}.ManagementServer.STUNPassword`,
  `${I}.X_CT-COM_UserInfo.Password`,
  `${I}.Services.VoiceService.1.VoiceProfile.1.Line.1.SIP.AuthPassword`,
  `${I}.X_HW_Security.X_HW_Passwd`,
  `${I}.X_VENDOR.AdminPwd`,
  `${I}.LANDevice.1.WLANConfiguration.1.X_HW_WPAKey`,
  `${I}.LANDevice.1.WLANConfiguration.1.X_ALU-COM_WPAKey`,
  `${I}.LANDevice.1.WLANConfiguration.1.X_ZTE-COM_PSK`,
  `${I}.LANDevice.1.WLANConfiguration.1.X_VENDOR_WPAKey1`,
  `${I}.X_CT-COM_UserInfo.LOID`,
  `${I}.X_CU_LOID`,
  `${I}.X_VENDOR.PSK.Value`,
  `${I}.X_VENDOR.Token`,
  `${I}.X_VENDOR.AccessToken`,
  `${I}.X_VENDOR.ApiKey`,
  `${I}.X_VENDOR.API_Key`,
  `${I}.LANDevice.1.WLANConfiguration.1.WPS.X_CT-COM_PIN`,
  `${I}.DeviceInfo.X_CT-COM_ServiceManage.FtpUserName`
];
const shown = [
  `${I}.DeviceInfo.SoftwareVersion`,
  `${I}.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.Username`,
  `${I}.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.PPPAuthenticationProtocol`,
  `${I}.LANDevice.1.WLANConfiguration.1.WPAAuthenticationMode`,
  `${I}.LANDevice.1.WLANConfiguration.1.X_CT-COM_WPSKeyWord`,
  `${I}.LANDevice.1.WLANConfiguration.1.WEPKeyIndex`,
  `${I}.ManagementServer.ParameterKey`,
  `${I}.X_VENDOR.TokenLifetime`,
  `${I}.DeviceInfo.VendorConfigFileNumberOfEntries`
];

test("secrets are masked", () => {
  for (const p of hidden) assert.equal(mask(p, "s3cret-value"), "(hidden)", p);
});

test("operational values are shown", () => {
  for (const p of shown) assert.equal(mask(p, "value"), "value", p);
});

test("long values that embed credentials are masked regardless of path", () => {
  const xml = `<Config><Value Name="pppPasswd" Value="x"/>${"<Value Name=\"A\" Value=\"1\"/>".repeat(5)}</Config>`;
  assert.equal(mask(`${I}.X_VENDOR.Blob`, xml), "(hidden)");
});

test("faults: the values of the failed task are removed, also where the router repeats them", () => {
  const path = `${I}.LANDevice.1.WLANConfiguration.1.X_HW_WPAKey`;
  const fault = {
    _id: "D1:task_1", code: "cwmp.9007", message: 'Invalid value "wifi-s3cret"', retries: 2,
    detail: { faultCode: "9003", faultString: "Invalid arguments", setParameterValuesFault: [{ parameterName: path, faultCode: "9007", faultString: "bad: wifi-s3cret" }] },
    provisions: JSON.stringify([["value", path, "wifi-s3cret"], ["value", `${I}.X.Enable`, true], ["value", `${I}.X.Level`, 1]])
  };
  assert.deepEqual(withoutValues(fault), {
    _id: "D1:task_1", code: "cwmp.9007", message: 'Invalid value "(hidden)"', retries: 2,
    detail: { faultCode: "9003", faultString: "Invalid arguments", setParameterValuesFault: [{ parameterName: path, faultCode: "9007", faultString: "bad: (hidden)" }] }
  });
  assert.deepEqual(withoutValues({ _id: "x", message: "m", provisions: '[["fullscan"]]' }), { _id: "x", message: "m" });
  assert.deepEqual(withoutValues({ _id: "x", message: "m" }), { _id: "x", message: "m" });
});

test("empty and null stay as-is", () => {
  assert.equal(mask(`${I}.ManagementServer.Password`, ""), "");
  assert.equal(mask(`${I}.ManagementServer.Password`, null), null);
});
