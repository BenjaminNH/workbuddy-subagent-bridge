/** Return true only for JSON objects that belong to the ACP JSON-RPC wire. */
export function isAcpWireMessage(line: string): boolean {
  if (!line.trim()) return false;
  try {
    const value: unknown = JSON.parse(line);
    if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
    const message = value as Record<string, unknown>;
    // Every real ACP frame carries jsonrpc; requiring it keeps stray JSON from
    // the child's banners and telemetry off the T3 stdout channel.
    return message.jsonrpc === "2.0"
      && (Object.prototype.hasOwnProperty.call(message, "method")
        || Object.prototype.hasOwnProperty.call(message, "result")
        || Object.prototype.hasOwnProperty.call(message, "error"));
  } catch {
    return false;
  }
}
