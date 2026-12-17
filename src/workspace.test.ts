import test from "node:test";
import assert from "node:assert/strict";
import { defaultLayout, fitLayout, isLayout, rankCommands, remember } from "./workspace.ts";

test("the palette ranks exact prefixes above fuzzy matches, supports umlauts and only remembers available commands", () => {
  const commands = ["Projektordner öffnen", "Öffnen", "Paket importieren"].map(label => ({ id: label, label, group: "Aktion", run() {} }));
  assert.equal(rankCommands(commands, "offn", [commands[0].id])[0].label, "Öffnen");
  assert.equal(rankCommands(commands, "prj off", [])[0].label, commands[0].label);
  assert.equal(rankCommands(commands, "", ["removed", commands[2].id])[0].label, commands[2].label);
  assert.deepEqual(rankCommands(commands, "zzzz", []), []);
  assert.deepEqual(remember([1, 2, 3], 2, 2), [2, 1]);
});

test("stored pane dimensions leave room for the center and reject corrupt data", () => {
  assert.ok(isLayout(defaultLayout));
  assert.ok(!isLayout({ ...defaultLayout, thumbnail: 1 }));
  assert.ok(!isLayout({ ...defaultLayout, right: NaN }));
  const large = { ...defaultLayout, left: 380, right: 680 };
  const panes = fitLayout(large, 960);
  assert.ok(panes.left + panes.right <= 562 && panes.right >= 290);
  assert.deepEqual(fitLayout({ ...large, hideLeft: true }, 960), { left: 0, right: 562 });
});
