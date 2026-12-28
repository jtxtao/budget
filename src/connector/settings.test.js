import { getConnectorSettings, resetConnectorSettings, setConnectorSettings, subscribeConnectorSettings } from "./settings";

beforeEach(() => {
  localStorage.clear();
  resetConnectorSettings();
});

test("both switches start off", () => {
  expect(getConnectorSettings()).toEqual({ enabled: false, allowWrites: false });
});

test("a switch is kept on this device and announced", () => {
  const heard = jest.fn();
  const unsubscribe = subscribeConnectorSettings(heard);
  setConnectorSettings({ enabled: true });
  setConnectorSettings({ allowWrites: true });
  expect(heard).toHaveBeenCalledTimes(2);
  unsubscribe();
  resetConnectorSettings();
  expect(getConnectorSettings()).toEqual({ enabled: true, allowWrites: true });
});

test("switching the connector off takes changes off with it", () => {
  setConnectorSettings({ enabled: true, allowWrites: true });
  setConnectorSettings({ enabled: false });
  expect(getConnectorSettings()).toEqual({ enabled: false, allowWrites: false });
});
