import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MAX_BODY_BYTES, handle } from "../functions/api/contact.js";
import { handle as mail, letter } from "../workers/contact-mailer/index.js";
import { compose, encodeHeader, submit } from "../workers/contact-mailer/smtp.js";

const SITE = "https://rgment.dev";
const GOOD = { name: "Ana Pérez", email: "ana@example.com", message: "Hola, tengo un proyecto en mente.", "cf-turnstile-response": "token" };

function post(fields, { origin = SITE, headers = {}, body } = {}) {
  const form = new URLSearchParams(fields).toString();
  const payload = body ?? form;
  return new Request(`${SITE}/api/contact`, {
    method: "POST",
    body: payload,
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "Content-Length": String(new TextEncoder().encode(payload).byteLength),
      ...(origin ? { Origin: origin } : {}),
      ...headers,
    },
  });
}

function setup({ verdict = { success: true, hostname: "rgment.dev" }, mailerStatus = 204 } = {}) {
  const sent = [];
  const verified = [];
  const env = {
    TURNSTILE_SECRET: "secret",
    MAILER: {
      fetch: async (_url, init) => {
        sent.push(JSON.parse(init.body));
        return new Response(null, { status: mailerStatus });
      },
    },
  };
  const fetcher = async (url, init) => {
    verified.push({ url, body: String(init.body) });
    if (verdict instanceof Error) throw verdict;
    return new Response(JSON.stringify(verdict));
  };
  return { env, fetcher, sent, verified };
}

async function call(request, options) {
  const { env, fetcher, sent, verified } = setup(options);
  const response = await handle(request, options?.env ?? env, fetcher);
  return { status: response.status, body: await response.json(), sent, verified };
}

describe("contact function", () => {
  it("sends a valid message once, after Turnstile passes", async () => {
    const result = await call(post(GOOD));
    assert.equal(result.status, 200);
    assert.equal(result.verified.length, 1);
    assert.match(result.verified[0].body, /secret=secret/);
    assert.deepEqual(result.sent.map((one) => one.email), ["ana@example.com"]);
  });

  it("answers only POST", async () => {
    for (const method of ["GET", "PUT", "DELETE", "OPTIONS"]) {
      const response = await handle(new Request(`${SITE}/api/contact`, { method, headers: { Origin: SITE } }), setup().env);
      assert.equal(response.status, 405, method);
    }
  });

  it("refuses another origin and a missing Origin", async () => {
    for (const origin of ["https://evil.example", "https://rgment.dev.evil.example", "null", ""]) {
      const result = await call(post(GOOD, { origin }));
      assert.equal(result.status, 403, origin || "missing");
      assert.equal(result.sent.length, 0);
    }
  });

  it("refuses bodies that are too large, declared or not", async () => {
    const big = await call(post({ ...GOOD, message: "x".repeat(MAX_BODY_BYTES) }));
    assert.equal(big.status, 413);
    const lying = await call(post({ ...GOOD, message: "x".repeat(MAX_BODY_BYTES) }, { headers: { "Content-Length": "100" } }));
    assert.equal(lying.status, 413);
    assert.equal(big.sent.length + lying.sent.length, 0);
  });

  it("accepts a form sent without Content-Length, and still caps what it reads", async () => {
    const plain = (fields) =>
      new Request(`${SITE}/api/contact`, { method: "POST", body: new URLSearchParams(fields).toString(), headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: SITE } });
    const small = await call(plain(GOOD));
    assert.equal(small.status, 200);
    const big = await call(plain({ ...GOOD, message: "x".repeat(MAX_BODY_BYTES) }));
    assert.equal(big.status, 413);
    assert.equal(big.sent.length, 0);
  });

  it("refuses a malformed Content-Length", async () => {
    const result = await call(post(GOOD, { headers: { "Content-Length": "12abc" } }));
    assert.equal(result.status, 400);
  });

  it("refuses a body that is not a form", async () => {
    const result = await call(post(GOOD, { headers: { "Content-Type": "application/json" }, body: JSON.stringify(GOOD) }));
    assert.equal(result.status, 415);
  });

  it("refuses line breaks in fields that reach mail headers", async () => {
    const attempts = [
      { name: "Ana\r\nBcc: victim@example.com" },
      { name: "Ana\nSubject: spam" },
      { name: "Ana\u2028Bcc: x@example.com" },
      { email: "ana@example.com\r\nBcc: victim@example.com" },
      { email: "ana@example.com\nCc: x@example.com" },
    ];
    for (const attempt of attempts) {
      const result = await call(post({ ...GOOD, ...attempt }));
      assert.equal(result.status, 422, JSON.stringify(attempt));
      assert.equal(result.sent.length, 0);
      assert.equal(result.verified.length, 0);
    }
  });

  it("refuses invalid fields before asking Turnstile", async () => {
    const attempts = [{ name: "" }, { name: "x".repeat(121) }, { email: "not-an-email" }, { email: "a@b" }, { email: "<a@b.co>" }, { message: "short" }, { message: "x".repeat(5001) }];
    for (const attempt of attempts) {
      const result = await call(post({ ...GOOD, ...attempt }));
      assert.equal(result.status, 422, JSON.stringify(attempt).slice(0, 60));
      assert.equal(result.verified.length, 0);
    }
  });

  it("sends nothing unless Turnstile passes on this host", async () => {
    const cases = [
      { fields: { ...GOOD, "cf-turnstile-response": "" } },
      { verdict: { success: false, "error-codes": ["invalid-input-response"] } },
      { verdict: { success: true, hostname: "evil.example" } },
      { verdict: { success: true } },
      { verdict: new Error("network down") },
    ];
    for (const { fields = GOOD, verdict } of cases) {
      const result = await call(post(fields), { verdict });
      assert.equal(result.status, 403, JSON.stringify(verdict ?? fields));
      assert.equal(result.sent.length, 0);
    }
  });

  it("pretends success to a bot that fills the trap, and sends nothing", async () => {
    const result = await call(post({ ...GOOD, leave_empty: "https://spam.example" }));
    assert.equal(result.status, 200);
    assert.equal(result.sent.length, 0);
    assert.equal(result.verified.length, 0);
  });

  it("says when it is not configured, without sending", async () => {
    const result = await call(post(GOOD), { env: {} });
    assert.equal(result.status, 503);
    assert.equal(result.body.error, "not-configured");
  });

  it("reports a failed send", async () => {
    const result = await call(post(GOOD), { mailerStatus: 502 });
    assert.equal(result.status, 502);
  });
});

