import { describe, expect, it } from "vitest";
import { isAcpWireMessage } from "./acp-wire.js";

describe("ACP wire line classifier", () => {
  it("accepts ACP requests, responses, and errors", () => {
    expect(isAcpWireMessage('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}')).toBe(true);
    expect(isAcpWireMessage('{"jsonrpc":"2.0","method":"session/update","params":{}}')).toBe(true);
    expect(isAcpWireMessage('{"jsonrpc":"2.0","id":1,"result":{"models":[]}}')).toBe(true);
    expect(isAcpWireMessage('{"jsonrpc":"2.0","id":1,"error":{"code":-1}}')).toBe(true);
  });

  it("rejects JSON that is not on the ACP wire", () => {
    expect(isAcpWireMessage('{"foo":1}')).toBe(false);
    expect(isAcpWireMessage('{"id":1,"method":"initialize","params":{}}')).toBe(false);
    expect(isAcpWireMessage('{"id":1,"result":{}}')).toBe(false);
    expect(isAcpWireMessage('{"jsonrpc":"1.0","id":1,"result":{}}')).toBe(false);
  });

  it("drops banners, noise, empty lines, arrays, and partial JSON", () => {
    expect(isAcpWireMessage("  CodeBuddy 5.11.32\u001b[0m")).toBe(false);
    expect(isAcpWireMessage("stderr noise")).toBe(false);
    expect(isAcpWireMessage(" ")).toBe(false);
    expect(isAcpWireMessage("[{}]")).toBe(false);
    expect(isAcpWireMessage('{"jsonrpc":"2.0","id":1')).toBe(false);
  });
});
