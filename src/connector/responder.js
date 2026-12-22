import { answerRequest } from "./answer";
import { MAX_RESPONSE_CHARS, REQUEST_EVENT, RESPONSE_EVENT, topicFor } from "./protocol";

/**
 * This tab, answering the web connector.
 *
 * Joins the person's private channel (`canopy-mcp:<user id>`), says it is
 * present, and answers the requests the relay (`api/mcp.js`) addresses to it —
 * by `to`, its device id, because the relay picks one present tab per call so
 * a change is applied once, not once per open tab or device.
 *
 * `getContext()` is read afresh for every request — the books as this tab has
 * them now, the household's switches, whether this person may write — and
 * `apply(write, expected)` lands a change in the live stores. Both come from
 * `useClaudeConnector`, so this file holds no React and no storage, and the
 * suite can drive it with a channel made of plain functions.
 *
 * Returns `{ stop, retrack }`. `onState` hears "connecting", "listening" and
 * "error".
 */
export function createResponder({ supabase, userId, deviceId, getContext, apply, onState = () => {} }) {
  const channel = supabase.channel(topicFor(userId), {
    config: { private: true, presence: { key: deviceId }, broadcast: { self: false, ack: true } },
  });
  let stopped = false;
  const startedAt = new Date().toISOString();
  const presence = () => ({ since: startedAt, writes: Boolean(getContext().allowWrites) });

  channel.on("broadcast", { event: REQUEST_EVENT }, ({ payload }) => {
    if (stopped || !payload || payload.to !== deviceId || typeof payload.id !== "string") return;
    const reply = respond(payload);
    channel.send({ type: "broadcast", event: RESPONSE_EVENT, payload: { id: payload.id, ...reply } });
  });

  function respond(payload) {
    let outcome;
    let context;
    try {
      context = getContext();
      outcome = answerRequest(payload, context);
    } catch (error) {
      return { ok: false, text: `Canopy Budget could not answer: ${error?.message ?? error}` };
    }
    if (outcome.write) {
      // Against the books the change was worked out from, so an edit that
      // arrived in between is never written over.
      const applied = apply(outcome.write, context.documents);
      if (!applied.ok) return { ok: false, text: `Not changed: ${applied.error}` };
    }
    const text = outcome.text.length > MAX_RESPONSE_CHARS ? outcome.text.slice(0, MAX_RESPONSE_CHARS) : outcome.text;
    return { ok: outcome.ok, text };
  }

  onState("connecting");
  channel.subscribe((status) => {
    if (stopped) return;
    if (status === "SUBSCRIBED") {
      channel.track(presence());
      onState("listening");
    } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
      onState("error");
    }
  });

  return {
    /** Say again what this tab allows, after a switch moved. */
    retrack() {
      if (!stopped) channel.track(presence());
    },
    stop() {
      if (stopped) return;
      stopped = true;
      channel.untrack();
      supabase.removeChannel(channel);
    },
  };
}
