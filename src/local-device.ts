import type { DeviceEvents, DeviceTransport, Reading } from "./device.ts";

export function localDevice(identified: (suffix: string) => void): DeviceTransport {
  const session = new AbortController();
  let events: DeviceEvents;
  let generation = 0;
  let reading = false;
  let writing = false;
  let retry: ReturnType<typeof setTimeout>;
  async function request(path: string, method = "GET") {
    const response = await fetch(import.meta.env.BASE_URL + "api/" + path, {
      method, headers: { "X-dEcoFlow": "1" }, cache: "no-store",
      signal: AbortSignal.any([session.signal, AbortSignal.timeout(11000)]),
    });
    if (!response.ok) throw new Error("EcoFlow request failed.");
    return response.json();
  }
  function reconnect() {
    if (session.signal.aborted) return;
    events.disconnected();
    clearTimeout(retry);
    retry = setTimeout(() => events.connected(), 5000);
  }
  return {
    start(listener) { events = listener; events.connected(); },
    close() { session.abort(); clearTimeout(retry); },
    async snapshot(forCommand) {
      if (reading || writing) return;
      reading = true;
      const version = generation;
      try {
        const data: Reading & { suffix: string } = await request("state");
        if (version !== generation || session.signal.aborted) return;
        identified(data.suffix);
        events.reading({ battery: data.battery, outputs: data.outputs, sessionSnapshot: true, readback: forCommand });
      } catch {
        if (version === generation) reconnect();
      } finally { reading = false; }
    },
    async writeOutput(output, enabled) {
      ++generation;
      writing = true;
      try { await request("output/" + output + "/" + (enabled ? "on" : "off"), "POST"); }
      catch { reconnect(); }
      finally { writing = false; }
    },
  };
}
