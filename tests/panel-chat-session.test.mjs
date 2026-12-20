// 对话多会话回归：修「永远是同一个 default 会话」——启动应恢复最近/上次会话并载入其消息；
// 点「新对话」应生成独立 sessionId、写入 localStorage，并在发送时传给 chatStream。
import test from "node:test";
import assert from "node:assert/strict";
import { withPanel, tick } from "./panel-helper.mjs";

test("对话启动恢复：优先最近会话并载入其消息（不固定 default）", async () => {
  const msgCalls = [];
  await withPanel(async ({ window }) => {
    await tick(100);
    const log = window.document.getElementById("chat-log").textContent;
    assert.ok(log.includes("最近会话的消息"), `应载入最近会话消息，实得: ${log.slice(0, 120)}`);
    assert.deepEqual(msgCalls, ["s-latest"]);
    assert.equal(window.localStorage.getItem("mianshi-chat-last-session"), "s-latest");
    const active = window.document.querySelector(".chat-session-chip.active");
    assert.equal(active?.dataset.sid, "s-latest", "会话列表高亮当前会话");
  }, {
    chatSessions: async () => ({
      ok: true,
      sessions: [
        { id: "s-latest", title: "最近会话", count: 2, updatedAt: 2 },
        { id: "default", title: "旧会话", count: 1, updatedAt: 1 },
      ],
    }),
    chatMessages: async (sid) => {
      msgCalls.push(sid);
      return { ok: true, messages: sid === "s-latest" ? [{ role: "user", content: "最近会话的消息" }] : [{ role: "user", content: "旧会话消息" }] };
    },
  });
});

test("新对话：生成独立 sessionId、写入 localStorage，发送时作为 sessionId 传入", async () => {
  const sent = [];
  await withPanel(async ({ window }) => {
    await tick(100);
    assert.equal(window.localStorage.getItem("mianshi-chat-last-session"), "s-latest");
    window.document.getElementById("chat-new-session").click();
    await tick(50);
    const fresh = window.localStorage.getItem("mianshi-chat-last-session");
    assert.match(String(fresh || ""), /^s-/, "新对话生成 s- 开头 sessionId");
    assert.notEqual(fresh, "s-latest", "新对话不能复用旧会话 id");
    window.document.getElementById("chat-input").value = "在吗";
    window.document.getElementById("chat-send").click();
    await tick(100);
    assert.deepEqual(sent, [fresh], "发送必须带新会话 id（不能落回 default）");
  }, {
    chatSessions: async () => ({ ok: true, sessions: [{ id: "s-latest", title: "最近会话", count: 2, updatedAt: 2 }] }),
    chatMessages: async () => ({ ok: true, messages: [] }),
    chatStream: async (_msg, _history, _onEvent, sid) => { sent.push(sid); return { ok: true, reply: "在的", history: [] }; },
  });
});
