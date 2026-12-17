# Restaurant Orders — Android

React Native / Expo source for waiter devices. The PC remains the database and printing server. This app only reads restaurant configuration, edits open table orders, and sends kitchen tickets. It cannot bill, settle, change configuration or access reports.

## Set up the PC first

1. Back up the existing POS database, deploy the updated server/public/scripts files, and restart the server. SQLite upgrades run automatically; existing sales remain intact.
2. Open the POS using **http://localhost:3000** on the billing PC. In Configuration → Mobile devices, set a non-empty registration passphrase (simple phrases are allowed).
3. In Configuration → Kitchen printer & queue, enter the Wi-Fi printer IP, TCP port (usually 9100), paper width and auto-cut preference. Enable, save and print a test. The printer must support raw ESC/POS over TCP; a Wi-Fi connection alone does not guarantee compatibility. The Bill printer tab still controls the existing USB bill printer independently.
4. Reserve the PC and kitchen printer IP addresses in the router. Connect phones to the same reachable staff Wi-Fi; disable guest/client isolation. Run `setup.bat -AllowLan` as Administrator to allow the POS port through Windows Firewall. Keep the PC awake.
5. On each Android device, register with the PC's IPv4 address, port, passphrase and a unique Waiter Name (for example `Ravi`). The name is case-insensitively unique, including revoked registrations. Tokens survive server and app restarts. The phrase is not stored by the app; tokens are kept in Android SecureStore and only token hashes are stored on the PC.

Changing the registration phrase affects future registrations only. Admins can rename devices or revoke tokens. Renames affect future activity; historical actor names stay unchanged. The registration name identifies the device and is used as the waiter name. The first device to create an order supplies its waiter name; later edits by other devices or renaming the device do not change that saved name. The hall, table and waiter print on the bill. PC-started orders without an assigned waiter retain manual waiter entry at settlement. After reinstalling or removing a connection, revoke the old device and register with a new unique name, or rename the old registration first to release its name.

Use Connection → Test & save address if the PC's IP/port changes; the same token and any unresolved request are retained. Use the server's LAN IP on phones, not `localhost`.

## Develop

Use Node **24 LTS** (22.13+ or 26+ supported by this SDK; Node 25 is outside its supported engine range).

```sh
cd android-app
npm ci
npm start
```

Expo Go can be used during development if compatible with SDK 58, but validate local networking on an installed release APK. Android HTTP access is configured by `expo-build-properties`. Native source is generated from `app.json`; the generated `android/` directory is ignored and must not be committed. The current SDK targets Android API 36. If upgrading to target 37+, implement Android's local-network runtime permission before shipping.

Checks:

```sh
npm run check
npm run export:android
npx expo prebuild --platform android --no-install
```

## Build a signed, standalone APK with EAS

On an internet-connected development computer:

```sh
cd android-app
npx eas-cli@latest login
npx eas-cli@latest init
npm run build:apk
```

`eas init` links this project to **your Expo account** and writes its project ID. Commit that project ID after linking. Both profiles in `eas.json` produce APKs for internal distribution. Allow EAS to generate/manage an Android keystore on the first build, or supply your existing keystore if updating an already distributed app. Back up the keystore and keep the same Android package ID (`com.rolexpos.orders`, customize before the first distribution). Increment `expo.android.versionCode` for future releases. EAS account authentication and signing credentials are deliberately not committed.

Download the APK from the EAS build result, transfer it to the phones, allow installation from that source, and install it. The release APK bundles its JavaScript and does not require Metro, Expo Go, or an internet connection to take orders on the restaurant LAN. Cloud building requires internet. No cloud build or signed APK is included in this repository.

## Order and printing behavior

- Registration fields are ServerIP, Port, Waiter Name and passphrase. Passphrase settings remain on the PC under Configuration → Mobile devices.
- Adding/changing an item saves it immediately to the PC and records the before/after state with server time and device identity.
- Tap Add on the right of a menu item to add one immediately. Tap the item name to choose a quantity with the −/+ buttons or direct entry.
- Tap Remove on an open order's item to delete it immediately without a reason. Quantity zero also removes an item; reasons in the edit dialog are optional. Every change still records its device, timestamp and before/after values. Only open orders can change; paid/cancelled orders are rejected by the server. Changes to previously queued kitchen items remain pending corrections until Send to kitchen is pressed.
- **Send to kitchen** captures additions and cancellations since the last queued KOT. Unsent changes are shown before sending. A second send without changes creates no extra ticket.
- The PC must send pending kitchen changes before settlement while kitchen printing is enabled. Moving a previously sent order on the PC queues a location-change ticket (including any pending changes). Cancelling an entire order on the PC automatically queues a correction for previously sent items. Clearing an empty order preserves its audit history and queues any remaining correction.
- Conflicting edits are rejected. Refresh, review the current order and retry the intended change. Item dialogs retain the order revision from when they opened.
- A request ID prevents duplicate writes after timeouts. One unresolved write is persisted securely on the phone; use **Retry previous request** to resolve it, including after an app restart. Do not assume a timeout means the order was not saved. New writes are blocked while its result is unknown. There is no offline order queue.
- The PC stores KOT jobs durably and sends them in order. Connection failures before any bytes are submitted retry automatically with a delay of 2–30 seconds. Once data may have been submitted, failures become **uncertain** and require a kitchen check before reprinting or confirming paper output. Manual reprints are marked **REPRINT**. A crash while printing becomes **uncertain** on restart.
- In Configuration → Kitchen printer & queue, **Cancel print job** releases a blocked job and cancels later waiting corrections for the same order; **Cancel all waiting print jobs** aborts the active operation and clears every unsent/blocked job. Orders, bills and audit history are retained. Cancelled jobs do not print automatically later. Open orders can be sent to the kitchen again, recalculating changes against tickets that were not cancelled. Cancellation cannot retract data/paper already sent; check the kitchen first.
- The printer connection/transmission timeout defaults to 15 seconds and can be set to 1–60 seconds in kitchen printer settings. The queue shows the blocking ticket, number waiting, retry status and last error stage/IP/port/bytes. Successful raw TCP writes no longer wait indefinitely for the printer to close its side of the socket.
- **Sent** means TCP transmission completed, not confirmed paper output. ESC/POS over raw TCP cannot guarantee exactly-once physical printing. The kitchen should deduplicate using ticket numbers.
- Activity is available in Configuration → Order activity, from the open order's Order history button, and in past bill details. Activity loads 500 entries at a time; use Load older activity to browse earlier records. Complete history remains in SQLite. Existing orders have no retroactive history before this upgrade.

## Security and operations

The local HTTP connection is intentionally unencrypted for the private staff network. Keep this port off the public internet. Do not configure port forwarding. Remote browser API access now requires admin authentication; paired Android devices have a strict order-taking allowlist. The billing PC's localhost browser retains normal staff access.

Backups include devices, audit records, deduplication receipts and KOT jobs. Restoring an old backup also restores that old device/token/print state: review the queue before enabling kitchen printing and re-revoke devices as needed. Restoring pre-registration data requires phones to register again. `clear-demo-data.bat` also clears KOTs, audit history and request receipts while retaining settings and device registrations; it is only for resetting an installation, not everyday corrections.
