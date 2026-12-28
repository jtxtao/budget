import { REQUEST_EVENT, RESPONSE_EVENT, topicFor } from "./protocol";
import { createResponder } from "./responder";

/**
 * The tab's end of the channel, over a channel made of plain functions: what
 * it says when it joins, which requests it answers, what it sends back, and
 * that a change is applied once, against the books it was worked out from.
 */

jest.mock("./answer", () => ({ answerRequest: jest.fn() }));
const { answerRequest } = require("./answer");

function fakeSupabase() {
  const handlers = {};
  const channel = {
    on: jest.fn((type, filter, handler) => {
      handlers[`${type}:${filter.event}`] = handler;
      return channel;
    }),
    subscribe: jest.fn((callback) => {
      channel.status = callback;
      return channel;
    }),
    track: jest.fn(),
    untrack: jest.fn(),
    send: jest.fn(),
  };
  const supabase = { channel: jest.fn(() => channel), removeChannel: jest.fn() };
  const request = (payload) => handlers[`broadcast:${REQUEST_EVENT}`]({ payload });
  return { supabase, channel, request };
}

function start(overrides = {}) {
  const fake = fakeSupabase();
  const context = { documents: { transactions: [] }, allowWrites: false, canWrite: true };
  const apply = jest.fn(() => ({ ok: true }));
  const onState = jest.fn();
  const responder = createResponder({
    supabase: fake.supabase,
    userId: "user-1",
    deviceId: "tab-a",
    getContext: () => context,
    apply,
    onState,
    ...overrides,
  });
  return { ...fake, responder, apply, onState, context };
}

beforeEach(() => answerRequest.mockReset());

test("joins the person's own private channel and says it is present once subscribed", () => {
  const { supabase, channel, onState } = start();
  expect(supabase.channel).toHaveBeenCalledWith(topicFor("user-1"), expect.objectContaining({
    config: expect.objectContaining({ private: true, presence: { key: "tab-a" } }),
  }));
  expect(onState).toHaveBeenLastCalledWith("connecting");
  channel.status("SUBSCRIBED");
  expect(channel.track).toHaveBeenCalledWith(expect.objectContaining({ writes: false }));
  expect(onState).toHaveBeenLastCalledWith("listening");
  channel.status("CHANNEL_ERROR");
  expect(onState).toHaveBeenLastCalledWith("error");
});

test("answers only what is addressed to it", () => {
  const { channel, request } = start();
  request({ id: "r1", to: "tab-b", name: "books_overview" });
  expect(answerRequest).not.toHaveBeenCalled();
  expect(channel.send).not.toHaveBeenCalled();
});

test("sends the answer back under the request's id", () => {
  answerRequest.mockReturnValue({ ok: true, text: '{"a":1}', write: null });
  const { channel, request, apply } = start();
  request({ id: "r1", to: "tab-a", name: "books_overview", arguments: {} });
  expect(apply).not.toHaveBeenCalled();
  expect(channel.send).toHaveBeenCalledWith({
    type: "broadcast",
    event: RESPONSE_EVENT,
    payload: { id: "r1", ok: true, text: '{"a":1}' },
  });
});

test("applies a change against the books it was worked out from", () => {
  answerRequest.mockReturnValue({ ok: true, text: "{}", write: { transactions: [{ id: "t" }] } });
  const { request, apply, context, channel } = start();
  request({ id: "r2", to: "tab-a", name: "add_transaction", arguments: {} });
  expect(apply).toHaveBeenCalledWith({ transactions: [{ id: "t" }] }, context.documents);
  expect(channel.send.mock.calls[0][0].payload).toMatchObject({ ok: true });
});

test("a change that cannot be applied is reported, not claimed", () => {
  answerRequest.mockReturnValue({ ok: true, text: "{}", write: { transactions: [] } });
  const { request, channel } = start({ apply: () => ({ ok: false, error: "The books changed." }) });
  request({ id: "r3", to: "tab-a", name: "add_transaction" });
  expect(channel.send.mock.calls[0][0].payload).toEqual({ id: "r3", ok: false, text: "Not changed: The books changed." });
});

test("an answer that throws becomes a sentence rather than silence", () => {
  answerRequest.mockImplementation(() => {
    throw new Error("boom");
  });
  const { request, channel } = start();
  request({ id: "r4", to: "tab-a", name: "envelopes" });
  expect(channel.send.mock.calls[0][0].payload).toMatchObject({ id: "r4", ok: false, text: expect.stringMatching(/boom/) });
});

test("stops: leaves the channel and answers nothing more", () => {
  const { responder, channel, supabase, request } = start();
  responder.stop();
  expect(channel.untrack).toHaveBeenCalled();
  expect(supabase.removeChannel).toHaveBeenCalledWith(channel);
  request({ id: "r5", to: "tab-a", name: "books_overview" });
  expect(answerRequest).not.toHaveBeenCalled();
});
