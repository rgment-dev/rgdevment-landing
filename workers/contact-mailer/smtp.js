const CRLF = "\r\n";
const TIMEOUT_MS = 15_000;
const ENCODED_WORD_BYTES = 39;
const PLAIN_ADDRESS = /^[\w.!#$%&'*+/=?^`{|}~-]+@[A-Za-z0-9.-]+$/;
const encoder = new TextEncoder();

const base64 = (text) => btoa(Array.from(encoder.encode(text), (byte) => String.fromCharCode(byte)).join(""));

export function encodeHeader(text) {
  const words = [];
  let word = "";
  for (const character of text) {
    if (encoder.encode(word + character).length > ENCODED_WORD_BYTES) {
      words.push(word);
      word = "";
    }
    word += character;
  }
  words.push(word);
  return words.map((one) => `=?UTF-8?B?${base64(one)}?=`).join(`${CRLF} `);
}

export function compose({ to, from, replyTo, subject, text }, { date = new Date(), id = crypto.randomUUID() } = {}) {
  const headers = [
    `From: <${from}>`,
    `To: <${to}>`,
    // Any other address could make the server refuse the message; the body carries it either way.
    ...(PLAIN_ADDRESS.test(replyTo) ? [`Reply-To: <${replyTo}>`] : []),
    `Subject: ${encodeHeader(subject)}`,
    `Date: ${date.toUTCString().replace("GMT", "+0000")}`,
    `Message-ID: <${id}@${from.split("@").pop()}>`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
  ];
  const body = base64(text.replace(/\r\n?|\n/g, CRLF)).match(/.{1,76}/g) ?? [];
  return [...headers, "", ...body].join(CRLF);
}

function replies(readable) {
  const reader = readable.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  return async (step, expected) => {
    for (;;) {
      const end = buffer.indexOf(CRLF);
      if (end === -1) {
        const { done, value } = await reader.read();
        if (done) throw new Error(`SMTP closed at ${step}`);
        buffer += value;
        continue;
      }
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + CRLF.length);
      if (line[3] === "-") continue;
      if (!line.startsWith(expected)) throw new Error(`SMTP refused ${step}: ${line.slice(0, 200)}`);
      return;
    }
  };
}

async function converse(socket, { user, password }, letter) {
  const expect = replies(socket.readable);
  const writer = socket.writable.getWriter();
  const say = async (step, line, expected) => {
    await writer.write(encoder.encode(line + CRLF));
    await expect(step, expected);
  };
  await expect("greeting", "220");
  await say("EHLO", `EHLO ${user.split("@").pop()}`, "250");
  await say("AUTH", `AUTH PLAIN ${base64(`\0${user}\0${password}`)}`, "235");
  await say("MAIL FROM", `MAIL FROM:<${letter.from}>`, "250");
  await say("RCPT TO", `RCPT TO:<${letter.to}>`, "250");
  await say("DATA", "DATA", "354");
  await say("message", `${compose(letter)}${CRLF}.`, "250");
  await writer.write(encoder.encode(`QUIT${CRLF}`)).catch(() => {});
}

export async function submit(connect, { host, port, user, password }, letter, timeout = TIMEOUT_MS) {
  const socket = connect({ hostname: host, port }, { secureTransport: "on", allowHalfOpen: false });
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("SMTP timed out")), timeout);
  });
  try {
    await Promise.race([converse(socket, { user, password }, letter), deadline]);
  } finally {
    clearTimeout(timer);
    await socket.close().catch(() => {});
  }
}
