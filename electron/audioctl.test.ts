import { describe, expect, it } from "vitest";
import { Audioctl, AudioctlError } from "./audioctl.js";
import type { QuietResult } from "./spawn-quiet.js";

type Call = { exePath: string; args: string[]; timeoutMs: number };

/** An Audioctl whose process runner is a fake; `reply` decides each run. */
function make(reply: (args: string[]) => QuietResult | Error) {
  const calls: Call[] = [];
  const audioctl = new Audioctl({
    exePath: "audioctl.exe",
    timeoutMs: 1234,
    exec: async (exePath, args, timeoutMs) => {
      calls.push({ exePath, args, timeoutMs });
      const out = reply(args);
      if (out instanceof Error) throw out;
      return out;
    },
  });
  return { audioctl, calls };
}

const ok = (stdout: string): QuietResult => ({ stdout, stderr: "" });

/** What execFile rejects with on a non-zero exit: stdout, stderr and a numeric code. */
function exitError(code: number | string, stdout: string, stderr = "", message = "failed") {
  return Object.assign(new Error(message), { code, stdout, stderr });
}

const endpoint = {
  id: "{a}",
  name: "Speakers",
  flow: "render",
  state: "active",
  isDefault: true,
  isDefaultComms: false,
  formFactor: 1,
  association: null,
  volume: 40,
  mute: false,
};

describe("Audioctl JSON parsing", () => {
  it("returns the parsed endpoint array from list", async () => {
    const { audioctl, calls } = make(() => ok(JSON.stringify([endpoint])));
    expect(await audioctl.list()).toEqual([endpoint]);
    expect(calls[0]).toEqual({ exePath: "audioctl.exe", args: ["list"], timeoutMs: 1234 });
  });

  it("rejects a list answer that is not an array", async () => {
    const { audioctl } = make(() => ok('{"ok":true}'));
    await expect(audioctl.list()).rejects.toThrow(/did not return a JSON array/);
  });

  it("rejects a sessions answer that is not an array", async () => {
    const { audioctl } = make(() => ok('{"ok":true}'));
    await expect(audioctl.sessions()).rejects.toThrow(/did not return a JSON array/);
  });

  it("returns sessions as parsed", async () => {
    const rows = [{ id: "s1", pid: 4, exePath: null, name: "x", state: "active", isSystemSounds: false, volume: 50, mute: false }];
    const { audioctl } = make(() => ok(JSON.stringify(rows)));
    expect(await audioctl.sessions()).toEqual(rows);
  });

  it("maps output that is not JSON to an AudioctlError carrying the output", async () => {
    const { audioctl } = make(() => ok("Unhandled exception"));
    const err = await audioctl.list().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AudioctlError);
    expect((err as AudioctlError).message).toContain("invalid JSON: Unhandled exception");
    expect((err as AudioctlError).command).toEqual(["list"]);
  });
});

describe("Audioctl error mapping", () => {
  it("maps an {ok:false} payload on a failing exit to its error text and exit code", async () => {
    const { audioctl } = make(() => exitError(1, '{"ok":false,"error":"no such endpoint"}', "warn"));
    const err = (await audioctl.setDefault("{x}").catch((e: unknown) => e)) as AudioctlError;
    expect(err).toBeInstanceOf(AudioctlError);
    expect(err.message).toBe("no such endpoint");
    expect(err.exitCode).toBe(1);
    expect(err.stderr).toBe("warn");
    expect(err.command).toEqual(["set-default", "{x}"]);
  });

  it("maps an {ok:false} payload even when the exit code was 0", async () => {
    const { audioctl } = make(() => ok('{"ok":false,"error":"denied"}'));
    await expect(audioctl.mute("{x}")).rejects.toThrow("denied");
  });

  it("maps a spawn failure with no output (missing exe, timeout) to 'failed to run'", async () => {
    const { audioctl } = make(() => exitError("ENOENT", "", "", "spawn audioctl.exe ENOENT"));
    const err = (await audioctl.list().catch((e: unknown) => e)) as AudioctlError;
    expect(err).toBeInstanceOf(AudioctlError);
    expect(err.message).toBe("audioctl failed to run: spawn audioctl.exe ENOENT");
    expect(err.exitCode).toBeNull();
  });

  it("accepts an {ok:true} payload as success", async () => {
    const { audioctl } = make(() => ok('{"ok":true}'));
    await expect(audioctl.enable("{x}")).resolves.toBeUndefined();
  });

  it("does not treat an {ok:false} payload without a string error as a failure", async () => {
    const { audioctl } = make(() => ok('{"ok":false}'));
    await expect(audioctl.disable("{x}")).resolves.toBeUndefined();
  });
});

describe("Audioctl commands", () => {
  it("builds the argument list for each command", async () => {
    const { audioctl, calls } = make(() => ok('{"ok":true}'));
    await audioctl.setVolume("{x}", 30);
    await audioctl.rename("{x}", "Desk");
    await audioctl.rename("{x}", "Desk", "USB");
    await audioctl.setType("{x}", 3, "icon.ico");
    await audioctl.setAppVolume(["s1", "s2"], 70);
    await audioctl.setAppMute(["s1"], true);
    await audioctl.setAppMute(["s1"], false);
    await audioctl.appIcon("C:\\a.exe", "out.png", 32);
    expect(calls.map((c) => c.args)).toEqual([
      ["set-volume", "{x}", "30"],
      ["rename", "{x}", "Desk"],
      ["rename", "{x}", "Desk", "USB"],
      ["set-type", "{x}", "3", "icon.ico"],
      ["set-app-volume", "70", "s1", "s2"],
      ["mute-app", "s1"],
      ["unmute-app", "s1"],
      ["app-icon", "C:\\a.exe", "out.png", "32"],
    ]);
  });

  it("rejects out-of-range volumes and empty session lists without spawning", async () => {
    const { audioctl, calls } = make(() => ok('{"ok":true}'));
    await expect(audioctl.setVolume("{x}", 101)).rejects.toThrow(RangeError);
    await expect(audioctl.setVolume("{x}", 1.5)).rejects.toThrow(RangeError);
    await expect(audioctl.setAppVolume([], 10)).rejects.toThrow(RangeError);
    await expect(audioctl.setAppMute([], true)).rejects.toThrow(RangeError);
    expect(calls).toEqual([]);
  });
});
