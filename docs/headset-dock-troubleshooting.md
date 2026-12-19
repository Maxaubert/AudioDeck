# Headset dock stops being detected

Source: live debugging on 2026-12-19.

## Symptom

The headset goes on its dock, sound stops, and AudioDeck does not switch output.
`daemon.log` shows nothing new for the headset.

## What happened on 2026-12-19

- `headsetcontrol.exe` hung on every call, even `-h`.
- Reading the serial string of one HID node of a game controller never returned:
  Flydigi Vader 5 Pro, `VID_37D7&PID_2401&IG_01` (its XInput gamepad node).
  Its other nodes answered. HeadsetControl reads every HID device, so one stuck
  device blocks the headset too.
- AudioDeck kills the call after 5 s and carries on without the dock state
  (`refreshHeadsets` in `electron/poller.ts`). Since v0.2.20 `daemon.log` gets one
  line, `headset detection failed`, and one when it works again. Before that it
  logged nothing.
- A replug was reported as not helping. A Windows restart fixed it.
- Root cause: unknown. The restart removed the stuck state.

## Next time, before you restart

1. Find the stuck device: `pwsh docs/hidprobe.ps1` and look for `HUNG`.
2. Stop programs that use that device one at a time (controller software, Steam),
   and run the probe again after each.
3. Restart only that device (admin): `pnputil /restart-device "<instance id>"`.
4. Write down what cleared it here.
