import type { IncomingMessage, ServerResponse } from "node:http";
import { createHmac, randomInt } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Plugin } from "vite";

export const switches = {
  ac: { module: 3, id: 66, field: "inv.cfgAcEnabled" },
  dc: { module: 5, id: 81, field: "mppt.carState" },
  usb: { module: 1, id: 34, field: "pd.dcOutState" },
} as const;

export function outputCommand(sn: string, output: keyof typeof switches, enabled: boolean) {
  const { module, id } = switches[output];
  return { sn, moduleType: module, operateType: "TCP", params: { cmdSet: 32, id, enabled: Number(enabled) } };
}

type Fields = Record<string, string | number | Record<string, number>>;
export function signingFields(fields: Fields) {
  const flat: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (typeof value === "object") {
      for (const [child, item] of Object.entries(value)) flat[key + "." + child] = item;
    } else flat[key] = value;
  }
  return Object.keys(flat).sort().map(key => key + "=" + flat[key]);
}

export function developerKeys(config: string) {
  const accessKey = /^\s*AccessKey\s*[:=]\s*([\w-]+)/im.exec(config)?.[1];
  const secret = /^\s*SecretKey\s*[:=]\s*([\w-]+)/im.exec(config)?.[1];
  if (!accessKey || !secret) throw new Error("EcoFlow developer keys are missing.");
  return { accessKey, secret };
}

type Keys = ReturnType<typeof developerKeys>;

async function cloud({ accessKey, secret }: Keys, path: string, fields: Fields = {}, write = false) {
  const nonce = String(randomInt(100000, 1000000));
  const timestamp = String(Date.now());
  const text = [...signingFields(fields), "accessKey=" + accessKey, "nonce=" + nonce, "timestamp=" + timestamp].join("&");
  const sign = createHmac("sha256", secret).update(text).digest("hex");
  const url = new URL("https://api-a.ecoflow.com/iot-open/sign/device/" + path);
  if (!write && typeof fields.sn === "string") url.searchParams.set("sn", fields.sn);
  const response = await fetch(url, {
    method: write ? "PUT" : "GET", headers: { accessKey, nonce, timestamp, sign, ...(write ? { "Content-Type": "application/json" } : {}) },
    body: write ? JSON.stringify(fields) : undefined, redirect: "error", signal: AbortSignal.timeout(5000),
  });
  const result = await response.json();
  if (!response.ok || String(result.code) !== "0") throw new Error("EcoFlow rejected the request.");
  return result.data;
}

export function localDashboard(): Plugin {
  const handle = dashboardApi(async () => developerKeys(await readFile("config/secrets/ecoflow.txt", "utf8")));
  return {
    name: "local-delta-max",
    configurePreviewServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const path = req.url ?? "";
        if (!path.startsWith("/dEcoFlow/api/")) return next();
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("Content-Type", "application/json");
        const host = req.headers.host;
        if (host !== "127.0.0.1:4173" || req.socket.remoteAddress !== "127.0.0.1"
          || req.headers["x-decoflow"] !== "1" || (req.headers.origin && req.headers.origin !== "http://" + host)) {
          res.writeHead(403).end();
          return;
        }
        await handle(req, res);
      });
    },
  };
}

export function dashboardApi(loadConfig: () => Promise<Keys>) {
  let selected = "";
  let writing = false;
  return async (req: IncomingMessage, res: ServerResponse, directAc?: boolean) => {
    const path = req.url ?? "";
    const target = /^\/dEcoFlow\/api\/output\/(ac|dc|usb)\/(on|off)$/.exec(path);
    const write = directAc !== undefined || (req.method === "POST" && !!target);
    if (!write && !(req.method === "GET" && path === "/dEcoFlow/api/state")) {
      res.writeHead(404).end();
      return;
    }
    if (writing && write) { res.writeHead(409).end(); return; }
    if (write) writing = true;
    try {
      const config = await loadConfig();
      const devices = await cloud(config, "list");
      const matches = devices.filter((d: { productName: string; sn: string }) =>
        d.productName === "DELTA Max" && (!selected || d.sn === selected));
      if (matches.length !== 1 || matches[0].online !== 1) throw new Error("EcoFlow needs one online DELTA Max.");
      const sn = matches[0].sn;
      if (directAc !== undefined) {
        const data = await cloud(config, "quota/all", { sn });
        const current = data[switches.ac.field];
        if (current !== 0 && current !== 1) throw new Error("Unknown AC state.");
        if (res.destroyed) return;
        const changed = Boolean(current) !== directAc;
        if (changed) await cloud(config, "quota", outputCommand(sn, "ac", directAc), true);
        res.writeHead(changed ? 202 : 200).end(JSON.stringify({
          ac: directAc ? "on" : "off", status: changed ? "submitted" : "already set",
        }));
        return;
      }
      if (write && !selected) throw new Error("Read the DELTA Max first.");
      if (write && target) {
        await cloud(config, "quota", outputCommand(sn, target[1] as keyof typeof switches, target[2] === "on"), true);
        res.end("{}");
      } else {
        const data = await cloud(config, "quota/all", { sn });
        const outputs: Record<string, boolean> = {};
        for (const [output, { field }] of Object.entries(switches)) {
          if (data[field] === 0 || data[field] === 1) outputs[output] = Boolean(data[field]);
        }
        const soc = data["ems.lcdShowSoc"] ?? data["pd.soc"];
        selected = sn;
        res.end(JSON.stringify({ suffix: sn.slice(-4), outputs,
          battery: Number.isFinite(soc) && soc >= 0 && soc <= 100 ? soc : undefined }));
      }
    } catch {
      res.writeHead(503).end('{"error":"EcoFlow could not complete the request."}');
    } finally {
      if (write) writing = false;
    }
  };
}
