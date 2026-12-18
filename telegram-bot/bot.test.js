import { test, expect, mock } from "bun:test";
import { EventEmitter } from "events";

// bot.js wires itself up on import, so fake the Telegram client and the sync child process
const bots = [];
const children = [];
mock.module("node-telegram-bot-api", () => ({
  default: class {
    constructor(token, options) {
      this.options = options;
      this.handlers = {};
      bots.push(this);
    }
    async getUpdates() { return []; }
    on(event, fn) {
      (this.handlers[event] ??= []).push(fn);
    }
    async sendMessage() {
      return { message_id: 2 };
    }
    async editMessageText() {
      return {};
    }
    async answerCallbackQuery() {
      return true;
    }
  },
}));
mock.module("child_process", () => ({
  spawn: () => {
    const child = new EventEmitter();
    child.stdin = { written: "", write(text) { this.written += text; } };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    children.push(child);
    return child;
  },
}));

process.env.TOKEN = "test-token";
process.env.USER_ID = "42";
await import("./bot.js");
const emit = (event, arg) => Promise.all(bots[0].handlers[event].map((fn) => fn(arg)));
const from = { id: 42 };
const chat = { id: 7 };

test("the SMS code sent while the business sync waits goes to the sync's stdin, once", async () => {
  await emit("callback_query", { id: "q", data: "go_business", from, message: { chat, message_id: 1 } });
  const child = children[0];

  // A number before ICS asks for the code is just a message
  await emit("message", { chat, from, message_id: 2, text: "111111" });
  expect(child.stdin.written).toBe("");

  child.stderr.emit("data", Buffer.from('{"step":"otp_wait","message":"ICS sent an SMS code"}\n'));
  await emit("message", { chat, from, message_id: 3, text: "240 977" });
  expect(child.stdin.written).toBe("240977\n");

  await emit("message", { chat, from, message_id: 4, text: "123456" });
  expect(child.stdin.written).toBe("240977\n");
});

test("empty successful polls reset the delay and error streak", async () => {
  const bot = bots[0];
  const error = Object.assign(new Error("gateway"), { response: { statusCode: 502 } });
  for (let i = 0; i < 12; i++) await emit("polling_error", error);
  expect(bot.options.polling.interval).toBe(60000);
  expect(await bot.getUpdates()).toEqual([]);
  expect(bot.options.polling.interval).toBe(300);
  await emit("polling_error", error);
  expect(bot.options.polling.interval).toBe(1000);
  await bot.getUpdates();
});

test("respect Telegram retry_after even above the local cap", async () => {
  const error = Object.assign(new Error("limit"), {
    response: { statusCode: 429, body: { parameters: { retry_after: 90 } } },
  });
  await emit("polling_error", error);
  expect(bots[0].options.polling.interval).toBe(90000);
  await bots[0].getUpdates();
});
