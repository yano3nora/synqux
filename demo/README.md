# synqux demo

A manual demo for syncing a counter and ledger across devices with the Firebase emulator. It is not included in the npm package (`files: ["dist"]`), and CI does not depend on it.

## Getting Started

```sh
# 1. Start the RTDB emulator (requires Java; npx downloads firebase-tools)
npm run demo:emulator

# 2. Start the dev server in another terminal
npm run demo
# Open http://localhost:5173 in multiple tabs
```

- Use `?group=xxx` to choose a room. Use `?role=dedicated` or `?role=guest` to change roles.
- The alias reads src directly, so API changes appear without a build.

## Testcases

1. Click +1 in either of two tabs and see the update in both (matching application order).
2. The latest connected tab becomes HOST 👑. Close it and a remaining tab takes over (onDisconnect -> migration).
3. Reload the page and see the count restored (snapshot restore).
4. Keep clicking +10 past 100. The request is rejected and only that tab shows the message (reducer validation).
5. A tab with `?role=dedicated` always stays the host.
6. A tab with `?role=guest` never becomes the host (but can send requests).
7. Click the guest/player role buttons to call `setRole`. The self ID stays the same while the host role moves or another tab takes over.
8. Open every tab with `?slowMs=0` and click +1. Every adjudication now counts as slow: `host slow?` turns to SLOW in all tabs, `connections/{group}/{hostId}/slow` becomes `true`, and `logs/{group}/inspections` gets a record with `ackMs`. Stop clicking and the flag clears after about 10 seconds. Without the parameter (default 1000ms) nothing is flagged or recorded on a local emulator.
9. Click the guest button in every tab, then click +1. The count stays the same because no tab is the host. Click unsubscribe and then subscribe in one tab. That tab rejoins as a player, becomes the host, and adjudicates the pending request (re-subscribe on the same instance).
10. Click `Move 3 (publishMany)` in one tab. All three pieces show the same value in every tab, and `channels/{group}/pieces` in the emulator UI holds the three keys. `keys in last delivery` shows how many keys arrived within one task; compare it with `Move 3 (publish x3)`.

## Stress mode

Counter additions produce the same value in any order, so use the ledger's running
hash to check the ordering guarantee and exactly-once application of concurrent requests.

1. Start the RTDB emulator and demo by following Getting Started.
2. Open at least three tabs in the same `group`.
3. Run `Storm x50` or `Storm x200` in each tab. You can also open every tab at
   the same URL with `?storm=200` to start automatically.
4. After the storms finish, wait until all requests settle.

Pruned requests beyond the 200-request limit are archived under `logs/{groupId}/requests` and can be checked in the emulator UI.

The test passes when **the ledger count and hash match exactly in every tab**. Any
difference means there is a bug in ordering or exactly-once application.

Closing a tab during a storm adds host migration. A known tradeoff in the dual-host
window (SPEC.md, "既知トレードオフ") can cause a temporary divergence. Treat a
mismatch as a bug **only during stable operation without a host change**.

## Bot mode

Open every tab with `?bot=1` to enable a host-driven multi-step chain (`automations`).
Rules are instance config, so a tab without the flag drives nothing when it becomes
the host. The chain models a bot that keeps dispatching dependent actions, where
each step is only valid after the previous one was applied:

1. `bot-fill`: while `count < 50`, request `stepTo(count + 1)`. The reducer accepts
   only the next value, so a stale or duplicated issue is rejected (log-only).
2. `bot-unlock`: once `count === 50`, unlock the ledger whenever a storm locks it.

Only the host evaluates the rules, and every rule reads synced state alone, so:

- Close the host tab while the count is climbing. The next host continues from the
  current count without any handover.
- Click `reset` to start the chain again from 0.
- Combine with `?storm=200` in several tabs to mix client requests into the chain.

The test passes when **every tab shows the same count and ledger hash** after the
chain settles, and the count never skips or repeats a step (watch the console for
`stepTo out of order` logs, which are the rejected re-issues). The same caveat as
Stress mode applies to host changes mid-chain: judge only stable operation.

