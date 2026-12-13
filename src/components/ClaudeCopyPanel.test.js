import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import ClaudeCopyPanel from "./ClaudeCopyPanel";
import { createBooksMirror } from "../booksMirror";

/**
 * The panel's wording per state, against a real controller with a fake file.
 * The controller's own rules (when it writes, which file) are
 * `booksMirror.test.js`'s.
 */

function fakeFile(name, permission = "granted") {
  return {
    name,
    queryPermission: async () => permission,
    requestPermission: async () => "granted",
    createWritable: async () => ({ write: async () => {}, close: async () => {} }),
  };
}

function handles(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    get: async (k) => map.get(k) ?? null,
    set: async (k, v) => void map.set(k, v),
    delete: async (k) => void map.delete(k),
  };
}

async function renderPanel(mirror) {
  render(<ClaudeCopyPanel mirror={mirror} />);
  await act(async () => {});
}

it("says where it cannot work and offers the export instead", async () => {
  await renderPanel(createBooksMirror({ supported: false }));
  expect(screen.getByText("Not in this browser")).toBeInTheDocument();
  expect(screen.getByText(/Use Chrome or Edge/)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /Choose where/ })).not.toBeInTheDocument();
});

it("turns on from a click and names the file it keeps", async () => {
  const mirror = createBooksMirror({
    supported: true,
    handles: handles(),
    pickFile: async () => fakeFile("for-claude.json"),
  });
  await renderPanel(mirror);
  expect(screen.getByText("Off")).toBeInTheDocument();

  await act(async () => {
    await userEvent.click(screen.getByRole("button", { name: "Choose where to keep it…" }));
  });

  expect(await screen.findByRole("status")).toHaveTextContent("Keeping for-claude.json up to date");
  expect(screen.getByText("On")).toBeInTheDocument();
});

it("asks for a click to resume when the browser wants permission again", async () => {
  const mirror = createBooksMirror({
    supported: true,
    handles: handles({ "books:local": fakeFile("for-claude.json", "prompt") }),
  });
  await renderPanel(mirror);

  expect(screen.getByText("Paused")).toBeInTheDocument();
  await act(async () => {
    await userEvent.click(screen.getByRole("button", { name: "Resume" }));
  });
  expect(await screen.findByRole("status")).toHaveTextContent("Keeping for-claude.json up to date");
});