const REPLIES = {
  greeting: "220 smtp.example.com ready",
  EHLO: "250-smtp.example.com\r\n250-PIPELINING\r\n250 AUTH PLAIN",
  AUTH: "235 ok",
  MAIL: "250 ok",
  RCPT: "250 ok",
  DATA: "354 go ahead",
  message: "250 queued",
};

function smtpServer(replies = {}, { chunk = 3 } = {}) {
  const script = { ...REPLIES, ...replies };
  const server = { connections: [], commands: [], message: null, closed: false };
  let out;
  let buffer = "";
  let inData = false;
  const reply = (step) => {
    const line = script[step];
    if (line === null) return out.close();
    if (line === undefined) return;
    const bytes = new TextEncoder().encode(line + "\r\n");
    for (let at = 0; at < bytes.length; at += chunk) out.enqueue(bytes.slice(at, at + chunk));
  };
  const read = () => {
    for (;;) {
      const mark = inData ? "\r\n.\r\n" : "\r\n";
      const end = buffer.indexOf(mark);
      if (end === -1) return;
      const got = buffer.slice(0, end);
      buffer = buffer.slice(end + mark.length);
      if (inData) {
        inData = false;
        server.message = got;
        reply("message");
        continue;
      }
      server.commands.push(got);
      const verb = got.split(" ")[0];
      if (verb === "QUIT") continue;
      inData = verb === "DATA" && script.DATA?.startsWith("354");
      reply(verb);
    }
  };
  server.connect = (address, options) => {
    server.connections.push({ address, options });
    const decoder = new TextDecoder();
    return {
      readable: new ReadableStream({
        start(controller) {
          out = controller;
          reply("greeting");
        },
      }),
      writable: new WritableStream({
        write(bytes) {
          buffer += decoder.decode(bytes, { stream: true });
          read();
        },
      }),
      close: async () => {
        server.closed = true;
      },
    };
  };
  return server;
}

