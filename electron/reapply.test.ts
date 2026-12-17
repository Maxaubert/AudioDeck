<<<<<<< HEAD
import { describe, expect, it } from "vitest";
import { nameDrifts } from "./reapply.js";

describe("nameDrifts", () => {
  it("is false when the composed name matches name and suffix", () => {
    expect(nameDrifts("Speakers (USB Audio)", { name: "Speakers", suffix: "USB Audio" })).toBe(false);
  });

  it("is true when the suffix changed", () => {
    expect(nameDrifts("Speakers (Other)", { name: "Speakers", suffix: "USB Audio" })).toBe(true);
  });

  it("settles for a suffix with an unbalanced closing paren", () => {
    expect(nameDrifts("A (B))", { name: "A", suffix: "B)" })).toBe(false);
  });

  it("settles for a suffix with an unbalanced opening paren", () => {
    expect(nameDrifts("A (x (y)", { name: "A", suffix: "x (y" })).toBe(false);
  });

  it("settles for a name that itself ends in brackets", () => {
    expect(nameDrifts("Desk (left)", { name: "Desk (left)" })).toBe(false);
  });

  it("is true when only the name was reset", () => {
    expect(nameDrifts("Realtek Audio (Realtek(R) Audio)", { name: "Speakers" })).toBe(true);
=======
import { beforeAll, describe, expect, it } from "vitest";
import { reapplyCustomizations } from "./reapply.js";
import type { AudioControl, Endpoint } from "./audioctl.js";

beforeAll(() => {
  // restartShellHost must never touch the real shell.
  process.env.AUDIODECK_TEST_MODE = "1";
});

function endpoint(id: string, name: string, formFactor: number | null = 1): Endpoint {
  return {
    id,
    name,
    flow: "render",
    state: "active",
    isDefault: false,
    isDefaultComms: false,
    formFactor,
    association: null,
    volume: 50,
    mute: false,
  };
}

/** Records rename and setType calls; `failRename` makes rename reject. */
function fakeAudioctl(failRename = false) {
  const calls: string[][] = [];
  const audioctl = {
    rename: async (id: string, name: string, suffix?: string) => {
      calls.push(["rename", id, name, suffix ?? ""]);
      if (failRename) throw new Error("rejected");
    },
    setType: async (id: string, formFactor: number) => {
      calls.push(["setType", id, String(formFactor)]);
    },
  } as unknown as AudioControl;
  return { audioctl, calls };
}

describe("reapplyCustomizations", () => {
  it("renames an endpoint whose name drifted", async () => {
    const { audioctl, calls } = fakeAudioctl();
    await reapplyCustomizations(
      audioctl,
      { "{r1}": { name: "Desk", suffix: "USB" } },
      [endpoint("{r1}", "Realtek Speakers (Realtek Audio)")],
    );
    expect(calls).toEqual([["rename", "{r1}", "Desk", "USB"]]);
  });

  it("does nothing when name and suffix already match", async () => {
    const { audioctl, calls } = fakeAudioctl();
    await reapplyCustomizations(
      audioctl,
      { "{r2}": { name: "Desk", suffix: "USB" } },
      [endpoint("{r2}", "Desk (USB)")],
    );
    expect(calls).toEqual([]);
  });

  it("keeps the current title when only the suffix is wanted", async () => {
    const { audioctl, calls } = fakeAudioctl();
    await reapplyCustomizations(
      audioctl,
      { "{r3}": { suffix: "USB" } },
      [endpoint("{r3}", "Speakers (Old)")],
    );
    expect(calls).toEqual([["rename", "{r3}", "Speakers", "USB"]]);
  });

  it("sets the type back when the form factor drifted", async () => {
    const { audioctl, calls } = fakeAudioctl();
    await reapplyCustomizations(
      audioctl,
      { "{r4}": { typeKey: "headphones" } },
      [endpoint("{r4}", "Out", 1)],
    );
    expect(calls).toEqual([["setType", "{r4}", "3"]]);
  });

  it("leaves a type alone when it already matches or the key is unknown", async () => {
    const { audioctl, calls } = fakeAudioctl();
    await reapplyCustomizations(
      audioctl,
      { "{r5}": { typeKey: "headphones" }, "{r6}": { typeKey: "nonsense" } },
      [endpoint("{r5}", "Out", 3), endpoint("{r6}", "Out2", 1)],
    );
    expect(calls).toEqual([]);
  });

  it("skips customizations for endpoints Windows does not list", async () => {
    const { audioctl, calls } = fakeAudioctl();
    await reapplyCustomizations(audioctl, { "{gone}": { name: "X" } }, [endpoint("{other}", "Y")]);
    expect(calls).toEqual([]);
  });

  it("backs off an endpoint that rejected a write, then tries again later", async () => {
    const failing = fakeAudioctl(true);
    const eps = [endpoint("{r7}", "Wrong")];
    const wanted = { "{r7}": { name: "Right" } };
    await reapplyCustomizations(failing.audioctl, wanted, eps);
    await reapplyCustomizations(failing.audioctl, wanted, eps);
    expect(failing.calls).toHaveLength(1); // second tick is inside the backoff

    const ok = fakeAudioctl();
    for (let i = 0; i < 30; i++) await reapplyCustomizations(ok.audioctl, wanted, eps);
    expect(ok.calls.length).toBeGreaterThanOrEqual(1);
  });

  it("does not let one failing endpoint stop the others", async () => {
    const calls: string[] = [];
    const audioctl = {
      rename: async (id: string) => {
        calls.push(id);
        if (id === "{r8}") throw new Error("rejected");
      },
      setType: async () => undefined,
    } as unknown as AudioControl;
    await reapplyCustomizations(
      audioctl,
      { "{r8}": { name: "A" }, "{r9}": { name: "B" } },
      [endpoint("{r8}", "x"), endpoint("{r9}", "y")],
    );
    expect(calls).toEqual(["{r8}", "{r9}"]);
>>>>>>> 70f96cc (refactor(daemon): one owner for config, plus tests for the core loop)
  });
});
