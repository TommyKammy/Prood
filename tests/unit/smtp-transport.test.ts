import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { createServer, type Socket } from "node:net";
import { createSecureContext, TLSSocket } from "node:tls";
import { afterEach, describe, expect, it } from "vitest";
import type { OutboundEmailMessage } from "@prood/application";
import { createSmtpEmailTransport, createSmtpEmailTransportFromEnv } from "@prood/integration-email";

const host = "127.0.0.1";
const from = "プロジェクト通知 <notify@example.test>";
const message = {
  to: "user@example.test", subject: "確認依頼", text: "本文", html: "<p>本文</p>",
};
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

async function listen(accept: (socket: Socket) => void) {
  const connections = new Set<Socket>();
  const server = createServer(socket => {
    connections.add(socket);
    socket.on("error", () => {});
    socket.once("close", () => connections.delete(socket));
    accept(socket);
  });
  server.listen(0, host);
  await once(server, "listening");
  cleanup.push(async () => {
    for (const socket of connections) socket.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const address = server.address();
  if (!address || typeof address === "string") throw Error("Expected TCP");
  return address.port;
}

function transport(port: number, options: Partial<Parameters<typeof createSmtpEmailTransport>[0]> = {}) {
  const client = createSmtpEmailTransport({ host, port, from, ...options });
  cleanup.push(async () => { await client.close?.(); });
  return client;
}

describe("Nodemailer SMTP adapter", () => {
  it("rejects ambiguous addresses and header overrides before opening a socket", async () => {
    let connections = 0;
    const port = await listen(socket => { connections++; socket.destroy(); });
    const client = transport(port);
    for (const to of ["a@example.test\r\n", "a@b.test;b@c.test", "a@b.test,b@c.test",
      "group:a@b.test;", "a@b.test <b@c.test>", "a@@b.test", "a@b.test extra"]) {
      await expect(client.sendMail({ ...message, to })).rejects.toMatchObject({
        permanent: true, recipientBounce: false,
      });
      expect(() => transport(port, { from: to })).toThrow(/email/);
    }
    expect(() => createSmtpEmailTransportFromEnv({
      PROOD_SMTP_HOST: host, PROOD_SMTP_FROM: from + "\n",
    })).toThrow(/CR\/LF/);
    const invalidHeaders: Partial<OutboundEmailMessage>[] = [
      { subject: "通知\r\nCc: other@example.test" },
      { headers: { Bcc: "other@example.test" } },
      { headers: { "X-Prood-Dedupe-Key": "key\nvalue" } },
      { headers: { "X-Prood-Dedupe-Key: extra": "value" } },
    ];
    for (const overrides of invalidHeaders) {
      await expect(client.sendMail({ ...message, ...overrides })).rejects.toMatchObject({
        permanent: true, recipientBounce: false,
      });
    }
    expect(connections).toBe(0);
  });

  it.each([false, true])("negotiates TLS (implicit=%s) before AUTH and preserves 535 as retryable", async secure => {
    // Ephemeral loopback certificate, never written to disk.
    const pem = execFileSync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
      "-subj", "/CN=localhost", "-keyout", "-", "-out", "-",
    ], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    const secureContext = createSecureContext({ key: pem, cert: pem });
    const commands: string[] = [];
    function serve(socket: Socket, encrypted: boolean) {
      let data = "";
      socket.on("data", function read(chunk: Buffer) {
        data += chunk.toString();
        while (data.includes("\r\n")) {
          const end = data.indexOf("\r\n");
          const verb = data.slice(0, end).split(" ")[0];
          data = data.slice(end + 2);
          commands.push((encrypted ? "tls " : "plain ") + verb);
          if (verb === "EHLO") {
            socket.write("250-localhost\r\n" + (encrypted ? "" : "250-STARTTLS\r\n") + "250 AUTH PLAIN\r\n");
          } else if (verb === "STARTTLS" && !encrypted) {
            socket.off("data", read);
            socket.write("220 Ready\r\n");
            upgrade(socket, false);
            return;
          } else if (verb === "AUTH") {
            socket.end("535 5.7.8 Authentication failed\r\n");
          } else socket.end("500 Unexpected command\r\n");
        }
      });
    }
    function upgrade(socket: Socket, greet: boolean) {
      const tls = new TLSSocket(socket, { isServer: true, secureContext });
      tls.on("error", () => {});
      serve(tls, true);
      if (greet) tls.write("220 localhost\r\n");
    }
    const port = await listen(socket => {
      if (secure) return upgrade(socket, true);
      serve(socket, false);
      socket.write("220 localhost\r\n");
    });
    const auth = { user: "fixture", pass: "fixture" };
    const beforeAuth = secure ? [] : ["plain EHLO", "plain STARTTLS"];
    await expect(transport(port, { secure, auth }).sendMail(message)).rejects.toMatchObject({
      permanent: false, recipientBounce: false,
    });
    expect(commands).toEqual(beforeAuth);
    commands.length = 0;
    // Trust the ephemeral certificate only on this loopback test client.
    const client = transport(port, { secure, rejectUnauthorized: false, auth });
    await expect(client.sendMail(message)).rejects.toMatchObject({
      responseCode: 535, permanent: false, recipientBounce: false,
    });
    expect(commands).toEqual([...beforeAuth, "tls EHLO", "tls AUTH"]);
  });

  it("keeps a greeting timeout and a refused connection retryable", async () => {
    const port = await listen(() => {});
    const client = transport(port, { greetingTimeoutMs: 100 });
    await expect(client.sendMail(message)).rejects.toMatchObject({
      permanent: false, recipientBounce: false, cause: { code: "ETIMEDOUT" },
    });
    const unused = createServer();
    unused.listen(0, host);
    await once(unused, "listening");
    const address = unused.address();
    await new Promise<void>(resolve => unused.close(() => resolve()));
    if (!address || typeof address === "string") throw Error("Expected TCP");
    await expect(transport(address.port).sendMail(message)).rejects.toMatchObject({
      permanent: false, recipientBounce: false, cause: { code: "ESOCKET" },
    });
  });
});