const fromBase64 = (text) => new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(text, "base64"));

function parse(message) {
  const [head, ...rest] = message.split("\r\n\r\n");
  const headers = Object.fromEntries(head.replace(/\r\n /g, " ").split("\r\n").map((line) => [line.slice(0, line.indexOf(":")), line.slice(line.indexOf(":") + 2)]));
  return { head, headers, body: fromBase64(rest.join("").replace(/\r\n/g, "")) };
}

const decodeWords = (value) => [...value.matchAll(/=\?UTF-8\?B\?([^?]*)\?=/g)].map((match) => fromBase64(match[1])).join("");

describe("contact mailer", () => {
  const env = { CONTACT_FROM: "from@example.com", CONTACT_TO: "to@example.com", SMTP_PASSWORD: "test-password", SMTP_HOST: "smtp.example.com", SMTP_PORT: "465" };
  const request = (body) => new Request("https://contact-mailer.internal/send", { method: "POST", body: JSON.stringify(body) });
  const clean = { name: "Ana", email: "a@b.co", message: "hello there" };
  const account = { host: "smtp.example.com", port: 465, user: "from@example.com", password: "test-password" };
  const envelope = { to: "to@example.com", from: "from@example.com", replyTo: "a@b.co", subject: "hi", text: "hello" };

  it("keeps every header field on one line", () => {
    const one = letter({ name: "Ana\r\nBcc: x@example.com", email: "a@b.co\nCc: y@example.com", message: "hi\r\nthere", page: "https://rgment.dev/\r\nX: y" }, { to: "t", from: "f" });
    for (const field of [one.subject, one.replyTo, one.to, one.from]) assert.doesNotMatch(field, /[\r\n]/);
  });

  it("refuses header breaks that reach it directly", async () => {
    for (const attempt of [{ name: "Ana\r\nBcc: x@example.com" }, { email: "a@b.co\nCc: y@example.com" }]) {
      const server = smtpServer();
      const response = await mail(request({ ...clean, ...attempt }), env, server.connect);
      assert.equal(response.status, 400);
      assert.equal(server.connections.length, 0);
    }
  });

  it("sends a clean message to the configured address only", async () => {
    const server = smtpServer();
    const response = await mail(request({ ...clean, to: "victim@example.com" }), env, server.connect);
    assert.equal(response.status, 204);
    assert.deepEqual(server.commands.filter((one) => one.startsWith("RCPT")), ["RCPT TO:<to@example.com>"]);
    const { headers } = parse(server.message);
    assert.equal(headers.To, "<to@example.com>");
    assert.equal(headers["Reply-To"], "<a@b.co>");
    assert.doesNotMatch(server.message, /victim/);
  });

  it("answers only POST and needs its configuration", async () => {
    const server = smtpServer();
    assert.equal((await mail(new Request("https://contact-mailer.internal/send"), env, server.connect)).status, 405);
    for (const name of ["CONTACT_TO", "CONTACT_FROM", "SMTP_PASSWORD"]) {
      assert.equal((await mail(request(clean), { ...env, [name]: undefined }, server.connect)).status, 503, name);
    }
    assert.equal(server.connections.length, 0);
  });

  it("talks SMTP over TLS in order, through multi-line and split replies", async () => {
    for (const chunk of [1, 3, 1000]) {
      const server = smtpServer({}, { chunk });
      assert.equal((await mail(request(clean), env, server.connect)).status, 204, String(chunk));
      const [{ address, options }] = server.connections;
      assert.deepEqual(address, { hostname: "smtp.example.com", port: 465 });
      assert.equal(options.secureTransport, "on");
      const [ehlo, auth, ...rest] = server.commands;
      assert.equal(ehlo, "EHLO example.com");
      assert.match(auth, /^AUTH PLAIN [A-Za-z0-9+\/=]+$/);
      assert.equal(fromBase64(auth.slice("AUTH PLAIN ".length)), "\0from@example.com\0test-password");
      assert.deepEqual(rest, ["MAIL FROM:<from@example.com>", "RCPT TO:<to@example.com>", "DATA", "QUIT"]);
      assert.match(parse(server.message).body, /hello there/);
      assert.ok(server.closed);
    }
  });

  it("answers 502 to a refusal, before DATA and without logging the password", async (t) => {
    const log = t.mock.method(console, "error", () => {});
    for (const refusal of [{ AUTH: "535 bad credentials" }, { RCPT: "550-no such\r\n550 user" }]) {
      const server = smtpServer(refusal);
      assert.equal((await mail(request(clean), env, server.connect)).status, 502);
      assert.ok(!server.commands.includes("DATA"));
      assert.equal(server.message, null);
      assert.ok(server.closed);
    }
    const logged = log.mock.calls.map((one) => one.arguments.join(" ")).join("\n");
    assert.equal(log.mock.callCount(), 2);
    assert.doesNotMatch(logged, /test-password/);
    assert.ok(!logged.includes(Buffer.from("\0from@example.com\0test-password").toString("base64")));
  });

  it("answers 502 when the server closes early", async (t) => {
    t.mock.method(console, "error", () => {});
    for (const step of ["greeting", "EHLO", "DATA", "message"]) {
      const server = smtpServer({ [step]: null });
      assert.equal((await mail(request(clean), env, server.connect)).status, 502, step);
      assert.ok(server.closed);
    }
  });

  it("times out on a silent server and closes the socket", async () => {
    const server = smtpServer({ greeting: undefined });
    await assert.rejects(submit(server.connect, account, envelope, 5), /timed out/);
    assert.ok(server.closed);
  });

  it("keeps accents and emoji in the name", () => {
    const one = letter({ ...clean, name: "Ana Pérez Ñuñez 🚀" }, envelope);
    const { headers, body } = parse(compose(one));
    assert.equal(decodeWords(headers.Subject), "rgment.dev · Ana Pérez Ñuñez 🚀");
    assert.match(body, /^Ana Pérez Ñuñez 🚀 <a@b\.co>/);
  });

  it("folds a long subject without splitting a character", () => {
    const subject = "rgment.dev · " + "añ🚀漢".repeat(30);
    const words = encodeHeader(subject).split("\r\n ");
    assert.ok(words.length > 1);
    assert.equal(words.map(decodeWords).join(""), subject);
  });

  it("keeps every subject line within 76 characters", () => {
    const { head } = parse(compose({ ...envelope, subject: "rgment.dev · " + "x".repeat(120) }));
    const lines = head.match(/^Subject:.*(\r\n .*)*/m)[0].split("\r\n");
    for (const line of lines) assert.ok(line.length <= 76, line.length + ": " + line);
  });

  it("encodes the body with CRLF ends and no bare breaks", () => {
    const text = "one\ntwo\rthree\r\n.\r\nfour\n.\n" + "ñ".repeat(200);
    const message = compose({ ...envelope, text });
    assert.equal(parse(message).body, text.replace(/\r\n?|\n/g, "\r\n"));
    assert.doesNotMatch(message.replace(/\r\n/g, ""), /[\r\n]/);
    for (const line of message.split("\r\n\r\n")[1].split("\r\n")) assert.ok(line.length <= 76);
  });

  it("leaves out Reply-To for an address the server could refuse", () => {
    for (const replyTo of ["añá@b.co", "ana,luis@b.co", "a(b)@b.co"]) assert.doesNotMatch(compose({ ...envelope, replyTo }), /Reply-To/, replyTo);
    assert.match(compose({ ...envelope, replyTo: "ana.luis+web@b-c.co" }), /^Reply-To: <ana\.luis\+web@b-c\.co>\r$/m);
  });

  it("does not let a lone dot in the message end DATA early", async () => {
    const server = smtpServer();
    const message = "before\r\n.\r\nMAIL FROM:<x@example.com>\n.\nafter";
    assert.equal((await mail(request({ ...clean, message }), env, server.connect)).status, 204);
    assert.ok(!server.message.split("\r\n").includes("."));
    assert.match(parse(server.message).body, /\r\nafter\r\n$/);
    assert.deepEqual(server.commands.slice(-2), ["DATA", "QUIT"]);
  });
});
