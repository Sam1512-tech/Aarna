import { describe, expect, it, vi } from "vitest";
import { addInTurn } from "./add-in-turn";

const files = (...names: string[]) => names.map((name) => ({ name }));

describe("addInTurn", () => {
  it("adds one at a time in the order given, even when an earlier one is slower", async () => {
    const log: string[] = [];
    const delays: Record<string, number> = { a: 15, b: 1, c: 5 };
    const lines = await addInTurn(
      files("a", "b", "c"),
      async ({ name }) => {
        log.push(`start ${name}`);
        await new Promise((r) => setTimeout(r, delays[name]));
        log.push(`end ${name}`);
      },
      (n) => log.push(`picture ${n}`),
    );
    expect(log).toEqual([
      "picture 1", "start a", "end a",
      "picture 2", "start b", "end b",
      "picture 3", "start c", "end c",
    ]);
    expect(lines).toEqual([]);
  });

  it("carries on after one that fails, and names it", async () => {
    const added: string[] = [];
    const lines = await addInTurn(
      files("a.jpg", "b.jpg", "c.jpg"),
      async ({ name }) => {
        if (name === "b.jpg") throw new Error("Upload failed — try again");
        added.push(name);
      },
      () => {},
    );
    expect(added).toEqual(["a.jpg", "c.jpg"]);
    expect(lines).toEqual(["1 of 3 images wasn't added:", "b.jpg: Upload failed — try again"]);
  });

  it("lists every one that failed", async () => {
    const lines = await addInTurn(files("a.jpg", "b.jpg"), () => Promise.reject("no reason given"), () => {});
    expect(lines).toEqual([
      "2 of 2 images weren't added:",
      "a.jpg: Upload failed — try again",
      "b.jpg: Upload failed — try again",
    ]);
  });

  it("says only the reason when a single picture was picked", async () => {
    const add = vi.fn().mockRejectedValueOnce(new Error("a.jpg is over 30 MB"));
    expect(await addInTurn(files("a.jpg"), add, () => {})).toEqual(["a.jpg is over 30 MB"]);
    expect(await addInTurn(files("a.jpg"), add, () => {})).toEqual([]);
  });
});
