export type ConnectionStage = "sign-in" | "certification" | "broker-connected" | "subscribed" | "snapshot-requested";

export type DiagnosticReason =
  | "connection-denied" | "connection-unavailable" | "subscription-denied" | "device-offline"
  | "no-timestamp" | "no-request-id" | "stale" | "wrong-serial" | "invalid-timestamp";

export type ConnectionDiagnostic = { stage: ConnectionStage } | { reason: DiagnosticReason };

export const stageText: Record<ConnectionStage, string> = {
  "sign-in": "Signed in to EcoFlow",
  certification: "Broker certification complete",
  "broker-connected": "Broker connected",
  subscribed: "Subscribed to device readings",
  "snapshot-requested": "Battery snapshot requested",
};

export const reasonText: Record<DiagnosticReason, string> = {
  "connection-denied": "The broker denied the connection.",
  "connection-unavailable": "The broker connection is unavailable.",
  "subscription-denied": "The broker denied the device subscription.",
  "device-offline": "EcoFlow reports the device is offline.",
  "no-timestamp": "Reading rejected: no observation timestamp.",
  "no-request-id": "Reading rejected: no matching snapshot request ID.",
  stale: "Reading rejected: the observation is stale.",
  "wrong-serial": "Reading rejected: it identifies a different device.",
  "invalid-timestamp": "Reading rejected: the observation timestamp is invalid.",
};
